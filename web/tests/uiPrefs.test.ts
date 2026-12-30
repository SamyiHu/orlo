import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SIDEBAR_FOLDED_TABS,
  DEFAULT_UI_PREFS,
  HOME_LAYOUT_OPTIONS,
  USER_BUBBLE_STYLE_OPTIONS,
  migrateUiPrefs,
  resolveSidebarItemPlacement,
  type HomeLayoutPreset,
  type UserBubbleStyle,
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

  it("backfills userBubbleStyle='soft_cloud', validates enum safely, and keeps unknown keys", () => {
    const validStyles: UserBubbleStyle[] = ["soft_cloud", "accent_frost", "porcelain"];
    assert.deepEqual(
      USER_BUBBLE_STYLE_OPTIONS.map((o) => o.id),
      validStyles
    );
    assert.equal(migrateUiPrefs({}).userBubbleStyle, "soft_cloud");
    for (const style of validStyles) {
      assert.equal(migrateUiPrefs({ userBubbleStyle: style }).userBubbleStyle, style);
    }
    assert.equal(migrateUiPrefs({ userBubbleStyle: "future_bubble_v9" }).userBubbleStyle, "soft_cloud");
    assert.equal(migrateUiPrefs({ userBubbleStyle: 42 }).userBubbleStyle, "soft_cloud");
    const migrated = migrateUiPrefs({
      userBubbleStyle: "porcelain",
      x_future_bubble_opt: true,
    }) as Record<string, unknown>;
    assert.equal(migrated.userBubbleStyle, "porcelain");
    assert.equal(migrated.x_future_bubble_opt, true);
  });

  it("backfills sidebarFoldedTabs with plugins unfolded, preserves explicit [], and keeps unknown future IDs", () => {
    assert.equal(DEFAULT_SIDEBAR_FOLDED_TABS.includes("plugins"), false);
    assert.deepEqual(migrateUiPrefs({}).sidebarFoldedTabs, [...DEFAULT_SIDEBAR_FOLDED_TABS]);
    assert.deepEqual(migrateUiPrefs({ sidebarFoldedTabs: "invalid" }).sidebarFoldedTabs, [
      ...DEFAULT_SIDEBAR_FOLDED_TABS,
    ]);
    // Explicit empty array (user unfolded everything) MUST be preserved
    assert.deepEqual(migrateUiPrefs({ sidebarFoldedTabs: [] }).sidebarFoldedTabs, []);
    // Custom subset + future unknown tab IDs preserved losslessly, deduplicated, non-strings dropped
    assert.deepEqual(
      migrateUiPrefs({
        sidebarFoldedTabs: ["plugins", "history", "plugins", 42, "  future_tab_v9  ", ""],
      }).sidebarFoldedTabs,
      ["plugins", "history", "future_tab_v9"]
    );
  });

  it("backfills sidebarItemPlacement={} and showPinnedSection=true by default", () => {
    const migrated = migrateUiPrefs({});
    assert.deepEqual(migrated.sidebarItemPlacement, {});
    assert.equal(migrated.showPinnedSection, true);
  });

  it("round-trips built-in and plugin:* sidebarItemPlacement overrides and filters invalid values", () => {
    const migrated = migrateUiPrefs({
      sidebarItemPlacement: {
        inbox: "hidden",
        studio: "top",
        bots: "more",
        "plugin:project-mode": "top",
        "plugin:serialkit": "hidden",
        "  trimmed_future  ": "more",
        invalid_val: "floating",
        broken_num: 123,
        "": "top",
      },
      showPinnedSection: false,
    });
    assert.deepEqual(migrated.sidebarItemPlacement, {
      inbox: "hidden",
      studio: "top",
      bots: "more",
      "plugin:project-mode": "top",
      "plugin:serialkit": "hidden",
      trimmed_future: "more",
    });
    assert.equal(migrated.showPinnedSection, false);
    assert.equal(migrateUiPrefs({ showPinnedSection: "yes" }).showPinnedSection, true);
  });

  it("seamlessly migrates legacy sidebarFoldedTabs (folded + unfolded + empty []) into sidebarItemPlacement", () => {
    // Partial fold: folded items become "more", default-folded tabs the user unfolded become "top"
    const migrated = migrateUiPrefs({
      sidebarFoldedTabs: ["studio", "history", "  future_tab  ", 42, ""],
      x_unknown_future: "keep-me",
    }) as Record<string, unknown>;
    assert.deepEqual(migrated.sidebarItemPlacement, {
      studio: "more",
      history: "more",
      future_tab: "more",
      programs: "top",
      bots: "top",
      memory: "top",
    });
    assert.equal(migrated.x_unknown_future, "keep-me");

    // Empty array (user unfolded everything) preserves all default-folded tabs as "top"
    const unfoldedAll = migrateUiPrefs({ sidebarFoldedTabs: [] });
    assert.deepEqual(unfoldedAll.sidebarItemPlacement, {
      studio: "top",
      programs: "top",
      history: "top",
      bots: "top",
      memory: "top",
    });

    // Explicit sidebarItemPlacement (including empty reset `{}`) takes precedence over legacy sidebarFoldedTabs
    const reset = migrateUiPrefs({
      sidebarFoldedTabs: ["studio", "bots"],
      sidebarItemPlacement: {},
    });
    assert.deepEqual(reset.sidebarItemPlacement, {});
  });

  it("resolves sidebar item placements cleanly across focus/full presets and explicit overrides", () => {
    assert.equal(resolveSidebarItemPlacement("inbox", "focus", {}), "top");
    assert.equal(resolveSidebarItemPlacement("plugins", "focus", {}), "top");
    assert.equal(resolveSidebarItemPlacement("studio", "focus", {}), "more");
    assert.equal(resolveSidebarItemPlacement("studio", "full", {}), "top");
    assert.equal(resolveSidebarItemPlacement("studio", "focus", { studio: "top" }), "top");
    assert.equal(resolveSidebarItemPlacement("studio", "full", { studio: "more" }), "more");
    assert.equal(resolveSidebarItemPlacement("bots", "full", { bots: "hidden" }), "hidden");
    assert.equal(resolveSidebarItemPlacement("plugin:demo", "focus", {}, true), "more");
    assert.equal(resolveSidebarItemPlacement("plugin:demo", "focus", {}, false), "top");
    assert.equal(resolveSidebarItemPlacement("plugin:demo", "full", {}, true), "top");
    assert.equal(
      resolveSidebarItemPlacement("plugin:demo", "focus", { "plugin:demo": "hidden" }, false),
      "hidden"
    );
  });

  it("backfills footerBar visibility defaults, preserves partial overrides, and ignores invalid types", () => {
    assert.deepEqual(migrateUiPrefs({}).footerBar, {
      visible: true,
      speed: true,
      cache: true,
      pluginDock: true,
      quota: true,
      context: true,
    });

    const partial = migrateUiPrefs({
      footerBar: {
        visible: true,
        speed: false,
        cache: false,
        pluginDock: "nope",
        quota: false,
      },
    });
    assert.deepEqual(partial.footerBar, {
      visible: true,
      speed: false,
      cache: false,
      pluginDock: true,
      quota: false,
      context: true,
    });

    assert.equal(migrateUiPrefs({ footerBar: { visible: false } }).footerBar.visible, false);

    // Auto-heal inconsistent state where visible=true but all 5 modules are off
    const allOff = migrateUiPrefs({
      footerBar: {
        visible: true,
        speed: false,
        cache: false,
        pluginDock: false,
        quota: false,
        context: false,
      },
    });
    assert.equal(allOff.footerBar.visible, false);
  });

  it("backfills pinnedQuotaKey='' and preserves trimmed custom quota pin key", () => {
    assert.equal(migrateUiPrefs({}).pinnedQuotaKey, "");
    assert.equal(migrateUiPrefs({ pinnedQuotaKey: 123 }).pinnedQuotaKey, "");
    assert.equal(
      migrateUiPrefs({ pinnedQuotaKey: "  agy::claude::weekly  " }).pinnedQuotaKey,
      "agy::claude::weekly"
    );
  });
});
