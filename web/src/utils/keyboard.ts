/**
 * Shared keyboard shortcut guards for Orlo.
 * Ensures canvas and workbench hotkeys never hijack text input, IME composition,
 * embedded xterm.js ConPTY terminals, or blocking modal/popover overlays.
 */

const TERMINAL_OR_EDITABLE_SELECTOR = ".ade-term-xterm-host, .xterm, [contenteditable='true']";

const BLOCKING_OVERLAY_SELECTOR = [
  "dialog[open]",
  ".modal-backdrop",
  ".ade-prog-modal-backdrop",
  ".ade-qsearch-backdrop",
  ".sp-popover",
  ".model-picker-popover",
  ".ade-u3-popover",
  ".ade-file-ctx-menu",
  ".ade-thread-menu",
  ".wf-lightbox-backdrop",
].join(", ");

export function isEditableOrTerminalTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest(TERMINAL_OR_EDITABLE_SELECTOR));
}

export function hasBlockingOverlay(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector(BLOCKING_OVERLAY_SELECTOR));
}
