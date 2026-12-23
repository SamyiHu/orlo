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
  /** Max pill width when squeezed in a narrow horizontal gap between nodes */
  labelMaxWidth?: number;
  /** Hide label when idle if gap is physically too small (still shown on hover/select) */
  hideLabelWhenIdle?: boolean;
  /** Optional step-around detour for bottom-handle rework edges when another node sits directly below */
  reworkDropY?: number;
  reworkDropX?: number;
  /** Node IDs physically crossed by the routed path (shown as a clear visual warning) */
  collidingNodeIds?: string[];
  /** Midpoint of the first detected segment-node intrusion for placing a warning badge */
  collisionPoint?: Point2D;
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
 * Automatically handles corridors below, above, or strictly between source & target
 * (S-shaped middle-gap backtrack) without kinks or inverted loops.
 */
export function buildSmoothReworkBezierPath(
  sx: number,
  sy: number,
  tx: number,
  ty: number,
  corridorY: number,
  sourceFromBottom: boolean,
  exitOffset = 26,
  entryOffset = 30,
  reworkDropY?: number,
  reworkDropX?: number
): { path: string; spanStartX: number; spanEndX: number } {
  const entryX = tx - Math.max(12, entryOffset);
  const exitX = sourceFromBottom
    ? typeof reworkDropX === "number"
      ? reworkDropX
      : sx
    : sx + Math.max(18, exitOffset);
  const drop = Math.max(10, Math.abs(corridorY - (typeof reworkDropY === "number" ? reworkDropY : sy)));
  const climb = Math.max(10, Math.abs(ty - corridorY));
  const horizSpan = Math.max(16, Math.abs(exitX - entryX));
  const dirOut = corridorY >= sy ? 1 : -1;
  const turnInR = Math.min(36, Math.max(10, climb * 0.44), Math.max(10, horizSpan * 0.36));
  const midInY = (corridorY + ty) / 2;

  const segs: string[] = [`M ${sx.toFixed(1)} ${sy.toFixed(1)}`];
  let flatRightX = exitX;

  if (sourceFromBottom && typeof reworkDropY === "number" && typeof reworkDropX === "number") {
    // Smooth detour from bottom handle through the gap (sx, sy) -> (sx, dropY) -> (dropX, dropY) -> (dropX, corridorY)
    const jogDirX = reworkDropX >= sx ? 1 : -1;
    const d1 = Math.max(4, Math.abs(reworkDropY - sy));
    const dxJog = Math.max(8, Math.abs(reworkDropX - sx));
    const d2 = Math.max(10, Math.abs(corridorY - reworkDropY));
    const r1 = Math.min(12, d1 * 0.48, dxJog * 0.35);
    const r2 = Math.min(18, dxJog * 0.35, d2 * 0.42);
    const k1 = r1 * 0.58;
    const k2 = r2 * 0.58;

    const p1y = reworkDropY - dirOut * r1;
    if ((dirOut > 0 && p1y > sy + 0.5) || (dirOut < 0 && p1y < sy - 0.5)) {
      segs.push(`L ${sx.toFixed(1)} ${p1y.toFixed(1)}`);
    }
    const p2x = sx + jogDirX * r1;
    segs.push(
      `C ${sx.toFixed(1)} ${(p1y + dirOut * k1).toFixed(1)}, ${(p2x - jogDirX * k1).toFixed(1)} ${reworkDropY.toFixed(1)}, ${p2x.toFixed(1)} ${reworkDropY.toFixed(1)}`
    );
    const p3x = reworkDropX - jogDirX * r2;
    if ((jogDirX > 0 && p3x > p2x + 0.5) || (jogDirX < 0 && p3x < p2x - 0.5)) {
      segs.push(`L ${p3x.toFixed(1)} ${reworkDropY.toFixed(1)}`);
    }
    const p4y = reworkDropY + dirOut * r2;
    segs.push(
      `C ${(p3x + jogDirX * k2).toFixed(1)} ${reworkDropY.toFixed(1)}, ${reworkDropX.toFixed(1)} ${(p4y - dirOut * k2).toFixed(1)}, ${reworkDropX.toFixed(1)} ${p4y.toFixed(1)}`
    );

    const bendR = Math.min(36, Math.max(12, Math.abs(corridorY - p4y) * 0.5), Math.max(12, horizSpan * 0.32));
    const k3 = bendR * 0.58;
    const cornerY = corridorY - dirOut * bendR;
    if ((dirOut > 0 && cornerY > p4y + 0.5) || (dirOut < 0 && cornerY < p4y - 0.5)) {
      segs.push(`L ${reworkDropX.toFixed(1)} ${cornerY.toFixed(1)}`);
    }
    const turnDir = entryX <= reworkDropX ? -1 : 1;
    flatRightX = reworkDropX + turnDir * bendR;
    segs.push(
      `C ${reworkDropX.toFixed(1)} ${(cornerY + dirOut * k3).toFixed(1)}, ${(flatRightX - turnDir * k3).toFixed(1)} ${corridorY.toFixed(1)}, ${flatRightX.toFixed(1)} ${corridorY.toFixed(1)}`
    );
  } else if (sourceFromBottom) {
    const bendR = Math.min(44, Math.max(14, drop * 0.5), Math.max(14, horizSpan * 0.32));
    const k = bendR * 0.58;
    const cornerY = corridorY - dirOut * bendR;
    if ((dirOut > 0 && cornerY > sy + 1) || (dirOut < 0 && cornerY < sy - 1)) {
      segs.push(`L ${sx.toFixed(1)} ${cornerY.toFixed(1)}`);
    }
    flatRightX = sx - bendR;
    segs.push(
      `C ${sx.toFixed(1)} ${(cornerY + dirOut * k).toFixed(1)}, ${(flatRightX + k).toFixed(1)} ${corridorY.toFixed(1)}, ${flatRightX.toFixed(1)} ${corridorY.toFixed(1)}`
    );
  } else {
    const midExitY = (sy + corridorY) / 2;
    const turnOutR = Math.min(34, Math.max(10, drop * 0.44), Math.max(10, horizSpan * 0.36));
    flatRightX = exitX - turnOutR;
    segs.push(
      `C ${(sx + (exitX - sx) * 0.6).toFixed(1)} ${sy.toFixed(1)}, ${exitX.toFixed(1)} ${(sy + (midExitY - sy) * 0.35).toFixed(1)}, ${exitX.toFixed(1)} ${midExitY.toFixed(1)}`,
      `C ${exitX.toFixed(1)} ${(midExitY + (corridorY - midExitY) * 0.65).toFixed(1)}, ${(exitX - turnOutR * 0.12).toFixed(1)} ${corridorY.toFixed(1)}, ${flatRightX.toFixed(1)} ${corridorY.toFixed(1)}`
    );
  }

  const flatLeftX = entryX + turnInR;
  if (flatRightX > flatLeftX + 1) {
    segs.push(`L ${flatLeftX.toFixed(1)} ${corridorY.toFixed(1)}`);
  } else if (Math.abs(flatRightX - flatLeftX) > 1) {
    const midFlatX = (flatRightX + flatLeftX) / 2;
    segs.push(
      `C ${midFlatX.toFixed(1)} ${corridorY.toFixed(1)}, ${midFlatX.toFixed(1)} ${corridorY.toFixed(1)}, ${flatLeftX.toFixed(1)} ${corridorY.toFixed(1)}`
    );
  }

  // Sweeping C-turn around entryX into target left handle (tx, ty)
  segs.push(
    `C ${(entryX + turnInR * 0.12).toFixed(1)} ${corridorY.toFixed(1)}, ${entryX.toFixed(1)} ${(corridorY + (midInY - corridorY) * 0.65).toFixed(1)}, ${entryX.toFixed(1)} ${midInY.toFixed(1)}`,
    `C ${entryX.toFixed(1)} ${(midInY + (ty - midInY) * 0.35).toFixed(1)}, ${(tx - (tx - entryX) * 0.6).toFixed(1)} ${ty.toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`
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
 * Exact intersection test for a single orthogonal segment against a padded node rectangle.
 */
function segHitsNodeBox(a: Point2D, b: Point2D, box: NodeBox, padX = 6, padY = 6): boolean {
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);
  if (maxX - minX < 0.5 && maxY - minY < 0.5) return false;
  return (
    maxX > box.x - padX &&
    minX < box.x + box.width + padX &&
    maxY > box.y - padY &&
    minY < box.y + box.height + padY
  );
}

/**
 * Counts how many orthogonal polyline segments intrude into any node box.
 * The very first stub is allowed to touch `srcId` and the very last stub `tgtId`;
 * every intermediate vertical/horizontal segment must clear ALL nodes including src & tgt.
 */
function countPathNodeHits(
  points: Point2D[],
  nodes: NodeBox[],
  srcId: string,
  tgtId: string,
  padX = 6,
  padY = 6
): number {
  let hits = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const isFirst = i === 0;
    const isLast = i === points.length - 2;
    for (const n of nodes) {
      if (isFirst && n.id === srcId) continue;
      if (isLast && n.id === tgtId) continue;
      if (segHitsNodeBox(a, b, n, padX, padY)) hits++;
    }
  }
  return hits;
}

/**
 * Finds all nodes whose card interior is physically crossed by an orthogonal polyline
 * and returns the midpoint of the first intrusion for rendering a collision badge.
 */
function findPathNodeCollisions(
  points: Point2D[],
  nodes: NodeBox[],
  srcId: string,
  tgtId: string,
  inset = 2
): { nodeIds: string[]; point?: Point2D } {
  const hitSet = new Set<string>();
  let firstPoint: Point2D | undefined;

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const isFirst = i === 0;
    const isLast = i === points.length - 2;
    const minX = Math.min(a.x, b.x);
    const maxX = Math.max(a.x, b.x);
    const minY = Math.min(a.y, b.y);
    const maxY = Math.max(a.y, b.y);
    if (maxX - minX < 0.5 && maxY - minY < 0.5) continue;

    for (const n of nodes) {
      if (isFirst && n.id === srcId) continue;
      if (isLast && n.id === tgtId) continue;
      const left = n.x + inset;
      const right = n.x + n.width - inset;
      const top = n.y + inset;
      const bottom = n.y + n.height - inset;
      if (maxX > left && minX < right && maxY > top && minY < bottom) {
        hitSet.add(n.id);
        if (!firstPoint) {
          const ox1 = Math.max(minX, left);
          const ox2 = Math.min(maxX, right);
          const oy1 = Math.max(minY, top);
          const oy2 = Math.min(maxY, bottom);
          firstPoint = {
            x: Math.round((ox1 + ox2) / 2),
            y: Math.round((oy1 + oy2) / 2),
          };
        }
      }
    }
  }
  return { nodeIds: Array.from(hitSet), point: firstPoint };
}

/**
 * Finds nodes crossed by a direct horizontal-tangent cubic Bezier curve.
 */
function findDirectBezierCollisions(
  sx: number,
  sy: number,
  tx: number,
  ty: number,
  nodes: NodeBox[],
  srcId: string,
  tgtId: string,
  inset = 3
): { nodeIds: string[]; point?: Point2D } {
  const hitSet = new Set<string>();
  let firstPoint: Point2D | undefined;
  const dx = tx - sx;
  const c = Math.max(24, Math.abs(dx) * 0.42);
  const c1x = sx + c;
  const c2x = tx - c;

  for (let i = 1; i <= 18; i++) {
    const t = i / 19;
    const mt = 1 - t;
    const px = mt * mt * mt * sx + 3 * mt * mt * t * c1x + 3 * mt * t * t * c2x + t * t * t * tx;
    const py = sy + (ty - sy) * (t * t * (3 - 2 * t));
    for (const n of nodes) {
      if (n.id === srcId || n.id === tgtId) continue;
      if (px > n.x + inset && px < n.x + n.width - inset && py > n.y + inset && py < n.y + n.height - inset) {
        hitSet.add(n.id);
        if (!firstPoint) {
          firstPoint = { x: Math.round(px), y: Math.round(py) };
        }
      }
    }
  }
  return { nodeIds: Array.from(hitSet), point: firstPoint };
}

function polylineLength(points: Point2D[]): number {
  let len = 0;
  for (let i = 0; i < points.length - 1; i++) {
    len += Math.abs(points[i + 1].x - points[i].x) + Math.abs(points[i + 1].y - points[i].y);
  }
  return len;
}

/**
 * Pushes a vertical segment's X coordinate outward (dir: +1 right, -1 left)
 * until it clears every node whose Y span overlaps [min(y1,y2), max(y1,y2)].
 */
function resolveSafeVerticalX(
  x0: number,
  y1: number,
  y2: number,
  dir: 1 | -1,
  nodes: NodeBox[],
  excludeId: string,
  padX = 14,
  padY = 6
): number {
  const minY = Math.min(y1, y2);
  const maxY = Math.max(y1, y2);
  if (maxY - minY < 1) return x0;
  let x = x0;
  for (let iter = 0; iter < nodes.length + 4; iter++) {
    const blocker = nodes.find(
      (n) =>
        n.id !== excludeId &&
        maxY > n.y - padY &&
        minY < n.y + n.height + padY &&
        x > n.x - padX &&
        x < n.x + n.width + padX
    );
    if (!blocker) break;
    x = dir > 0 ? blocker.x + blocker.width + padX + 2 : blocker.x - padX - 2;
  }
  return x;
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

  const findOuterCorridorY = (preferredY: number, dir: -1 | 1, x1: number, x2: number): number => {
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
        return y;
      }
      y += dir * 28;
    }
    return y;
  };

  const reserveCorridorY = (preferredY: number, dir: -1 | 1, x1: number, x2: number): number => {
    const y = findOuterCorridorY(preferredY, dir, x1, x2);
    usedCorridors.push({ y, x1: Math.min(x1, x2) - 12, x2: Math.max(x1, x2) + 12 });
    return y;
  };

  const findGapCorridorY = (
    preferredY: number,
    minY: number,
    maxY: number,
    x1: number,
    x2: number,
    minLaneSpacing = 12
  ): number | null => {
    if (minY > maxY) return null;
    const lo = Math.min(x1, x2) - 6;
    const hi = Math.max(x1, x2) + 6;
    const offsets = [0, 10, -10, 14, -14, 8, -8, 18, -18, 24, -24];
    for (const off of offsets) {
      const y = preferredY + off;
      if (y < minY || y > maxY) continue;
      const conflictWithCorridor = usedCorridors.some(
        (c) => Math.abs(c.y - y) < minLaneSpacing && !(hi < c.x1 || lo > c.x2)
      );
      const conflictWithNode = nodes.some((n) => {
        const horizOverlap = !(hi < n.x - 6 || lo > n.x + n.width + 6);
        return horizOverlap && y > n.y - 5 && y < n.y + n.height + 5;
      });
      if (!conflictWithCorridor && !conflictWithNode) {
        return y;
      }
    }
    return null;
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
    directGapX?: number;
  }

  interface ReworkMeta {
    edgeId: string;
    targetId: string;
    isRework: boolean;
    sx: number;
    sy: number;
    tx: number;
    ty: number;
    corridorY: number;
    exitOffset: number;
    reworkDropY?: number;
    reworkDropX?: number;
  }

  const edgePoints = new Map<string, Point2D[]>();
  const pendingLabels: PendingLabel[] = [];
  const reworkMetas: ReworkMeta[] = [];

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
    const exitOffset = 22 + outIdx * 10;
    const entryOffset = 22 + inIdx * 10;

    // 1. Explicit rework edge -> dedicated lower return lane below spanned nodes,
    // with automatic horizontal step-around when another node sits directly underneath the bottom handle.
    if (isRework) {
      const spanMinX = Math.min(sx, tx) - 36;
      const spanMaxX = Math.max(sx, tx) + 36;
      const spanned = nodes.filter(
        (n) => n.x + n.width >= spanMinX && n.x <= spanMaxX
      );
      const maxBottom = spanned.length
        ? Math.max(...spanned.map((n) => n.y + n.height))
        : Math.max(src.y + src.height, tgt.y + tgt.height);

      const corridorY = reserveCorridorY(maxBottom + 44, 1, spanMinX, spanMaxX);
      const reworkEntry = 22 + inIdx * 14;
      const entryX = tx - reworkEntry;

      // Check whether any node sits directly beneath the bottom handle (sx, sy .. corridorY)
      const underneathBlockers = nodes
        .filter(
          (n) =>
            n.id !== e.source &&
            n.y + n.height > sy + 2 &&
            n.y < corridorY - 2 &&
            sx > n.x - 10 &&
            sx < n.x + n.width + 10
        )
        .sort((a, b) => a.y - b.y);

      let reworkDropY: number | undefined;
      let reworkDropX: number | undefined;

      if (underneathBlockers.length > 0) {
        const topBlocker = underneathBlockers[0];
        const gapHeight = topBlocker.y - sy;
        if (gapHeight >= 14) {
          const margin = Math.min(7, Math.max(5, gapHeight * 0.22));
          const minGapY = sy + margin;
          const maxGapY = topBlocker.y - margin;
          const prefY = (minGapY + maxGapY) / 2;
          const laneSpacing = gapHeight >= 30 ? 10 : 7;

          const trySide = (dir: -1 | 1) => {
            const rawX = dir < 0 ? topBlocker.x - 36 : topBlocker.x + topBlocker.width + 36;
            const safeX = resolveSafeVerticalX(rawX, prefY, corridorY, dir, nodes, e.source, 12, 6);
            const dropY =
              findGapCorridorY(prefY, minGapY, maxGapY, sx, safeX, laneSpacing) ??
              findGapCorridorY(prefY, minGapY, maxGapY, sx, safeX, 4);
            if (dropY === null) return null;
            const candPts: Point2D[] = [
              { x: sx, y: sy },
              { x: sx, y: dropY },
              { x: safeX, y: dropY },
              { x: safeX, y: corridorY },
              { x: entryX, y: corridorY },
              { x: entryX, y: ty },
              { x: tx, y: ty },
            ];
            const hits = countPathNodeHits(candPts, nodes, e.source, e.target, 3, 3);
            return { dropY, dropX: safeX, pts: candPts, hits, len: polylineLength(candPts) };
          };

          const leftCand = trySide(-1);
          const rightCand = trySide(1);
          const validCands = [leftCand, rightCand].filter((c): c is NonNullable<typeof c> => Boolean(c));
          validCands.sort((a, b) => (a.hits !== b.hits ? a.hits - b.hits : a.len - b.len));

          const best = validCands[0];
          if (best && best.hits === 0) {
            reworkDropY = best.dropY;
            reworkDropX = best.dropX;
            usedCorridors.push({
              y: best.dropY,
              x1: Math.min(sx, best.dropX) - 6,
              x2: Math.max(sx, best.dropX) + 6,
            });
          }
        }
      }

      const plan: SmartRoutePlan = {
        mode: "rework",
        corridorY,
        exitOffset,
        entryOffset: reworkEntry,
        reworkDropY,
        reworkDropX,
      };
      const pts: Point2D[] =
        typeof reworkDropY === "number" && typeof reworkDropX === "number"
          ? [
              { x: sx, y: sy },
              { x: sx, y: reworkDropY },
              { x: reworkDropX, y: reworkDropY },
              { x: reworkDropX, y: corridorY },
              { x: entryX, y: corridorY },
              { x: entryX, y: ty },
              { x: tx, y: ty },
            ]
          : [
              { x: sx, y: sy },
              { x: sx, y: corridorY },
              { x: entryX, y: corridorY },
              { x: entryX, y: ty },
              { x: tx, y: ty },
            ];
      edgePoints.set(e.id, pts);
      reworkMetas.push({
        edgeId: e.id,
        targetId: e.target,
        isRework: true,
        sx,
        sy,
        tx,
        ty,
        corridorY,
        exitOffset,
        reworkDropY,
        reworkDropX,
      });

      const horizStart = typeof reworkDropX === "number" ? reworkDropX : sx;
      if (e.label) {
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

    // 1b. Non-rework backward or staggered-overlap edge (tx <= sx + 12)
    // Evaluate middle vertical gap corridor (S-backtrack) vs outer top/bottom corridors,
    // strictly clearing all nodes on exit, corridor, and entry segments.
    if (tx <= sx + 12) {
      interface BacktrackCandidate {
        corridorY: number;
        exitOffset: number;
        entryOffset: number;
        pts: Point2D[];
        hits: number;
        score: number;
        isOuter: boolean;
      }

      const buildCandidate = (
        corridorY: number,
        weight: number,
        isOuter: boolean
      ): BacktrackCandidate => {
        const rawExitX = sx + exitOffset;
        const rawEntryX = tx - entryOffset;
        const safeExitX = resolveSafeVerticalX(rawExitX, sy, corridorY, 1, nodes, e.source, 12, 6);
        const safeEntryX = resolveSafeVerticalX(rawEntryX, ty, corridorY, -1, nodes, e.target, 12, 6);
        const effExitOffset = Math.max(16, safeExitX - sx);
        const effEntryOffset = Math.max(16, tx - safeEntryX);
        const pts: Point2D[] = [
          { x: sx, y: sy },
          { x: sx + effExitOffset, y: sy },
          { x: sx + effExitOffset, y: corridorY },
          { x: tx - effEntryOffset, y: corridorY },
          { x: tx - effEntryOffset, y: ty },
          { x: tx, y: ty },
        ];
        const hits = countPathNodeHits(pts, nodes, e.source, e.target, 5, 5);
        return {
          corridorY,
          exitOffset: effExitOffset,
          entryOffset: effEntryOffset,
          pts,
          hits,
          score: polylineLength(pts) * weight,
          isOuter,
        };
      };

      const candidates: BacktrackCandidate[] = [];

      // Candidate A: clean horizontal gap strictly between src and tgt rows
      const srcAbove = src.y + src.height < tgt.y;
      const tgtAbove = tgt.y + tgt.height < src.y;
      if (srcAbove || tgtAbove) {
        const gapTop = srcAbove ? src.y + src.height : tgt.y + tgt.height;
        const gapBottom = srcAbove ? tgt.y : src.y;
        const gapHeight = gapBottom - gapTop;
        if (gapHeight >= 14) {
          const margin = Math.min(8, Math.max(5, gapHeight * 0.25));
          const midY = (gapTop + gapBottom) / 2;
          const gapY = findGapCorridorY(
            midY,
            gapTop + margin,
            gapBottom - margin,
            sx + exitOffset,
            tx - entryOffset
          );
          if (gapY !== null) {
            candidates.push(buildCandidate(gapY, 0.85, false));
          }
        }
      }

      // Candidates B & C: outer bottom and outer top corridors around spanned nodes
      const spanMinX = Math.min(sx, tx) - 40;
      const spanMaxX = Math.max(sx, tx) + 40;
      const spanned = nodes.filter(
        (n) => n.x + n.width >= spanMinX && n.x <= spanMaxX
      );
      const maxBottom = spanned.length
        ? Math.max(...spanned.map((n) => n.y + n.height))
        : Math.max(src.y + src.height, tgt.y + tgt.height);
      const minTop = spanned.length
        ? Math.min(...spanned.map((n) => n.y))
        : Math.min(src.y, tgt.y);

      const bottomY = findOuterCorridorY(maxBottom + 38, 1, spanMinX, spanMaxX);
      candidates.push(buildCandidate(bottomY, 1.0, true));

      const topY = findOuterCorridorY(minTop - 38, -1, spanMinX, spanMaxX);
      candidates.push(buildCandidate(topY, 1.02, true));

      candidates.sort((a, b) => {
        if (a.hits !== b.hits) return a.hits - b.hits;
        return a.score - b.score;
      });
      const chosen = candidates[0];
      const bx1 = sx + chosen.exitOffset;
      const bx2 = tx - chosen.entryOffset;
      usedCorridors.push({
        y: chosen.corridorY,
        x1: Math.min(bx1, bx2) - 8,
        x2: Math.max(bx1, bx2) + 8,
      });

      const plan: SmartRoutePlan = {
        mode: "rework",
        corridorY: chosen.corridorY,
        exitOffset: chosen.exitOffset,
        entryOffset: chosen.entryOffset,
      };
      edgePoints.set(e.id, chosen.pts);
      if (chosen.isOuter) {
        reworkMetas.push({
          edgeId: e.id,
          targetId: e.target,
          isRework: false,
          sx,
          sy,
          tx,
          ty,
          corridorY: chosen.corridorY,
          exitOffset: chosen.exitOffset,
        });
      }

      if (e.label) {
        pendingLabels.push({
          edgeId: e.id,
          label: e.label,
          baseX: (bx1 + bx2) / 2,
          baseY: chosen.corridorY,
          preferHorizontal: true,
          spanMinX: Math.min(bx1, bx2) + 16,
          spanMaxX: Math.max(bx1, bx2) - 16,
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

      // Ensure vertical risers clear all non-source / non-target nodes
      const safeExitX = resolveSafeVerticalX(sx + exitOffset, sy, corridorY, 1, nodes, e.source, 12, 6);
      const safeEntryX = resolveSafeVerticalX(tx - entryOffset, ty, corridorY, -1, nodes, e.target, 12, 6);
      const effExitOffset = Math.max(16, safeExitX - sx);
      const effEntryOffset = Math.max(16, tx - safeEntryX);

      const plan: SmartRoutePlan = {
        mode: "bypass",
        corridorY,
        exitOffset: effExitOffset,
        entryOffset: effEntryOffset,
      };
      const bx1 = sx + effExitOffset;
      const bx2 = tx - effEntryOffset;
      edgePoints.set(e.id, [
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
    const isNearHorizontal = Math.abs(ty - sy) <= 24;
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
          preferHorizontal: isLongHoriz || isNearHorizontal,
          spanMinX: isLongHoriz || isNearHorizontal ? sx + 8 : undefined,
          spanMaxX: isLongHoriz || isNearHorizontal ? tx - 8 : undefined,
          directGapX: isNearHorizontal ? tx - sx : undefined,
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
    edgePoints.set(e.id, directGeom.points);

    if (e.label) {
      pendingLabels.push({
        edgeId: e.id,
        label: e.label,
        baseX: directGeom.baseLabelX,
        baseY: directGeom.baseLabelY,
        preferHorizontal: directGeom.preferHorizontal,
        spanMinX: directGeom.preferHorizontal ? sx + 8 : undefined,
        spanMaxX: directGeom.preferHorizontal ? Math.max(midX, tx) - 8 : undefined,
        directGapX: isNearHorizontal ? tx - sx : undefined,
      });
    }
    plans[e.id] = plan;
  }

  // Pass 1.5: Concentric nesting & left-barrier confinement for rework/outer-return risers
  // entering the same target node — eliminates riser crossings and prevents intruding into
  // an immediately adjacent node on the left.
  const reworkByTarget = new Map<string, ReworkMeta[]>();
  for (const rm of reworkMetas) {
    const arr = reworkByTarget.get(rm.targetId) || [];
    arr.push(rm);
    reworkByTarget.set(rm.targetId, arr);
  }

  for (const [targetId, group] of reworkByTarget.entries()) {
    const tgt = nodeMap.get(targetId);
    if (!tgt) continue;
    const below = group.filter((g) => g.corridorY >= tgt.y + tgt.height);
    const above = group.filter((g) => g.corridorY <= tgt.y);

    const assignConcentricEntries = (subset: ReworkMeta[], fromBelow: boolean) => {
      if (subset.length === 0) return;
      // Shallowest corridor (closest to target) takes innermost lane (smallest entryOffset);
      // deeper corridors step progressively outward -> strictly nested, zero crossings.
      subset.sort((a, b) => (fromBelow ? a.corridorY - b.corridorY : b.corridorY - a.corridorY));
      const tx = tgt.x;
      const ty = tgt.y + tgt.height / 2;
      const extremeY = fromBelow
        ? Math.max(...subset.map((g) => g.corridorY))
        : Math.min(...subset.map((g) => g.corridorY));
      const minY = Math.min(ty, extremeY);
      const maxY = Math.max(ty, extremeY);

      // Find nearest node barrier directly to the left of tx within the riser Y span
      let leftBarrierX = -Infinity;
      for (const n of nodes) {
        if (n.id === targetId) continue;
        if (n.x + n.width >= tx - 2) continue;
        if (maxY > n.y - 6 && minY < n.y + n.height + 6) {
          leftBarrierX = Math.max(leftBarrierX, n.x + n.width);
        }
      }

      const k = subset.length;
      const availGap = Number.isFinite(leftBarrierX) ? tx - leftBarrierX : Infinity;
      const idealMaxOffset = 22 + (k - 1) * 14;

      subset.forEach((g, rank) => {
        let entryOffset: number;
        if (availGap >= idealMaxOffset + 12) {
          entryOffset = 22 + rank * 14;
        } else if (availGap >= 22) {
          // Compress evenly inside the clear gap between leftBarrierX and tx
          const leftMargin = Math.min(12, Math.max(7, availGap * 0.22));
          const rightMargin = Math.min(18, Math.max(12, availGap * 0.28));
          const usable = Math.max(0, availGap - leftMargin - rightMargin);
          const step = k > 1 ? Math.min(14, usable / (k - 1)) : 0;
          entryOffset = Math.round((rightMargin + rank * step) * 10) / 10;
        } else {
          // No gap to the left: push cleanly outside all blocking nodes
          const safeX = resolveSafeVerticalX(
            tx - (22 + rank * 14),
            ty,
            g.corridorY,
            -1,
            nodes,
            targetId,
            12,
            6
          );
          entryOffset = Math.max(18, tx - safeX);
        }

        // Verify the chosen entryX still clears any other unexpected overlapping node
        const entryX = tx - entryOffset;
        const safeEntryX = resolveSafeVerticalX(entryX, ty, g.corridorY, -1, nodes, targetId, 6, 4);
        const finalOffset = Math.max(11, Math.round((tx - safeEntryX) * 10) / 10);
        const plan = plans[g.edgeId];
        if (plan) {
          plan.entryOffset = finalOffset;
        }
        const finalEntryX = tx - finalOffset;
        edgePoints.set(
          g.edgeId,
          g.isRework
            ? typeof g.reworkDropY === "number" && typeof g.reworkDropX === "number"
              ? [
                  { x: g.sx, y: g.sy },
                  { x: g.sx, y: g.reworkDropY },
                  { x: g.reworkDropX, y: g.reworkDropY },
                  { x: g.reworkDropX, y: g.corridorY },
                  { x: finalEntryX, y: g.corridorY },
                  { x: finalEntryX, y: g.ty },
                  { x: g.tx, y: g.ty },
                ]
              : [
                  { x: g.sx, y: g.sy },
                  { x: g.sx, y: g.corridorY },
                  { x: finalEntryX, y: g.corridorY },
                  { x: finalEntryX, y: g.ty },
                  { x: g.tx, y: g.ty },
                ]
            : [
                { x: g.sx, y: g.sy },
                { x: g.sx + g.exitOffset, y: g.sy },
                { x: g.sx + g.exitOffset, y: g.corridorY },
                { x: finalEntryX, y: g.corridorY },
                { x: finalEntryX, y: g.ty },
                { x: g.tx, y: g.ty },
              ]
        );
        const lbl = pendingLabels.find((p) => p.edgeId === g.edgeId);
        if (lbl) {
          const horizStart = g.isRework
            ? typeof g.reworkDropX === "number"
              ? g.reworkDropX
              : g.sx
            : g.sx + g.exitOffset;
          lbl.baseX = (horizStart + finalEntryX) / 2;
          lbl.spanMinX = Math.min(horizStart, finalEntryX) + 16;
          lbl.spanMaxX = Math.max(horizStart, finalEntryX) - 16;
        }
      });
    };

    assignConcentricEntries(below, true);
    assignConcentricEntries(above, false);
  }

  // Pass 1.75: Detect any remaining physical edge-through-node intrusions so the UI can surface a clear warning
  for (const e of sortedEdges) {
    const plan = plans[e.id];
    const src = nodeMap.get(e.source);
    const tgt = nodeMap.get(e.target);
    if (!plan || !src || !tgt) continue;

    let col: { nodeIds: string[]; point?: Point2D };
    const pts = edgePoints.get(e.id);
    if (pts && pts.length >= 2) {
      col = findPathNodeCollisions(pts, nodes, e.source, e.target, 2);
    } else if (edgeStyle === "bezier" && plan.mode === "direct") {
      const isRework = e.kind === "rework" || e.sourceHandle === "rework";
      const sx = isRework ? src.x + src.width / 2 : src.x + src.width;
      const sy = isRework ? src.y + src.height : src.y + src.height / 2;
      const tx = tgt.x;
      const ty = tgt.y + tgt.height / 2;
      col = findDirectBezierCollisions(sx, sy, tx, ty, nodes, e.source, e.target, 3);
    } else {
      col = { nodeIds: [] };
    }

    if (col.nodeIds.length > 0) {
      plan.collidingNodeIds = col.nodeIds;
      plan.collisionPoint = col.point;
    }
  }

  // Collect finalized vertical stems for label collision avoidance
  const verticalSegs: VerticalSeg[] = [];
  for (const [edgeId, pts] of edgePoints.entries()) {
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

    // Narrow horizontal gap between adjacent nodes: clamp static pill width so it never overlaps node titles
    if (typeof item.directGapX === "number" && item.directGapX < sz.w + 10) {
      if (item.directGapX < 38) {
        plan.hideLabelWhenIdle = true;
        plan.labelShiftX = 0;
        plan.labelShiftY = 0;
        continue;
      }
      const clampedW = Math.max(30, Math.floor(item.directGapX - 10));
      plan.labelMaxWidth = clampedW;
      plan.labelShiftX = 0;
      plan.labelShiftY = 0;
      placedLabels.push({
        x1: item.baseX - clampedW / 2,
        y1: item.baseY - sz.h / 2,
        x2: item.baseX + clampedW / 2,
        y2: item.baseY + sz.h / 2,
      });
      continue;
    }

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
