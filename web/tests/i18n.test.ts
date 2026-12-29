import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { enUS } from "../src/i18n/en-US.ts";
import { zhCN, type I18nKey } from "../src/i18n/zh-CN.ts";
import { resolveLocale } from "../src/i18n/types.ts";
import {
  BUILTIN_ORCHESTRATOR_PROFILE_IDS,
  localizeOrchestratorProfile,
} from "../src/i18n/orchestratorProfiles.ts";

describe("i18n dictionaries and locale resolution", () => {
  it("keeps 100% key parity and non-empty strings between zh-CN and en-US", () => {
    const zhKeys = Object.keys(zhCN).sort() as I18nKey[];
    const enKeys = Object.keys(enUS).sort() as I18nKey[];
    assert.deepEqual(enKeys, zhKeys);
    for (const k of zhKeys) {
      assert.ok(zhCN[k].trim().length > 0, `zhCN missing text for ${k}`);
      assert.ok(enUS[k].trim().length > 0, `enUS missing text for ${k}`);
    }
  });

  it("resolves explicit and auto locale choices cleanly", () => {
    assert.equal(resolveLocale("zh-CN"), "zh-CN");
    assert.equal(resolveLocale("zh"), "zh-CN");
    assert.equal(resolveLocale("en-US"), "en-US");
    assert.equal(resolveLocale("en"), "en-US");
    assert.equal(resolveLocale("en-GB"), "en-US");
    const autoRes = resolveLocale("auto");
    assert.ok(autoRes === "zh-CN" || autoRes === "en-US");
  });

  it("localizes all 5 built-in orchestrator profiles and preserves custom edits", () => {
    assert.equal(BUILTIN_ORCHESTRATOR_PROFILE_IDS.length, 5);
    for (const id of BUILTIN_ORCHESTRATOR_PROFILE_IDS) {
      const zh = localizeOrchestratorProfile({ id, name: "", description: "" }, "zh-CN");
      const en = localizeOrchestratorProfile({ id, name: "", description: "" }, "en-US");
      assert.ok(zh.name.length > 0 && zh.description.length > 0, `zh missing for ${id}`);
      assert.ok(en.name.length > 0 && en.description.length > 0, `en missing for ${id}`);
      assert.equal(/[\u4e00-\u9fff]/.test(en.name), false, `en name leaked CJK for ${id}: ${en.name}`);
      assert.equal(/[\u4e00-\u9fff]/.test(en.description), false, `en desc leaked CJK for ${id}`);
    }
    const custom = localizeOrchestratorProfile(
      { id: "lead_worker_agy_dsh", name: "My Custom Team", description: "Custom desc" },
      "zh-CN"
    );
    assert.equal(custom.name, "My Custom Team");
    assert.equal(custom.description, "Custom desc");
  });
});
