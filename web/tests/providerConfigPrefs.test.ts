import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyProviderConfigSelections,
  buildConfigOverridesForCreate,
  cacheProviderConfigOptions,
  extractValidConfigValues,
  loadProviderConfigCacheForModel,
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

  it("isolates per-model cached options and clamps model-specific thought levels safely", () => {
    const store = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
    };
    try {
      const neonOpts: ConfigOptionItem[] = [
        {
          id: "model",
          name: "Model",
          category: "model",
          currentValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-carbon", name: "Gemini Carbon" },
            { value: "gemini-4-neon", name: "Gemini Neon" },
          ],
        },
        {
          id: "thought_level",
          name: "Thinking",
          category: "thought_level",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra" },
          ],
        },
      ];
      const carbonOpts: ConfigOptionItem[] = [
        {
          ...neonOpts[0],
          currentValue: "gemini-4-carbon",
        },
        {
          id: "thought_level",
          name: "Thinking",
          category: "thought_level",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ];

      cacheProviderConfigOptions("agy-acp", neonOpts);
      cacheProviderConfigOptions("agy-acp", carbonOpts);

      const loadedNeon = loadProviderConfigCacheForModel("agy-acp", "gemini-4-neon");
      const loadedCarbon = loadProviderConfigCacheForModel("agy-acp", "gemini-4-carbon");
      assert.deepEqual([...extractValidConfigValues(loadedNeon[1])], ["low", "medium", "high", "xhigh"]);
      assert.deepEqual([...extractValidConfigValues(loadedCarbon[1])], ["low", "medium", "high"]);

      // Selecting xhigh persists on Neon, and safely clamps back to Carbon's default when switching to Carbon
      const neonApplied = applyProviderConfigSelections(loadedNeon, {
        model: "gemini-4-neon",
        thought_level: "xhigh",
      });
      assert.equal(neonApplied[1].currentValue, "xhigh");

      const carbonApplied = applyProviderConfigSelections(loadedCarbon, {
        model: "gemini-4-carbon",
        thought_level: "xhigh",
      });
      assert.equal(carbonApplied[1].currentValue, "high");
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });
});
