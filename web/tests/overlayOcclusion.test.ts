import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  clearNativeSurfaceRect,
  computeNativeSurfaceOccluded,
  rectsOverlap,
  registerNativeSurfaceRect,
  resolveNativeSurfaceTargetRect,
  toBoxRect,
  type BoxRect,
} from "../src/utils/overlayOcclusion.ts";

interface FakeEl {
  rect: BoxRect;
  classes: Set<string>;
  dataset: Record<string, string>;
  style: Record<string, string>;
  children: Map<string, FakeEl | null>;
  closestMap: Map<string, FakeEl | null>;
  contained: Set<unknown>;
  getBoundingClientRect: () => BoxRect;
  classList: { contains: (c: string) => boolean };
  querySelector: (sel: string) => FakeEl | null;
  closest: (sel: string) => FakeEl | null;
  contains: (other: unknown) => boolean;
}

function makeEl(
  rect: BoxRect,
  opts?: {
    classes?: string[];
    dataset?: Record<string, string>;
    style?: Record<string, string>;
    children?: Record<string, FakeEl | null>;
    closest?: Record<string, FakeEl | null>;
    contained?: unknown[];
  }
): FakeEl {
  const classes = new Set(opts?.classes || []);
  const children = new Map(Object.entries(opts?.children || {}));
  const closestMap = new Map(Object.entries(opts?.closest || {}));
  const contained = new Set(opts?.contained || []);
  return {
    rect,
    classes,
    dataset: opts?.dataset || {},
    style: opts?.style || {},
    children,
    closestMap,
    contained,
    getBoundingClientRect: () => rect,
    classList: { contains: (c: string) => classes.has(c) },
    querySelector: (sel: string) => children.get(sel) ?? null,
    closest: (sel: string) => closestMap.get(sel) ?? null,
    contains: (other: unknown) => contained.has(other),
  };
}

function withFakeDom(
  queries: Record<string, FakeEl[]>,
  fn: () => void
): void {
  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    querySelectorAll: (sel: string) => {
      if (queries[sel]) return queries[sel];
      for (const [k, v] of Object.entries(queries)) {
        if (sel.includes(k)) return v;
      }
      return [];
    },
  };
  try {
    fn();
  } finally {
    if (prevDoc === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  }
}

describe("overlayOcclusion (spatial AABB coexistence for split-pane & floating native surfaces)", () => {
  it("computes BoxRect and overlap with safety padding accurately", () => {
    const stage = toBoxRect({ x: 780, y: 300, width: 640, height: 560 });
    assert.deepEqual(stage, { left: 780, top: 300, right: 1420, bottom: 860 });

    // Left chat popover ("后台任务 6") completely outside stage
    const leftPop = { left: 220, top: 380, right: 440, bottom: 620 };
    assert.equal(rectsOverlap(stage, leftPop, 4), false);

    // Within 4px shadow padding -> treated as overlapping
    const nearEdgePop = { left: 500, top: 380, right: 778, bottom: 620 };
    assert.equal(rectsOverlap(stage, nearEdgePop, 4), true);

    // Beyond 4px padding -> non-overlapping
    const clearEdgePop = { left: 500, top: 380, right: 775, bottom: 620 };
    assert.equal(rectsOverlap(stage, clearEdgePop, 4), false);

    // Zero-sized/hidden rect never overlaps
    assert.equal(rectsOverlap(stage, { left: 800, top: 400, right: 800, bottom: 400 }, 4), false);
  });

  it("allows left-pane popovers and non-overlapping top-right popovers to coexist with right split-pane WebView2", () => {
    const gfStage = makeEl({ left: 780, top: 300, right: 1420, bottom: 860 });
    const hostBody = makeEl(
      { left: 760, top: 40, right: 1440, bottom: 880 },
      {
        children: {
          "[data-native-surface-slot], .gf-stage, .gc-stage, .eb-split-stage": gfStage,
        },
      }
    );

    // Case 1: Left chat "后台任务 6" popover does NOT occlude right .gf-stage
    const bgTasksPopover = makeEl({ left: 220, top: 380, right: 440, bottom: 620 });
    withFakeDom({ "[popover]:popover-open": [bgTasksPopover] }, () => {
      assert.equal(
        computeNativeSurfaceOccluded({
          surface: "split_pane",
          hostBodyEl: hostBody as unknown as HTMLElement,
          pluginId: "google-flow",
        }),
        false
      );
    });

    // Case 2: Top-right Studio header popover overlapping only Google Flow's top HTML card (y: 40..180)
    // does NOT occlude the lower .gf-stage native WebView2 (y: 300..860)
    const topRightHeaderPopover = makeEl({ left: 1120, top: 44, right: 1400, bottom: 180 });
    withFakeDom({ "[popover]:popover-open": [topRightHeaderPopover] }, () => {
      assert.equal(
        computeNativeSurfaceOccluded({
          surface: "split_pane",
          hostBodyEl: hostBody as unknown as HTMLElement,
          pluginId: "google-flow",
        }),
        false
      );
    });

    // Case 3: Right-side popover extending into .gf-stage DOES occlude
    const overlappingPopover = makeEl({ left: 900, top: 260, right: 1240, bottom: 520 });
    withFakeDom({ "[popover]:popover-open": [overlappingPopover] }, () => {
      assert.equal(
        computeNativeSurfaceOccluded({
          surface: "split_pane",
          hostBodyEl: hostBody as unknown as HTMLElement,
          pluginId: "google-flow",
        }),
        true
      );
    });

    // Case 4: Passive toast stack & thread hover card overlapping .gf-stage NEVER occlude
    const toastStack = makeEl(
      { left: 1120, top: 760, right: 1420, bottom: 850 },
      { classes: ["wf-toast-stack"] }
    );
    const hoverCard = makeEl(
      { left: 820, top: 400, right: 1020, bottom: 520 },
      { classes: ["ade-thread-hover-card"] }
    );
    withFakeDom({ "[popover]:popover-open": [toastStack, hoverCard] }, () => {
      assert.equal(
        computeNativeSurfaceOccluded({
          surface: "split_pane",
          hostBodyEl: hostBody as unknown as HTMLElement,
          pluginId: "google-flow",
        }),
        false
      );
    });
  });

  it("checks floating window spatial overlap for split panes and z-order + AABB for floating consoles", () => {
    const gfStage = makeEl({ left: 780, top: 300, right: 1420, bottom: 860 });
    const splitHost = makeEl(
      { left: 760, top: 40, right: 1440, bottom: 880 },
      {
        children: {
          "[data-native-surface-slot], .gf-stage, .gc-stage, .eb-split-stage": gfStage,
        },
      }
    );

    // Floating window parked on the left side -> coexists with right split pane
    const leftWin = makeEl(
      { left: 80, top: 120, right: 560, bottom: 520 },
      { dataset: { winId: "perf", winZ: "50" } }
    );
    withFakeDom({ ".float-win": [leftWin] }, () => {
      assert.equal(
        computeNativeSurfaceOccluded({
          surface: "split_pane",
          hostBodyEl: splitHost as unknown as HTMLElement,
          pluginId: "google-flow",
        }),
        false
      );
    });

    // Floating window dragged across the split divider into .gf-stage -> occludes
    const draggedWin = makeEl(
      { left: 520, top: 160, right: 1000, bottom: 560 },
      { dataset: { winId: "perf", winZ: "50" } }
    );
    withFakeDom({ ".float-win": [draggedWin] }, () => {
      assert.equal(
        computeNativeSurfaceOccluded({
          surface: "split_pane",
          hostBodyEl: splitHost as unknown as HTMLElement,
          pluginId: "google-flow",
        }),
        true
      );
    });

    // Floating console window promoted inside topmost <dialog open>:
    // stays un-occluded by its own parent dialog unless a higher-z floating window overlaps it
    const modalDlg = makeEl({ left: 0, top: 0, right: 1440, bottom: 900 });
    const selfFloatHost = makeEl(
      { left: 100, top: 100, right: 620, bottom: 600 },
      { closest: { "dialog[open]": modalDlg } }
    );
    const nonOverlapHigherWin = makeEl(
      { left: 720, top: 100, right: 1180, bottom: 500 },
      { dataset: { winId: "other-high", winZ: "90" } }
    );
    const overlapHigherWin = makeEl(
      { left: 520, top: 200, right: 980, bottom: 560 },
      { dataset: { winId: "other-overlap", winZ: "95" } }
    );

    withFakeDom(
      {
        "dialog[open]": [modalDlg],
        ".float-win": [nonOverlapHigherWin],
      },
      () => {
        // Split pane behind modal dialog MUST be occluded
        assert.equal(
          computeNativeSurfaceOccluded({
            surface: "split_pane",
            hostBodyEl: splitHost as unknown as HTMLElement,
            pluginId: "google-flow",
          }),
          true
        );
        // Promoted floating window inside topmost dialog, with higher-z sibling non-overlapping -> NOT occluded
        assert.equal(
          computeNativeSurfaceOccluded({
            surface: "floating",
            hostBodyEl: selfFloatHost as unknown as HTMLElement,
            selfWinId: "plugin-console-ego-browser",
            selfWinZ: 60,
          }),
          false
        );
      }
    );

    withFakeDom(
      {
        "dialog[open]": [modalDlg],
        ".float-win": [overlapHigherWin],
      },
      () => {
        assert.equal(
          computeNativeSurfaceOccluded({
            surface: "floating",
            hostBodyEl: selfFloatHost as unknown as HTMLElement,
            selfWinId: "plugin-console-ego-browser",
            selfWinZ: 60,
          }),
          true
        );
      }
    );
  });

  it("resolves registered native surface rects for custom plugins and degrades conservatively when layout is zero-sized", () => {
    clearNativeSurfaceRect("custom-visio");
    registerNativeSurfaceRect("custom-visio", { x: 820, y: 240, width: 580, height: 600 });
    const genericBody = makeEl({ left: 780, top: 40, right: 1440, bottom: 880 });
    assert.deepEqual(
      resolveNativeSurfaceTargetRect(genericBody as unknown as HTMLElement, "custom-visio"),
      { left: 820, top: 240, right: 1400, bottom: 840 }
    );

    // Non-[popover] portal menu (e.g. model picker) on left side does not occlude custom-visio
    const leftModelMenu = makeEl({ left: 320, top: 420, right: 580, bottom: 720 });
    withFakeDom({ ".model-picker-popover": [leftModelMenu] }, () => {
      assert.equal(
        computeNativeSurfaceOccluded({
          surface: "split_pane",
          hostBodyEl: genericBody as unknown as HTMLElement,
          pluginId: "custom-visio",
        }),
        false
      );
    });

    // Zero-sized / unmounted host falls back conservatively to occluded when a popover is open
    clearNativeSurfaceRect("custom-visio");
    const zeroBody = makeEl({ left: 0, top: 0, right: 0, bottom: 0 });
    withFakeDom({ ".model-picker-popover": [leftModelMenu] }, () => {
      assert.equal(
        computeNativeSurfaceOccluded({
          surface: "split_pane",
          hostBodyEl: zeroBody as unknown as HTMLElement,
          pluginId: "custom-visio",
        }),
        true
      );
    });
  });
});
