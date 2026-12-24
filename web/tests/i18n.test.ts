import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { enUS } from "../src/i18n/en-US.ts";
import { zhCN, type I18nKey } from "../src/i18n/zh-CN.ts";
import { resolveLocale } from "../src/i18n/types.ts";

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
});
