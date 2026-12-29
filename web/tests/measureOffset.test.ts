import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { measureRelativeBox } from "../src/utils/measureOffset.ts";

interface MockEl {
  offsetLeft: number;
  offsetTop: number;
  offsetWidth: number;
  offsetHeight: number;
  scrollLeft: number;
  scrollTop: number;
  offsetParent: MockEl | null;
  children: Set<MockEl>;
  contains: (node: MockEl | null) => boolean;
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
}

function makeEl(opts: Partial<MockEl> & { rect?: { left: number; top: number; width: number; height: number } } = {}): MockEl {
  const el: MockEl = {
    offsetLeft: opts.offsetLeft ?? 0,
    offsetTop: opts.offsetTop ?? 0,
    offsetWidth: opts.offsetWidth ?? 0,
    offsetHeight: opts.offsetHeight ?? 0,
    scrollLeft: opts.scrollLeft ?? 0,
    scrollTop: opts.scrollTop ?? 0,
    offsetParent: opts.offsetParent ?? null,
    children: new Set(),
    contains(node) {
      if (!node) return false;
      if (node === el) return true;
      for (const ch of el.children) {
        if (ch.contains(node)) return true;
      }
      return false;
    },
    getBoundingClientRect() {
      return opts.rect ?? { left: 0, top: 0, width: el.offsetWidth, height: el.offsetHeight };
    },
  };
  return el;
}

describe("measureRelativeBox (transform-immune layout measurement)", () => {
  it("measures direct child via offsetLeft/Top/Width/Height and ignores scaled getBoundingClientRect", () => {
    // Simulate a popover mid-adePopInUp animation at scale(0.96)
    const ancestor = makeEl({
      offsetWidth: 200,
      offsetHeight: 280,
      rect: { left: 100, top: 200, width: 192, height: 268.8 },
    });
    const option = makeEl({
      offsetLeft: 0,
      offsetTop: 112,
      offsetWidth: 190,
      offsetHeight: 32,
      offsetParent: ancestor,
      // Scaled rect would have produced y = 107.52, h = 30.72 (~4.5px drift!)
      rect: { left: 100, top: 307.52, width: 182.4, height: 30.72 },
    });
    ancestor.children.add(option);

    const box = measureRelativeBox(option as unknown as HTMLElement, ancestor as unknown as HTMLElement);
    assert.deepEqual(box, { x: 0, y: 112, width: 190, height: 32 });
  });

  it("accumulates offsets through intermediate positioned wrappers and subtracts intermediate scrollTop", () => {
    const ancestor = makeEl({ offsetWidth: 300, offsetHeight: 400 });
    const mid = makeEl({
      offsetLeft: 6,
      offsetTop: 28,
      offsetWidth: 288,
      offsetHeight: 200,
      scrollTop: 14,
      offsetParent: ancestor,
    });
    const item = makeEl({
      offsetLeft: 4,
      offsetTop: 64,
      offsetWidth: 280,
      offsetHeight: 44,
      offsetParent: mid,
    });
    ancestor.children.add(mid);
    mid.children.add(item);

    const box = measureRelativeBox(item as unknown as HTMLElement, ancestor as unknown as HTMLElement);
    assert.deepEqual(box, { x: 10, y: 78, width: 280, height: 44 });
  });

  it("unscales fallback rect when ancestor is static and skipped by offsetParent", () => {
    const ancestor = makeEl({
      offsetWidth: 200,
      offsetHeight: 200,
      rect: { left: 50, top: 100, width: 190, height: 190 }, // scale 0.95
    });
    const item = makeEl({
      offsetWidth: 180,
      offsetHeight: 36,
      offsetParent: null,
      rect: { left: 59.5, top: 195, width: 171, height: 34.2 }, // unscaled x=10, y=100
    });

    const box = measureRelativeBox(item as unknown as HTMLElement, ancestor as unknown as HTMLElement);
    assert.ok(box);
    assert.ok(Math.abs(box.x - 10) < 0.01);
    assert.ok(Math.abs(box.y - 100) < 0.01);
    assert.equal(box.width, 180);
    assert.equal(box.height, 36);
  });

  it("returns null when element or ancestor is null", () => {
    assert.equal(measureRelativeBox(null, null), null);
  });
});
