export type EdgeRouteStyle = "ortho" | "bezier";

export interface NodeBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SmartRouteInput {
  id: string;
  source: string;
  target: string;
  kind: string;
  label?: string;
  sourceHandle?: string;
  targetHandle?: string;
}

export interface SmartRoutePlan {
  mode: "direct" | "bypass" | "rework";
  /** Corridor Y coordinate for bypass/rework orthogonal paths */
  corridorY?: number;
  /** Vertical bend X coordinate for direct orthogonal paths */
  midX?: number;
  /** Exit stub X offset from source right handle */
  exitOffset?: number;
  /** Entry stub X offset before target left handle */
  entryOffset?: number;
  /** Preferred label X/Y nudge computed by 2D collision solver */
  labelShiftX?: number;
  labelShiftY?: number;
}

export interface Point2D {
  x: number;
  y: number;
}

/**
 * Shared direct orthogonal geometry helper used by both router & renderer
 * so path segments and base label anchors stay 100% aligned.
 */
export function computeDirectOrthoGeometry(
  sx: number,
  sy: number,
  tx: number,
  ty: number,
  midXOverride?: number
): {
  points: Point2D[];
  baseLabelX: number;
  baseLabelY: number;
  preferHorizontal: boolean;
} {
  if (Math.abs(ty - sy) < 1.5) {
    return {
      points: [
        { x: sx, y: sy },
        { x: tx, y: ty },
      ],
      baseLabelX: (sx + tx) / 2,
      baseLabelY: sy,
      preferHorizontal: true,
    };
  }

  const defaultMidX =
    Math.abs(ty - sy) <= 18 && tx - sx >= 220
      ? tx - 36
      : (sx + tx) / 2;
  const rawMid = typeof midXOverride === "number" ? midXOverride : defaultMidX;
  const lo = sx + Math.min(18, Math.max(6, (tx - sx) * 0.25));
  const hi = tx - Math.min(18, Math.max(6, (tx - sx) * 0.25));
  const midX = lo <= hi ? Math.max(lo, Math.min(hi, rawMid)) : (sx + tx) / 2;

  const points: Point2D[] = [
    { x: sx, y: sy },
    { x: midX, y: sy },
    { x: midX, y: ty },
    { x: tx, y: ty },
  ];

  const lenH1 = Math.abs(midX - sx);
  const lenV = Math.abs(ty - sy);
  const lenH2 = Math.abs(tx - midX);

  // Place label on a clear horizontal stretch when one dominates; otherwise center on the vertical riser
  if (lenH1 >= 96 && lenH1 >= lenH2 && lenH1 >= lenV) {
    return {
      points,
      baseLabelX: (sx + midX) / 2,
      baseLabelY: sy,
      preferHorizontal: true,
    };
  }
  if (lenH2 >= 96 && lenH2 >= lenV) {
    return {
      points,
      baseLabelX: (midX + tx) / 2,
      baseLabelY: ty,
      preferHorizontal: true,
    };
  }
  return {
    points,
    baseLabelX: midX,
    baseLabelY: (sy + ty) / 2,
    preferHorizontal: false,
  };
}

/**
 * Builds a clean SVG path with uniform circular-like quadratic rounded corners
 * through an ordered polyline of strictly orthogonal points.
 */
export function buildRoundedOrthoPath(points: Point2D[], radius = 12): string {
  const pts: Point2D[] = [];
  for (const p of points) {
    const prev = pts[pts.length - 1];
    if (prev && Math.hypot(p.x - prev.x, p.y - prev.y) < 0.5) continue;
    pts.push(p);
  }
  const clean: Point2D[] = [];
  for (let i = 0; i < pts.length; i++) {
    const prev = clean[clean.length - 1];
    const curr = pts[i];
    const next = pts[i + 1];
    if (prev && next) {
      const sameX = Math.abs(prev.x - curr.x) < 0.5 && Math.abs(curr.x - next.x) < 0.5;
      const sameY = Math.abs(prev.y - curr.y) < 0.5 && Math.abs(curr.y - next.y) < 0.5;
      if (sameX || sameY) continue;
    }
    clean.push(curr);
  }
  if (clean.length < 2) return "";

  let d = `M ${clean[0].x.toFixed(1)} ${clean[0].y.toFixed(1)}`;
  for (let i = 1; i < clean.length - 1; i++) {
    const prev = clean[i - 1];
    const curr = clean[i];
    const next = clean[i + 1];

    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const len1 = Math.hypot(v1x, v1y);
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const len2 = Math.hypot(v2x, v2y);

    const r = Math.min(radius, len1 / 2, len2 / 2);
    if (r < 0.5 || len1 < 0.5 || len2 < 0.5) {
      d += ` L ${curr.x.toFixed(1)} ${curr.y.toFixed(1)}`;
      continue;
    }

    const p1x = curr.x - (v1x / len1) * r;
    const p1y = curr.y - (v1y / len1) * r;
    const p2x = curr.x + (v2x / len2) * r;
    const p2y = curr.y + (v2y / len2) * r;

    d += ` L ${p1x.toFixed(1)} ${p1y.toFixed(1)}`;
    d += ` Q ${curr.x.toFixed(1)} ${curr.y.toFixed(1)} ${p2x.toFixed(1)} ${p2y.toFixed(1)}`;
  }

  const last = clean[clean.length - 1];
  d += ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
  return d;
}

/**
 * C1-continuous sweeping cubic Bezier arch for obstacle-avoiding bypass corridors,
 * ensuring smooth Bezier mode has zero 90-degree corners while preserving the
 * obstacle-free corridor crest for collision-free labels.
 */
export function buildSmoothBypassBezierPath(
  sx: number,
  sy: number,
  tx: number,
  ty: number,
  corridorY: number,
  exitOffset = 28,
  entryOffset = 28
): { path: string; crestStartX: number; crestEndX: number } {
  const span = Math.max(40, tx - sx);
  const rise = Math.abs(corridorY - sy);
  const fall = Math.abs(ty - corridorY);
  const maxShoulder = Math.min(124, span * 0.34);
  const leftShoulder = Math.min(maxShoulder, Math.max(54, exitOffset + 32, rise * 0.62));
  const rightShoulder = Math.min(maxShoulder, Math.max(54, entryOffset + 32, fall * 0.62));

  const x1 = sx + leftShoulder;
  const x2 = tx - rightShoulder;
  const midX = (sx + tx) / 2;

  if (x1 >= x2 - 8) {
    const c1 = (midX - sx) * 0.56;
    const c2 = (tx - midX) * 0.56;
    const path = [
      `M ${sx.toFixed(1)} ${sy.toFixed(1)}`,
      `C ${(sx + c1).toFixed(1)} ${sy.toFixed(1)}, ${(midX - c1).toFixed(1)} ${corridorY.toFixed(1)}, ${midX.toFixed(1)} ${corridorY.toFixed(1)}`,
      `C ${(midX + c2).toFixed(1)} ${corridorY.toFixed(1)}, ${(tx - c2).toFixed(1)} ${ty.toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`,
    ].join(" ");
    return { path, crestStartX: midX - 20, crestEndX: midX + 20 };
  }

  // Gentle organic arch bow (8px) along the corridor so long bypass edges feel 100% fluid
  // while keeping full obstacle clearance and exact crest alignment at (midX, corridorY).
  const isTopArch = corridorY < (sy + ty) / 2;
  const shoulderY = corridorY + (isTopArch ? 8 : -8);
  const c1 = leftShoulder * 0.58;
  const c2 = rightShoulder * 0.58;
  const archLeftSpan = Math.max(20, midX - x1);
  const archRightSpan = Math.max(20, x2 - midX);

  const path = [
    `M ${sx.toFixed(1)} ${sy.toFixed(1)}`,
    `C ${(sx + c1).toFixed(1)} ${sy.toFixed(1)}, ${(x1 - c1).toFixed(1)} ${shoulderY.toFixed(1)}, ${x1.toFixed(1)} ${shoulderY.toFixed(1)}`,
    `C ${(x1 + archLeftSpan * 0.45).toFixed(1)} ${shoulderY.toFixed(1)}, ${(midX - archLeftSpan * 0.45).toFixed(1)} ${corridorY.toFixed(1)}, ${midX.toFixed(1)} ${corridorY.toFixed(1)}`,
    `C ${(midX + archRightSpan * 0.45).toFixed(1)} ${corridorY.toFixed(1)}, ${(x2 - archRightSpan * 0.45).toFixed(1)} ${shoulderY.toFixed(1)}, ${x2.toFixed(1)} ${shoulderY.toFixed(1)}`,
    `C ${(x2 + c2).toFixed(1)} ${shoulderY.toFixed(1)}, ${(tx - c2).toFixed(1)} ${ty.toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`,
  ].join(" ");
  return { path, crestStartX: x1, crestEndX: x2 };
}

/**
 * C1-continuous sweeping cubic Bezier return ribbon for rework/backward edges.
 */
export function buildSmoothReworkBezierPath(
  sx: number,
  sy: number,
  tx: number,
  ty: number,
  corridorY: number,
  sourceFromBottom: boolean,
  exitOffset = 26,
  entryOffset = 30
): { path: string; spanStartX: number; spanEndX: number } {
  const entryX = tx - Math.max(36, entryOffset + 8);
  const drop = Math.max(24, Math.abs(corridorY - sy));
  const climb = Math.max(24, Math.abs(corridorY - ty));
  const turnInR = Math.min(44, Math.max(22, climb * 0.44));
  const midY = (corridorY + ty) / 2;

  const segs: string[] = [`M ${sx.toFixed(1)} ${sy.toFixed(1)}`];
  let flatRightX = sx;

  if (sourceFromBottom) {
    const bendR = Math.min(48, Math.max(24, drop * 0.52), Math.max(24, Math.abs(sx - entryX) * 0.28));
    const k = bendR * 0.58;
    const cornerY = corridorY - bendR;
    if (cornerY > sy + 1) {
      segs.push(`L ${sx.toFixed(1)} ${cornerY.toFixed(1)}`);
    }
    flatRightX = sx - bendR;
    segs.push(
      `C ${sx.toFixed(1)} ${(cornerY + k).toFixed(1)}, ${(flatRightX + k).toFixed(1)} ${corridorY.toFixed(1)}, ${flatRightX.toFixed(1)} ${corridorY.toFixed(1)}`
    );
  } else {
    const exitX = sx + Math.max(32, exitOffset + 8);
    const midExitY = (sy + corridorY) / 2;
    const turnOutR = Math.min(40, Math.max(20, drop * 0.42));
    flatRightX = exitX - turnOutR;
    segs.push(
      `C ${(sx + (exitX - sx) * 0.6).toFixed(1)} ${sy.toFixed(1)}, ${exitX.toFixed(1)} ${(sy + (midExitY - sy) * 0.35).toFixed(1)}, ${exitX.toFixed(1)} ${midExitY.toFixed(1)}`,
      `C ${exitX.toFixed(1)} ${(corridorY - (corridorY - midExitY) * 0.35).toFixed(1)}, ${(exitX - turnOutR * 0.12).toFixed(1)} ${corridorY.toFixed(1)}, ${flatRightX.toFixed(1)} ${corridorY.toFixed(1)}`
    );
  }

  const flatLeftX = entryX + turnInR;
  if (flatRightX > flatLeftX + 1) {
    segs.push(`L ${flatLeftX.toFixed(1)} ${corridorY.toFixed(1)}`);
  }

  // Sweeping C-loop around entryX into target left handle (tx, ty)
  segs.push(
    `C ${(entryX + turnInR * 0.12).toFixed(1)} ${corridorY.toFixed(1)}, ${entryX.toFixed(1)} ${(corridorY - (corridorY - midY) * 0.35).toFixed(1)}, ${entryX.toFixed(1)} ${midY.toFixed(1)}`,
    `C ${entryX.toFixed(1)} ${(ty + (midY - ty) * 0.35).toFixed(1)}, ${(tx - (tx - entryX) * 0.6).toFixed(1)} ${ty.toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`
  );

  return {
    path: segs.join(" "),
    spanStartX: Math.min(flatLeftX, flatRightX),
    spanEndX: Math.max(flatLeftX, flatRightX),
  };
}

/**
 * Samples a horizontal-tangent cubic Bezier curve between (sx,sy) and (tx,ty)
 * to check if it intersects a padded obstacle node box.
 */
function bezierIntersectsBox(
  sx: number,
  sy: number,
  tx: number,
  ty: number,
  box: NodeBox,
  pad = 16
): boolean {
  const left = box.x - pad;
  const right = box.x + box.width + pad;
  const top = box.y - pad;
  const bottom = box.y + box.height + pad;
  if (Math.max(sx, tx) < left || Math.min(sx, tx) > right || Math.max(sy, ty) < top || Math.min(sy, ty) > bottom) {
    return false;
  }
  const dx = tx - sx;
  const c = Math.max(24, Math.abs(dx) * 0.42);
  const c1x = sx + c;
  const c2x = tx - c;
  for (let i = 1; i <= 10; i++) {
    const t = i / 11;
    const mt = 1 - t;
    const px = mt * mt * mt * sx + 3 * mt * mt * t * c1x + 3 * mt * t * t * c2x + t * t * t * tx;
    const py = sy + (ty - sy) * (t * t * (3 - 2 * t));
    if (px >= left && px <= right && py >= top && py <= bottom) {
      return true;
    }
  }
  return false;
}

/**
 * Exact intersection test for an orthogonal polyline against a padded node rectangle.
 */
function orthoPointsIntersectBox(points: Point2D[], box: NodeBox, pad = 16): boolean {
  const left = box.x - pad;
  const right = box.x + box.width + pad;
  const top = box.y - pad;
  const bottom = box.y + box.height + pad;

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const minX = Math.min(a.x, b.x);
    const maxX = Math.max(a.x, b.x);
    const minY = Math.min(a.y, b.y);
    const maxY = Math.max(a.y, b.y);

    if (maxX >= left && minX <= right && maxY >= top && minY <= bottom) {
      return true;
    }
  }
  return false;
}

interface Rect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

interface VerticalSeg {
  edgeId: string;
  x: number;
  y1: number;
  y2: number;
}

function rectsOverlap(a: Rect, b: Rect, pad = 0): boolean {
  return !(
    a.x2 + pad <= b.x1 ||
    a.x1 - pad >= b.x2 ||
    a.y2 + pad <= b.y1 ||
    a.y1 - pad >= b.y2
  );
}

function rectHitsVerticalSeg(box: Rect, seg: VerticalSeg, padX = 8, padY = 4): boolean {
  return (
    seg.x >= box.x1 - padX &&
    seg.x <= box.x2 + padX &&
    seg.y2 >= box.y1 - padY &&
    seg.y1 <= box.y2 + padY
  );
}

function estimateLabelSize(label: string): { w: number; h: number } {
  let units = 0;
  for (const ch of label) {
    units += ch.charCodeAt(0) > 255 ? 11.5 : 6.8;
  }
  return {
    w: Math.max(46, Math.min(156, Math.round(units + 20))),
    h: 22,
  };
}

/**
 * Globally plans unified rounded-orthogonal lanes, obstacle-avoiding bypass corridors,
 * rework return tracks, and 2D collision-free label placements (avoiding nodes,
 * other labels, and perpendicular wire stems from other edges).
 */
export function computeSmartEdgeRoutes(
  nodes: NodeBox[],
  edges: SmartRouteInput[],
  edgeStyle: EdgeRouteStyle = "ortho"
): Record<string, SmartRoutePlan> {
  const nodeMap = new Map<string, NodeBox>();
  for (const n of nodes) nodeMap.set(n.id, n);

  const plans: Record<string, SmartRoutePlan> = {};

  // Group fan-out and fan-in per node to stagger stubs and vertical risers cleanly
  const outList = new Map<string, string[]>();
  const inList = new Map<string, string[]>();
  for (const e of edges) {
    const outs = outList.get(e.source) || [];
    outs.push(e.id);
    outList.set(e.source, outs);
    const ins = inList.get(e.target) || [];
    ins.push(e.id);
    inList.set(e.target, ins);
  }

  for (const [, ids] of outList.entries()) {
    ids.sort((a, b) => {
      const ea = edges.find((x) => x.id === a);
      const eb = edges.find((x) => x.id === b);
      const ya = ea ? nodeMap.get(ea.target)?.y ?? 0 : 0;
      const yb = eb ? nodeMap.get(eb.target)?.y ?? 0 : 0;
      return ya - yb;
    });
  }
  for (const [, ids] of inList.entries()) {
    ids.sort((a, b) => {
      const ea = edges.find((x) => x.id === a);
      const eb = edges.find((x) => x.id === b);
      const ya = ea ? nodeMap.get(ea.source)?.y ?? 0 : 0;
      const yb = eb ? nodeMap.get(eb.source)?.y ?? 0 : 0;
      return ya - yb;
    });
  }

  const usedCorridors: Array<{ y: number; x1: number; x2: number }> = [];

  const reserveCorridorY = (preferredY: number, dir: -1 | 1, x1: number, x2: number): number => {
    const lo = Math.min(x1, x2) - 12;
    const hi = Math.max(x1, x2) + 12;
    let y = preferredY;
    for (let attempt = 0; attempt < 16; attempt++) {
      const conflictWithCorridor = usedCorridors.some(
        (c) => Math.abs(c.y - y) < 26 && !(hi < c.x1 || lo > c.x2)
      );
      const conflictWithNode = nodes.some((n) => {
        const horizOverlap = !(hi < n.x - 10 || lo > n.x + n.width + 10);
        return horizOverlap && y >= n.y - 18 && y <= n.y + n.height + 18;
      });
      if (!conflictWithCorridor && !conflictWithNode) {
        usedCorridors.push({ y, x1: lo, x2: hi });
        return y;
      }
      y += dir * 28;
    }
    usedCorridors.push({ y, x1: lo, x2: hi });
    return y;
  };

  // Shorter direct edges first, longer skip edges & reworks after so corridors stack neatly outward
  const sortedEdges = [...edges].sort((a, b) => {
    const aRew = a.kind === "rework" ? 1 : 0;
    const bRew = b.kind === "rework" ? 1 : 0;
    if (aRew !== bRew) return aRew - bRew;
    const sa = nodeMap.get(a.source);
    const ta = nodeMap.get(a.target);
    const sb = nodeMap.get(b.source);
    const tb = nodeMap.get(b.target);
    const da = sa && ta ? Math.abs(ta.x - sa.x) : 0;
    const db = sb && tb ? Math.abs(tb.x - sb.x) : 0;
    return da - db;
  });

  // Pass 1: Plan all orthogonal path geometries and collect vertical wire stems
  interface PendingLabel {
    edgeId: string;
    label: string;
    baseX: number;
    baseY: number;
    preferHorizontal: boolean;
    spanMinX?: number;
    spanMaxX?: number;
  }

  const verticalSegs: VerticalSeg[] = [];
  const pendingLabels: PendingLabel[] = [];

  const recordVertSegs = (edgeId: string, pts: Point2D[]) => {
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      if (Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) > 4) {
        verticalSegs.push({
          edgeId,
          x: a.x,
          y1: Math.min(a.y, b.y),
          y2: Math.max(a.y, b.y),
        });
      }
    }
  };

  for (const e of sortedEdges) {
    const src = nodeMap.get(e.source);
    const tgt = nodeMap.get(e.target);
    if (!src || !tgt) {
      plans[e.id] = { mode: "direct" };
      continue;
    }

    const isRework = e.kind === "rework" || e.sourceHandle === "rework";
    const sx = isRework ? src.x + src.width / 2 : src.x + src.width;
    const sy = isRework ? src.y + src.height : src.y + src.height / 2;
    const tx = tgt.x;
    const ty = tgt.y + tgt.height / 2;

    const outs = outList.get(e.source) || [e.id];
    const ins = inList.get(e.target) || [e.id];
    const outIdx = Math.max(0, outs.indexOf(e.id));
    const inIdx = Math.max(0, ins.indexOf(e.id));
    const exitOffset = 26 + outIdx * 10;
    const entryOffset = 26 + inIdx * 10;

    // 1. Rework or backward edge -> dedicated lower return lane below spanned nodes
    if (isRework || tx <= sx + 12) {
      const spanMinX = Math.min(sx, tx) - 36;
      const spanMaxX = Math.max(sx, tx) + 36;
      const spanned = nodes.filter(
        (n) => n.x + n.width >= spanMinX && n.x <= spanMaxX
      );
      const maxBottom = spanned.length
        ? Math.max(...spanned.map((n) => n.y + n.height))
        : Math.max(src.y + src.height, tgt.y + tgt.height);

      const corridorY = reserveCorridorY(maxBottom + 44, 1, spanMinX, spanMaxX);
      const reworkEntry = 30 + inIdx * 12;
      const plan: SmartRoutePlan = {
        mode: "rework",
        corridorY,
        exitOffset,
        entryOffset: reworkEntry,
      };
      const entryX = tx - reworkEntry;
      const pts: Point2D[] = isRework
        ? [
            { x: sx, y: sy },
            { x: sx, y: corridorY },
            { x: entryX, y: corridorY },
            { x: entryX, y: ty },
            { x: tx, y: ty },
          ]
        : [
            { x: sx, y: sy },
            { x: sx + exitOffset, y: sy },
            { x: sx + exitOffset, y: corridorY },
            { x: entryX, y: corridorY },
            { x: entryX, y: ty },
            { x: tx, y: ty },
          ];
      recordVertSegs(e.id, pts);

      if (e.label) {
        const horizStart = isRework ? sx : sx + exitOffset;
        pendingLabels.push({
          edgeId: e.id,
          label: e.label,
          baseX: (horizStart + entryX) / 2,
          baseY: corridorY,
          preferHorizontal: true,
          spanMinX: Math.min(horizStart, entryX) + 16,
          spanMaxX: Math.max(horizStart, entryX) - 16,
        });
      }
      plans[e.id] = plan;
      continue;
    }

    // 2. Test candidate direct geometry against intermediate nodes
    const directGeom = computeDirectOrthoGeometry(sx, sy, tx, ty);
    const obstacles = nodes.filter(
      (n) =>
        n.id !== e.source &&
        n.id !== e.target &&
        (edgeStyle === "bezier"
          ? bezierIntersectsBox(sx, sy, tx, ty, n, 16)
          : orthoPointsIntersectBox(directGeom.points, n, 16))
    );

    if (obstacles.length > 0) {
      const minTop = Math.min(...obstacles.map((n) => n.y));
      const maxBottom = Math.max(...obstacles.map((n) => n.y + n.height));
      const obsCenterY = (minTop + maxBottom) / 2;
      const goTop =
        sy < obsCenterY - 8
          ? true
          : sy > obsCenterY + 8
            ? false
            : (sy + ty) / 2 <= obsCenterY;

      const rawPreferredY = goTop
        ? Math.min(minTop - 40, sy < minTop - 24 ? sy : minTop - 40)
        : Math.max(maxBottom + 40, sy > maxBottom + 32 ? sy : maxBottom + 40);

      const corridorY = reserveCorridorY(
        rawPreferredY,
        goTop ? -1 : 1,
        sx + exitOffset,
        tx - entryOffset
      );

      const plan: SmartRoutePlan = {
        mode: "bypass",
        corridorY,
        exitOffset,
        entryOffset,
      };
      const bx1 = sx + exitOffset;
      const bx2 = tx - entryOffset;
      recordVertSegs(e.id, [
        { x: sx, y: sy },
        { x: bx1, y: sy },
        { x: bx1, y: corridorY },
        { x: bx2, y: corridorY },
        { x: bx2, y: ty },
        { x: tx, y: ty },
      ]);

      if (e.label) {
        pendingLabels.push({
          edgeId: e.id,
          label: e.label,
          baseX: (bx1 + bx2) / 2,
          baseY: corridorY,
          preferHorizontal: true,
          spanMinX: Math.min(bx1, bx2) + 16,
          spanMaxX: Math.max(bx1, bx2) - 16,
        });
      }
      plans[e.id] = plan;
      continue;
    }

    // 3. Direct unobstructed forward edge
    if (edgeStyle === "bezier") {
      const plan: SmartRoutePlan = {
        mode: "direct",
      };
      if (e.label) {
        const isLongHoriz = tx - sx >= 180 && Math.abs(ty - sy) <= 32;
        pendingLabels.push({
          edgeId: e.id,
          label: e.label,
          baseX: (sx + tx) / 2,
          baseY: (sy + ty) / 2,
          preferHorizontal: isLongHoriz,
          spanMinX: isLongHoriz ? sx + 22 : undefined,
          spanMaxX: isLongHoriz ? tx - 22 : undefined,
        });
      }
      plans[e.id] = plan;
      continue;
    }

    const midX =
      directGeom.points.length >= 3
        ? directGeom.points[1].x
        : (sx + tx) / 2;
    const plan: SmartRoutePlan = {
      mode: "direct",
      midX,
    };
    recordVertSegs(e.id, directGeom.points);

    if (e.label) {
      pendingLabels.push({
        edgeId: e.id,
        label: e.label,
        baseX: directGeom.baseLabelX,
        baseY: directGeom.baseLabelY,
        preferHorizontal: directGeom.preferHorizontal,
        spanMinX: directGeom.preferHorizontal ? sx + 18 : undefined,
        spanMaxX: directGeom.preferHorizontal ? Math.max(midX, tx) - 18 : undefined,
      });
    }
    plans[e.id] = plan;
  }

  // Pass 2: 2D collision-free label placement against nodes, prior labels, AND other edges' vertical stems
  const nodeRects: Rect[] = nodes.map((n) => ({
    x1: n.x,
    y1: n.y,
    x2: n.x + n.width,
    y2: n.y + n.height,
  }));
  const placedLabels: Rect[] = [];

  for (const item of pendingLabels) {
    const plan = plans[item.edgeId];
    if (!plan) continue;
    const sz = estimateLabelSize(item.label);
    const otherVerts = verticalSegs.filter((v) => v.edgeId !== item.edgeId);
    const placed = resolveLabelPosition(
      item.baseX,
      item.baseY,
      sz.w,
      sz.h,
      nodeRects,
      placedLabels,
      otherVerts,
      item.preferHorizontal,
      item.spanMinX,
      item.spanMaxX
    );
    plan.labelShiftX = Math.round(placed.x - item.baseX);
    plan.labelShiftY = Math.round(placed.y - item.baseY);
  }

  return plans;
}

function resolveLabelPosition(
  baseX: number,
  baseY: number,
  w: number,
  h: number,
  nodeRects: Rect[],
  placedLabels: Rect[],
  otherVerts: VerticalSeg[],
  preferHorizontal: boolean,
  spanMinX?: number,
  spanMaxX?: number
): Point2D {
  const candidates: Array<[number, number]> = preferHorizontal
    ? [
        [0, 0],
        [68, 0],
        [-68, 0],
        [116, 0],
        [-116, 0],
        [44, 0],
        [-44, 0],
        [0, -24],
        [0, 24],
        [68, -24],
        [-68, -24],
        [68, 24],
        [-68, 24],
      ]
    : [
        [0, 0],
        [0, -22],
        [0, 22],
        [0, -40],
        [0, 40],
        [-36, -36],
        [36, -36],
        [-36, 36],
        [36, 36],
        [-46, -52],
        [46, -52],
        [-46, 52],
        [46, 52],
        [-58, -44],
        [58, -44],
        [-58, 44],
        [58, 44],
        [0, -58],
        [0, 58],
      ];

  // Pass A: strict avoidance (nodes + labels + perpendicular vertical wire stems)
  for (const [dx, dy] of candidates) {
    const cx = baseX + dx;
    const cy = baseY + dy;
    if (preferHorizontal && dy === 0) {
      if (typeof spanMinX === "number" && cx - w / 2 < spanMinX) continue;
      if (typeof spanMaxX === "number" && cx + w / 2 > spanMaxX) continue;
    }
    const box: Rect = {
      x1: cx - w / 2,
      y1: cy - h / 2,
      x2: cx + w / 2,
      y2: cy + h / 2,
    };
    const hitNode = nodeRects.some((nr) => rectsOverlap(box, nr, 8));
    const hitLabel = placedLabels.some((lr) => rectsOverlap(box, lr, 6));
    const hitVert = otherVerts.some((vs) => rectHitsVerticalSeg(box, vs, 8, 4));
    if (!hitNode && !hitLabel && !hitVert) {
      placedLabels.push(box);
      return { x: cx, y: cy };
    }
  }

  // Pass B: relax perpendicular wire check if every strict slot was blocked, but still strictly avoid nodes & labels
  for (const [dx, dy] of candidates) {
    const cx = baseX + dx;
    const cy = baseY + dy;
    const box: Rect = {
      x1: cx - w / 2,
      y1: cy - h / 2,
      x2: cx + w / 2,
      y2: cy + h / 2,
    };
    const hitNode = nodeRects.some((nr) => rectsOverlap(box, nr, 6));
    const hitLabel = placedLabels.some((lr) => rectsOverlap(box, lr, 5));
    if (!hitNode && !hitLabel) {
      placedLabels.push(box);
      return { x: cx, y: cy };
    }
  }

  const fallback: Rect = {
    x1: baseX - w / 2,
    y1: baseY - h / 2,
    x2: baseX + w / 2,
    y2: baseY + h / 2,
  };
  placedLabels.push(fallback);
  return { x: baseX, y: baseY };
}
