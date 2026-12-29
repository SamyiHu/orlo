import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeVerticalFadeFlags,
  isPointerInRightScrollbarHotzone,
} from "../src/utils/autoHideScrollbars.ts";

describe("autoHideScrollbars helpers", () => {
  it("computes vertical fade flags accurately across overflow states", () => {
    assert.deepEqual(computeVerticalFadeFlags(0, 400, 400), {
      fadeTop: false,
      fadeBottom: false,
    });
    assert.deepEqual(computeVerticalFadeFlags(0, 405, 400), {
      fadeTop: false,
      fadeBottom: false,
    });
    assert.deepEqual(computeVerticalFadeFlags(0, 900, 400), {
      fadeTop: false,
      fadeBottom: true,
    });
    assert.deepEqual(computeVerticalFadeFlags(200, 900, 400), {
      fadeTop: true,
      fadeBottom: true,
    });
    assert.deepEqual(computeVerticalFadeFlags(498, 900, 400), {
      fadeTop: true,
      fadeBottom: false,
    });
  });

  it("detects right-edge scrollbar hotzone without triggering in reading center", () => {
    const rect = { left: 264, right: 1440, top: 48, bottom: 900 };
    assert.equal(isPointerInRightScrollbarHotzone(720, 450, rect), false);
    assert.equal(isPointerInRightScrollbarHotzone(1413, 450, rect), false);
    assert.equal(isPointerInRightScrollbarHotzone(1414, 450, rect), true);
    assert.equal(isPointerInRightScrollbarHotzone(1436, 450, rect), true);
    assert.equal(isPointerInRightScrollbarHotzone(1441, 450, rect), false);
    assert.equal(isPointerInRightScrollbarHotzone(1430, 20, rect), false);
    assert.equal(isPointerInRightScrollbarHotzone(1430, 910, rect), false);
  });
});
