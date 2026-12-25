import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_UI_PREFS,
  HOME_LAYOUT_OPTIONS,
  migrateUiPrefs,
  type HomeLayoutPreset,
} from "../src/utils/uiPrefs.ts";

describe("migrateUiPrefs (homeLayout backward & forward compatibility)", () => {
  it("backfills default homeLayout='classic' for legacy wf_ui_prefs_v1 payloads", () => {
    const legacy = {
      schemaVersion: 1,
      defaultTab: "daily",
      uiStyle: "google",
      chatWidth: "narrow",
      sidebarMode: "full",
    };
    const migrated = migrateUiPrefs(legacy);
    assert.equal(migrated.homeLayout, "classic");
    assert.equal(migrated.uiStyle, "google");
    assert.equal(migrated.chatWidth, "narrow");
    assert.equal(migrated.sidebarMode, "full");
  });

  it("preserves all valid HomeLayoutPreset values", () => {
    const validLayouts: HomeLayoutPreset[] = ["classic", "antigravity", "codex", "docked"];
    assert.deepEqual(
      HOME_LAYOUT_OPTIONS.map((o) => o.id),
      validLayouts
    );
    for (const layout of validLayouts) {
      const migrated = migrateUiPrefs({ homeLayout: layout });
      assert.equal(migrated.homeLayout, layout);
    }
  });

  it("falls back safely to 'classic' for invalid or future enum values", () => {
    assert.equal(migrateUiPrefs({ homeLayout: "unknown_future_layout" }).homeLayout, "classic");
    assert.equal(migrateUiPrefs({ homeLayout: 123 }).homeLayout, "classic");
    assert.equal(migrateUiPrefs(null).homeLayout, DEFAULT_UI_PREFS.homeLayout);
  });

  it("preserves unknown future extension keys losslessly", () => {
    const futurePayload = {
      homeLayout: "codex",
      x_future_layout_flag: { enabled: true, density: 2 },
    };
    const migrated = migrateUiPrefs(futurePayload) as Record<string, unknown>;
    assert.equal(migrated.homeLayout, "codex");
    assert.deepEqual(migrated.x_future_layout_flag, { enabled: true, density: 2 });
  });

  it("preserves valid custom keybindings and drops non-string entries", () => {
    const migrated = migrateUiPrefs({
      schemaVersion: 1,
      keybindings: {
        "global.quickSearch": "Ctrl+P",
        "global.toggleSidebar": "",
        "future.customAction": "Alt+F9",
        broken: 123,
      },
    });
    assert.equal(migrated.keybindings["global.quickSearch"], "Ctrl+P");
    assert.equal(migrated.keybindings["global.toggleSidebar"], "");
    assert.equal(migrated.keybindings["future.customAction"], "Alt+F9");
    assert.equal("broken" in migrated.keybindings, false);
  });

  it("backfills holidayEffects='auto' and validates enum safely", () => {
    assert.equal(migrateUiPrefs({}).holidayEffects, "auto");
    assert.equal(migrateUiPrefs({ holidayEffects: "on" }).holidayEffects, "on");
    assert.equal(migrateUiPrefs({ holidayEffects: "off" }).holidayEffects, "off");
    assert.equal(migrateUiPrefs({ holidayEffects: "invalid" }).holidayEffects, "auto");
  });

  it("backfills traceDisplayMode='segmented' and validates enum safely", () => {
    assert.equal(migrateUiPrefs({}).traceDisplayMode, "segmented");
    assert.equal(migrateUiPrefs({ traceDisplayMode: "segmented" }).traceDisplayMode, "segmented");
    assert.equal(migrateUiPrefs({ traceDisplayMode: "unified" }).traceDisplayMode, "unified");
    assert.equal(migrateUiPrefs({ traceDisplayMode: "future_mode" }).traceDisplayMode, "segmented");
  });

  it("backfills busySendMode='queue' and validates enum safely", () => {
    assert.equal(migrateUiPrefs({}).busySendMode, "queue");
    assert.equal(migrateUiPrefs({ busySendMode: "queue" }).busySendMode, "queue");
    assert.equal(migrateUiPrefs({ busySendMode: "steer" }).busySendMode, "steer");
    assert.equal(migrateUiPrefs({ busySendMode: "invalid_mode" }).busySendMode, "queue");
  });
});
