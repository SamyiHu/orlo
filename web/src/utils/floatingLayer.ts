export interface FloatingWindowZLike {
  z: number;
  minimized?: boolean;
}

/**
 * Determines whether the floating window layer should be promoted into the active
 * modal `<dialog>`'s Top Layer:
 * - Only promotes when an open modal dialog exists AND at least one floating window
 *   was opened or focused AFTER that modal opened (`maxWindowZ > modalBaselineZ`).
 */
export function resolveFloatingLayerPromotion(
  hasOpenModal: boolean,
  windows: readonly FloatingWindowZLike[],
  modalBaselineZ: number
): boolean {
  if (!hasOpenModal || windows.length === 0) return false;
  let maxZ = -Infinity;
  for (const w of windows) {
    if (w.z > maxZ) maxZ = w.z;
  }
  return maxZ > modalBaselineZ;
}

/**
 * Determines whether the floating window host should intercept an Escape keypress
 * to dismiss the topmost non-minimized floating window.
 */
export function shouldFloatingLayerHandleEscape(params: {
  hasVisibleWindow: boolean;
  hasOpenModal: boolean;
  isPromotedAboveModal: boolean;
  hasBlockingOverlay: boolean;
}): boolean {
  if (!params.hasVisibleWindow || params.hasBlockingOverlay) return false;
  if (params.hasOpenModal) return params.isPromotedAboveModal;
  return true;
}

// One-shot Escape consumption guard so a single Escape press that closes a promoted
// floating window does not simultaneously dismiss the underlying native `<dialog>`
// via Chromium's CloseWatcher `cancel` event, while a rapid second Escape still closes
// the `<dialog>` cleanly.
const FLOATING_ESCAPE_GUARD_MS = 260;
let floatingEscapeHandledAtMs: number | null = null;

export function markFloatingEscapeHandled(nowMs = Date.now()): void {
  floatingEscapeHandledAtMs = nowMs;
}

export function clearFloatingEscapeHandled(): void {
  floatingEscapeHandledAtMs = null;
}

export function consumeRecentFloatingEscapeHandled(nowMs = Date.now()): boolean {
  if (floatingEscapeHandledAtMs === null) return false;
  const dt = nowMs - floatingEscapeHandledAtMs;
  floatingEscapeHandledAtMs = null;
  return dt >= 0 && dt <= FLOATING_ESCAPE_GUARD_MS;
}

export function shouldModalDeferEscape(params: {
  recentFloatingEscapeConsumed: boolean;
  hasOpenInlinePopover: boolean;
}): boolean {
  return params.recentFloatingEscapeConsumed || params.hasOpenInlinePopover;
}
