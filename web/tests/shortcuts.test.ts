import test from "node:test";
import assert from "node:assert/strict";
import {
  SHORTCUT_CATALOG,
  countCustomizedShortcuts,
  eventToCombo,
  findShortcutConflicts,
  formatComboDisplay,
  getEffectiveShortcut,
  isRecordingShortcut,
  matchesShortcut,
  normalizeCombo,
  setShortcutRecording,
  validateRecordedCombo,
} from "../src/utils/shortcuts";

function makeKeyEvent(init: {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}): KeyboardEvent {
  return {
    key: init.key,
    code: init.code ?? "",
    ctrlKey: Boolean(init.ctrlKey),
    metaKey: Boolean(init.metaKey),
    altKey: Boolean(init.altKey),
    shiftKey: Boolean(init.shiftKey),
  } as KeyboardEvent;
}

test("normalizeCombo canonicalizes modifier order and keys", () => {
  assert.equal(normalizeCombo("shift+ctrl+p"), "Ctrl+Shift+P");
  assert.equal(normalizeCombo("alt+z"), "Alt+Z");
  assert.equal(normalizeCombo("Ctrl++"), "Ctrl+=");
  assert.equal(normalizeCombo(""), "");
  assert.equal(normalizeCombo("Ctrl"), null);
});

test("eventToCombo uses physical code fallback for punctuation and letters", () => {
  assert.equal(
    eventToCombo(makeKeyEvent({ key: "k", code: "KeyK", ctrlKey: true })),
    "Ctrl+K"
  );
  assert.equal(
    eventToCombo(makeKeyEvent({ key: "?", code: "Slash", ctrlKey: true, shiftKey: true })),
    "Ctrl+Shift+/"
  );
  assert.equal(
    eventToCombo(makeKeyEvent({ key: "Control", code: "ControlLeft", ctrlKey: true })),
    null
  );
});

test("validateRecordedCombo blocks bare letters and Escape, accepts Ctrl/Alt/F-keys", () => {
  assert.equal(validateRecordedCombo("K").ok, false);
  assert.equal(validateRecordedCombo("Escape").ok, false);
  assert.equal(validateRecordedCombo("Ctrl+Shift+K").ok, true);
  assert.equal(validateRecordedCombo("F6").ok, true);
});

test("matchesShortcut respects custom overrides, disabled bindings, and recording guard", () => {
  const custom = { "global.quickSearch": "Ctrl+P", "global.toggleSidebar": "" };
  const ctrlP = makeKeyEvent({ key: "p", code: "KeyP", ctrlKey: true });
  const ctrlK = makeKeyEvent({ key: "k", code: "KeyK", ctrlKey: true });
  const ctrlB = makeKeyEvent({ key: "b", code: "KeyB", ctrlKey: true });

  assert.equal(matchesShortcut(ctrlP, "global.quickSearch", custom), true);
  assert.equal(matchesShortcut(ctrlK, "global.quickSearch", custom), false);
  assert.equal(matchesShortcut(ctrlB, "global.toggleSidebar", custom), false);

  // While recording, all runtime matchers must yield
  setShortcutRecording(true);
  try {
    assert.equal(isRecordingShortcut(), true);
    assert.equal(matchesShortcut(ctrlP, "global.quickSearch", custom), false);
  } finally {
    setShortcutRecording(false);
  }
  assert.equal(matchesShortcut(ctrlP, "global.quickSearch", custom), true);
});

test("findShortcutConflicts checks overlapping scopes only", () => {
  // Global conflicts with daily/studio
  const globalConflict = findShortcutConflicts("global.newThread", "Ctrl+Shift+D", {});
  assert.equal(globalConflict.some((d) => d.id === "daily.toggleDiff"), true);

  // Daily and Studio do not conflict with each other
  const nonOverlap = findShortcutConflicts("daily.toggleDiff", "Ctrl+Shift+L", {});
  assert.equal(nonOverlap.length, 0);
});

test("getEffectiveShortcut, countCustomizedShortcuts, and formatComboDisplay work reliably", () => {
  assert.ok(SHORTCUT_CATALOG.length >= 15);
  assert.equal(getEffectiveShortcut("global.quickSearch", {}), "Ctrl+K");
  assert.equal(getEffectiveShortcut("global.quickSearch", { "global.quickSearch": "" }), "");
  assert.equal(
    countCustomizedShortcuts({ "global.quickSearch": "Ctrl+P", "daily.toggleDiff": "" }),
    2
  );
  assert.equal(formatComboDisplay("Ctrl+Shift+P"), "Ctrl + Shift + P");
  assert.equal(formatComboDisplay("Ctrl+="), "Ctrl + +");
  assert.equal(formatComboDisplay(""), "未绑定");
});
