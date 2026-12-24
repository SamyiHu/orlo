import type { ProjectCapabilitiesResponse } from "../types";

export interface BudgetSegmentSummary {
  rulesPct: number;
  skillsPct: number;
  mcpPct: number;
  pluginsPct: number;
  otherPct: number;
  rulesOverBudget: boolean;
  otherOverBudget: boolean;
}

export function toggleDisabledItem(current: string[], itemId: string, shouldEnable: boolean): string[] {
  const clean = itemId.trim();
  if (!clean) return current;
  const set = new Set(current.map((s) => s.trim()).filter(Boolean));
  if (shouldEnable) {
    set.delete(clean);
  } else {
    set.add(clean);
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

export function computeBudgetSegments(budget: ProjectCapabilitiesResponse["budget"]): BudgetSegmentSummary {
  const rulesBudget = Math.max(1, budget.rules_budget || 20000);
  const otherBudget = Math.max(1, budget.other_budget || 20000);

  const rawRulesPct = (budget.rules_tokens / rulesBudget) * 100;
  const rawSkillsPct = (budget.skills_tokens / otherBudget) * 100;
  const rawMcpPct = (budget.mcp_tokens / otherBudget) * 100;
  const rawPluginsPct = (budget.plugins_tokens / otherBudget) * 100;
  const rawOtherPct = (budget.other_tokens / otherBudget) * 100;

  // Clamp stacked bar widths cleanly to <= 100% while preserving relative proportions
  const totalStacked = rawSkillsPct + rawMcpPct + rawPluginsPct;
  const scale = totalStacked > 100 ? 100 / totalStacked : 1;

  return {
    rulesPct: Math.min(100, Math.max(0, rawRulesPct)),
    skillsPct: Math.max(0, rawSkillsPct * scale),
    mcpPct: Math.max(0, rawMcpPct * scale),
    pluginsPct: Math.max(0, rawPluginsPct * scale),
    otherPct: Math.max(0, rawOtherPct),
    rulesOverBudget: budget.rules_tokens > rulesBudget,
    otherOverBudget: budget.other_tokens > otherBudget,
  };
}

export function formatTokenNumber(tokens: number): string {
  return Math.max(0, Math.round(tokens)).toLocaleString("en-US");
}

export function formatPct(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0%";
  if (value < 0.1) return "<0.1%";
  return `${value.toFixed(1)}%`;
}
