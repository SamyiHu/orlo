import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyProviderConfigSelections,
  buildConfigOverridesForCreate,
  extractValidConfigValues,
} from "../src/utils/providerConfigPrefs.ts";
import type { ConfigOptionItem } from "../src/components/AgentComposer.tsx";

const SAMPLE_OPTIONS: ConfigOptionItem[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    currentValue: "mock-fast",
    options: [
      { value: "mock-fast", name: "Mock Fast" },
      { value: "mock-deep", name: "Mock Deep" },
    ],
  },
  {
    id: "reasoning_effort",
    name: "Reasoning",
    category: "thought_level",
    currentValue: "medium",
    options: [
      {
        group: "standard",
        name: "Standard",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ],
  },
];

describe("providerConfigPrefs (Issue #20 Home composer pre-selection)", () => {
  it("extracts valid values across both flat and grouped config options", () => {
    assert.deepEqual([...extractValidConfigValues(SAMPLE_OPTIONS[0])], ["mock-fast", "mock-deep"]);
    assert.deepEqual([...extractValidConfigValues(SAMPLE_OPTIONS[1])], ["low", "medium", "high"]);
  });

  it("overlays valid user pre-selections and ignores stale/retired values safely", () => {
    const applied = applyProviderConfigSelections(SAMPLE_OPTIONS, {
      model: "mock-deep",
      reasoning_effort: "ultra-retired",
    });
    assert.equal(applied[0].currentValue, "mock-deep");
    // Stale value not in valid options falls back cleanly to backend default
    assert.equal(applied[1].currentValue, "medium");
  });

  it("builds filtered config_overrides for POST /api/threads and falls back gracefully when cache is empty", () => {
    const overrides = buildConfigOverridesForCreate(SAMPLE_OPTIONS, {
      model: "mock-deep",
      reasoning_effort: "high",
      stale_key: "ignored",
    });
    assert.deepEqual(overrides, {
      model: "mock-deep",
      reasoning_effort: "high",
    });

    const fallback = buildConfigOverridesForCreate([], {
      model: "gemini-neon",
      mode: "default",
      empty: "   ",
    });
    assert.deepEqual(fallback, {
      model: "gemini-neon",
      mode: "default",
    });

    assert.equal(buildConfigOverridesForCreate(SAMPLE_OPTIONS, {}), undefined);
  });
});
