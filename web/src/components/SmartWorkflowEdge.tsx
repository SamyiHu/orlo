import React from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  Position,
  getBezierPath,
  type EdgeProps,
} from "@xyflow/react";
import {
  buildRoundedOrthoPath,
  buildSmoothBypassBezierPath,
  buildSmoothReworkBezierPath,
  computeDirectOrthoGeometry,
  type EdgeRouteStyle,
  type SmartRoutePlan,
} from "../utils/smartEdgeRouter";

export interface SmartWorkflowEdgeData extends Record<string, unknown> {
  plan?: SmartRoutePlan;
  edgeStyle?: EdgeRouteStyle;
  label?: string;
  isRework?: boolean;
  isData?: boolean;
  isFlowing?: boolean;
  emphasis?: "normal" | "highlighted" | "dimmed";
  showLabel?: boolean;
}

const UNIFIED_CORNER_RADIUS = 12;

/**
 * Style-consistent workflow edge renderer supporting two cohesive whole-canvas languages:
 * - "ortho": 100% unified 12px rounded-orthogonal steps across direct, bypass, and rework edges.
 * - "bezier": 100% unified C1-continuous smooth cubic Bezier S-curves, sweeping bypass arches,
 *             and smooth rework return ribbons — zero mixed styles.
 */
export const SmartWorkflowEdge: React.FC<EdgeProps> = ({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  markerEnd,
  selected,
  data,
}) => {
  const edgeData = (data || {}) as SmartWorkflowEdgeData;
  const plan = edgeData.plan;
  const edgeStyle: EdgeRouteStyle = edgeData.edgeStyle === "bezier" ? "bezier" : "ortho";
  const isRework = Boolean(edgeData.isRework);
  const isData = Boolean(edgeData.isData);
  const emphasis = edgeData.emphasis || "normal";
  const showLabel = edgeData.showLabel !== false;
  const labelText = edgeData.label;

  let edgePath = "";
  let labelX = (sourceX + targetX) / 2;
  let labelY = (sourceY + targetY) / 2;

  if (edgeStyle === "bezier") {
    if (plan?.mode === "rework" && typeof plan.corridorY === "number") {
      const cy = plan.corridorY;
      const fromBottom = sourcePosition === Position.Bottom;
      const res = buildSmoothReworkBezierPath(
        sourceX,
        sourceY,
        targetX,
        targetY,
        cy,
        fromBottom,
        plan.exitOffset ?? 26,
        plan.entryOffset ?? 30
      );
      edgePath = res.path;
      const entryX = targetX - (plan.entryOffset ?? 30);
      const horizStart = fromBottom ? sourceX : sourceX + (plan.exitOffset ?? 26);
      labelX = (horizStart + entryX) / 2 + (plan.labelShiftX ?? 0);
      labelY = cy + (plan.labelShiftY ?? 0);
    } else if (plan?.mode === "bypass" && typeof plan.corridorY === "number") {
      const cy = plan.corridorY;
      const exitOff = plan.exitOffset ?? 28;
      const entryOff = plan.entryOffset ?? 28;
      const res = buildSmoothBypassBezierPath(
        sourceX,
        sourceY,
        targetX,
        targetY,
        cy,
        exitOff,
        entryOff
      );
      edgePath = res.path;
      labelX = (sourceX + exitOff + (targetX - entryOff)) / 2 + (plan.labelShiftX ?? 0);
      labelY = cy + (plan.labelShiftY ?? 0);
    } else {
      const [bzPath, bzX, bzY] = getBezierPath({
        sourceX,
        sourceY,
        sourcePosition,
        targetX,
        targetY,
        targetPosition,
        curvature: 0.42,
      });
      edgePath = bzPath;
      labelX = bzX + (plan?.labelShiftX ?? 0);
      labelY = bzY + (plan?.labelShiftY ?? 0);
    }
  } else {
    if (plan?.mode === "rework" && typeof plan.corridorY === "number") {
      const cy = plan.corridorY;
      const entryX = targetX - (plan.entryOffset ?? 30);
      const pts =
        sourcePosition === Position.Bottom
          ? [
              { x: sourceX, y: sourceY },
              { x: sourceX, y: cy },
              { x: entryX, y: cy },
              { x: entryX, y: targetY },
              { x: targetX, y: targetY },
            ]
          : [
              { x: sourceX, y: sourceY },
              { x: sourceX + (plan.exitOffset ?? 26), y: sourceY },
              { x: sourceX + (plan.exitOffset ?? 26), y: cy },
              { x: entryX, y: cy },
              { x: entryX, y: targetY },
              { x: targetX, y: targetY },
            ];
      edgePath = buildRoundedOrthoPath(pts, UNIFIED_CORNER_RADIUS);
      const horizStart =
        sourcePosition === Position.Bottom ? sourceX : sourceX + (plan.exitOffset ?? 26);
      labelX = (horizStart + entryX) / 2 + (plan.labelShiftX ?? 0);
      labelY = cy + (plan.labelShiftY ?? 0);
    } else if (plan?.mode === "bypass" && typeof plan.corridorY === "number") {
      const cy = plan.corridorY;
      const exitX = sourceX + (plan.exitOffset ?? 28);
      const entryX = targetX - (plan.entryOffset ?? 28);
      edgePath = buildRoundedOrthoPath(
        [
          { x: sourceX, y: sourceY },
          { x: exitX, y: sourceY },
          { x: exitX, y: cy },
          { x: entryX, y: cy },
          { x: entryX, y: targetY },
          { x: targetX, y: targetY },
        ],
        UNIFIED_CORNER_RADIUS
      );
      labelX = (exitX + entryX) / 2 + (plan.labelShiftX ?? 0);
      labelY = cy + (plan.labelShiftY ?? 0);
    } else {
      const direct = computeDirectOrthoGeometry(
        sourceX,
        sourceY,
        targetX,
        targetY,
        plan?.midX
      );
      edgePath = buildRoundedOrthoPath(direct.points, UNIFIED_CORNER_RADIUS);
      labelX = direct.baseLabelX + (plan?.labelShiftX ?? 0);
      labelY = direct.baseLabelY + (plan?.labelShiftY ?? 0);
    }
  }

  const baseOpacity =
    emphasis === "dimmed" ? 0.18 : emphasis === "highlighted" || selected ? 1 : 0.88;

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        markerEnd={markerEnd}
        interactionWidth={18}
        style={{
          ...style,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          opacity: baseOpacity,
          transition: "opacity 180ms ease, stroke-width 180ms ease",
        }}
      />
      {labelText && (showLabel || emphasis === "highlighted" || selected) && (
        <EdgeLabelRenderer>
          <div
            className={`wf-edge-pill nodrag nopan ${isRework ? "is-rework" : isData ? "is-data" : ""} ${
              emphasis === "highlighted" || selected ? "is-highlighted" : emphasis === "dimmed" ? "is-dimmed" : ""
            }`.trim()}
            title={labelText}
            style={{
              position: "absolute",
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
            }}
          >
            {labelText}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
};
