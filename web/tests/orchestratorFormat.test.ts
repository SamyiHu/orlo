import assert from "node:assert/strict";
import {
  buildEffortSelectOptions,
  formatEffortMeta,
  formatRawModelId,
  isEffortConfigOption,
  normalizeEffortValue,
  resolveModelDisplay,
} from "../src/utils/orchestratorFormat.ts";

// 1. Raw JSON-array composite model IDs (e.g., DSH-ACP) format cleanly without leaking brackets/quotes
{
  const f = formatRawModelId('["zai-coding-cn","glm-5.3-flash"]');
  assert.equal(f.label, "glm-5.3-flash");
  assert.equal(f.detail, "zai-coding-cn / glm-5.3-flash");

  const flash = formatRawModelId("auto:flash");
  assert.equal(flash.label, "自动 Flash");

  const plain = formatRawModelId("gemini-4-neon");
  assert.equal(plain.label, "gemini-4-neon");
  assert.equal(plain.detail, undefined);
}

// 2. resolveModelDisplay uses probed option labels, disambiguates duplicates, and gracefully handles unprobed JSON IDs
{
  const opt = {
    id: "model",
    options: [
      {
        name: "ZAI",
        options: [
          { value: '["zai-coding-cn","glm-5.3-flash"]', name: "GLM-5.3-Flash" },
          { value: "shared-a", name: "Shared Model" },
        ],
      },
      {
        name: "OpenRouter",
        options: [{ value: "shared-b", name: "Shared Model" }],
      },
    ],
  };

  const resolved = resolveModelDisplay('["zai-coding-cn","glm-5.3-flash"]', opt);
  assert.equal(resolved.label, "GLM-5.3-Flash");
  assert.equal(resolved.detail, "ZAI / GLM-5.3-Flash");
  assert.equal(resolved.isDefault, false);

  const dup = resolveModelDisplay("shared-a", opt);
  assert.equal(dup.label, "Shared Model (ZAI)");

  const unprobed = resolveModelDisplay('["zai-coding-cn","glm-5.3-flash"]', null);
  assert.equal(unprobed.label, "glm-5.3-flash");
  assert.equal(unprobed.detail, "zai-coding-cn / glm-5.3-flash");

  const empty = resolveModelDisplay("", opt);
  assert.equal(empty.label, "引擎默认");
  assert.equal(empty.isDefault, true);
}

// 3. Effort normalization & display metadata
{
  assert.equal(normalizeEffortValue(undefined), "");
  assert.equal(normalizeEffortValue(""), "");
  assert.equal(normalizeEffortValue("default"), "");
  assert.equal(normalizeEffortValue("  HIGH "), "HIGH");

  const defMeta = formatEffortMeta("default");
  assert.equal(defMeta.isDefault, true);
  assert.equal(defMeta.shortLabel, "默认");
  assert.equal(defMeta.level, 0);

  const xhigh = formatEffortMeta("xhigh");
  assert.equal(xhigh.shortLabel, "极高");
  assert.equal(xhigh.level, 5);
  assert.equal(xhigh.tone, "eff-xhigh");

  const low = formatEffortMeta("low");
  assert.equal(low.shortLabel, "低");
  assert.equal(low.level, 2);
}

// 4. buildEffortSelectOptions adapts to provider-native options OR falls back to 5 standard tiers + preserves saved value
{
  const fallbackOpts = buildEffortSelectOptions(null, "high", "coder");
  assert.equal(fallbackOpts[0].value, "");
  assert.equal(fallbackOpts[0].shortLabel, "默认");
  assert.deepEqual(
    fallbackOpts.slice(1).map((o) => o.value),
    ["minimal", "low", "medium", "high", "xhigh"]
  );

  const nativeOpt = {
    id: "thinking_level",
    category: "thought_level",
    options: [
      { value: "minimal", name: "Minimal" },
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  };
  assert.equal(isEffortConfigOption(nativeOpt), true);
  assert.equal(isEffortConfigOption({ id: "model", category: "model", options: [{ value: "m" }] }), false);

  const nativeBuilt = buildEffortSelectOptions(nativeOpt, "xhigh", "planner");
  assert.deepEqual(
    nativeBuilt.map((o) => o.value),
    ["", "minimal", "low", "high", "xhigh"]
  );
  assert.equal(nativeBuilt[1].badge, "原生");
  assert.equal(nativeBuilt[4].shortLabel, "极高");
}

console.log("PASS orchestratorFormat.test.ts (all assertions ok)");
