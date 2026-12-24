import assert from "node:assert/strict";
import {
  computeBudgetSegments,
  formatPct,
  formatTokenNumber,
  toggleDisabledItem,
} from "../src/utils/projectCapabilities";

{
  // toggleDisabledItem disables and re-enables cleanly while staying sorted & deduped
  const afterDisable = toggleDisabledItem(["zeta", "alpha"], "beta", false);
  assert.deepEqual(afterDisable, ["alpha", "beta", "zeta"]);

  const afterDupDisable = toggleDisabledItem(afterDisable, "beta", false);
  assert.deepEqual(afterDupDisable, ["alpha", "beta", "zeta"]);

  const afterEnable = toggleDisabledItem(afterDupDisable, "beta", true);
  assert.deepEqual(afterEnable, ["alpha", "zeta"]);
}

{
  // computeBudgetSegments scales stacked widths cleanly under normal & over-budget loads
  const normal = computeBudgetSegments({
    rules_tokens: 2535,
    rules_budget: 20000,
    skills_tokens: 6000,
    mcp_tokens: 2800,
    plugins_tokens: 400,
    other_tokens: 9200,
    other_budget: 20000,
    counts: {
      rules: 1,
      skills_enabled: 12,
      skills_total: 14,
      mcp_enabled: 2,
      mcp_total: 3,
      plugins_enabled: 2,
      plugins_total: 2,
    },
  });
  assert.equal(normal.rulesOverBudget, false);
  assert.equal(normal.otherOverBudget, false);
  assert.ok(Math.abs(normal.rulesPct - 12.675) < 0.01);
  assert.ok(Math.abs(normal.skillsPct - 30) < 0.01);
  assert.ok(Math.abs(normal.mcpPct - 14) < 0.01);
  assert.ok(Math.abs(normal.pluginsPct - 2) < 0.01);

  const over = computeBudgetSegments({
    rules_tokens: 25000,
    rules_budget: 20000,
    skills_tokens: 18000,
    mcp_tokens: 6000,
    plugins_tokens: 6000,
    other_tokens: 30000,
    other_budget: 20000,
    counts: {
      rules: 3,
      skills_enabled: 40,
      skills_total: 40,
      mcp_enabled: 8,
      mcp_total: 8,
      plugins_enabled: 4,
      plugins_total: 4,
    },
  });
  assert.equal(over.rulesOverBudget, true);
  assert.equal(over.otherOverBudget, true);
  assert.equal(over.rulesPct, 100);
  const stackedSum = over.skillsPct + over.mcpPct + over.pluginsPct;
  assert.ok(Math.abs(stackedSum - 100) < 0.01, `expected stacked segments clamped to 100%, got ${stackedSum}`);
}

{
  assert.equal(formatTokenNumber(2535), "2,535");
  assert.equal(formatPct(0), "0%");
  assert.equal(formatPct(0.04), "<0.1%");
  assert.equal(formatPct(12.68), "12.7%");
}

console.log("[PASS] projectCapabilities.test.ts");
