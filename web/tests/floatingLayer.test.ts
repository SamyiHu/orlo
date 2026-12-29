import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clearFloatingEscapeHandled,
  consumeRecentFloatingEscapeHandled,
  markFloatingEscapeHandled,
  resolveFloatingLayerPromotion,
  shouldFloatingLayerHandleEscape,
  shouldModalDeferEscape,
} from "../src/utils/floatingLayer.ts";

describe("floatingLayer Top-Layer promotion and Escape layering", () => {
  it("promotes only when an open modal exists and a window was opened/focused above its baseline z", () => {
    // No modal open -> stays in normal DOM layer
    assert.equal(resolveFloatingLayerPromotion(false, [{ z: 100 }], 0), false);
    // Modal opened after existing window (z <= baseline) -> stays behind modal
    assert.equal(resolveFloatingLayerPromotion(true, [{ z: 100 }], 100), false);
    // Window opened or focused while modal is open (z > baseline) -> promote above modal
    assert.equal(resolveFloatingLayerPromotion(true, [{ z: 100 }, { z: 101 }], 100), true);
    // Minimized window opened inside modal still keeps dock interactive in Top Layer
    assert.equal(
      resolveFloatingLayerPromotion(true, [{ z: 101, minimized: true }], 100),
      true
    );
    // All windows closed -> demote cleanly
    assert.equal(resolveFloatingLayerPromotion(true, [], 100), false);
  });

  it("gates floating-layer Escape handling cleanly with or without an open modal", () => {
    assert.equal(
      shouldFloatingLayerHandleEscape({
        hasVisibleWindow: true,
        hasOpenModal: false,
        isPromotedAboveModal: false,
        hasBlockingOverlay: false,
      }),
      true
    );
    // Behind an open modal -> let modal handle Escape
    assert.equal(
      shouldFloatingLayerHandleEscape({
        hasVisibleWindow: true,
        hasOpenModal: true,
        isPromotedAboveModal: false,
        hasBlockingOverlay: false,
      }),
      false
    );
    // Promoted above an open modal -> floating window handles Escape first
    assert.equal(
      shouldFloatingLayerHandleEscape({
        hasVisibleWindow: true,
        hasOpenModal: true,
        isPromotedAboveModal: true,
        hasBlockingOverlay: false,
      }),
      true
    );
    // Blocking SelectPopover open -> defer to popover
    assert.equal(
      shouldFloatingLayerHandleEscape({
        hasVisibleWindow: true,
        hasOpenModal: true,
        isPromotedAboveModal: true,
        hasBlockingOverlay: true,
      }),
      false
    );
  });

  it("consumes Escape guard once so rapid double-Escape closes floating window then modal", () => {
    clearFloatingEscapeHandled();
    assert.equal(consumeRecentFloatingEscapeHandled(1000), false);

    markFloatingEscapeHandled(1000);
    // 1st Escape cancel event within 260ms is deferred (consumed once)
    assert.equal(
      shouldModalDeferEscape({
        recentFloatingEscapeConsumed: consumeRecentFloatingEscapeHandled(1015),
        hasOpenInlinePopover: false,
      }),
      true
    );
    // 2nd Escape 50ms later is NOT deferred -> closes modal cleanly
    assert.equal(
      shouldModalDeferEscape({
        recentFloatingEscapeConsumed: consumeRecentFloatingEscapeHandled(1065),
        hasOpenInlinePopover: false,
      }),
      false
    );

    // Expired guard (>260ms) returns false
    markFloatingEscapeHandled(2000);
    assert.equal(consumeRecentFloatingEscapeHandled(2400), false);
  });
});
