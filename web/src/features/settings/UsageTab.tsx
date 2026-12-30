import React, { useCallback, useState } from "react";
import { Plus, Save, Trash2 } from "lucide-react";
import {
  api,
  type CustomModelRate,
  type UsageAnalyticsResponse,
} from "../../api/client";
import { SelectPopover } from "../../components/SelectPopover";
import { UsageAnalyticsBoard } from "../../components/UsageAnalyticsBoard";
import type { UiPrefs } from "../../utils/uiPrefs";
import { useI18n } from "../../i18n";

export interface UsageTabProps {
  tabPanelAnimClass?: string;
  uiPrefs: UiPrefs;
  patchUiPrefs: (patch: Partial<UiPrefs>) => void;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

export const UsageTab: React.FC<UsageTabProps> = ({
  tabPanelAnimClass,
  uiPrefs,
  patchUiPrefs,
  showToast,
}) => {
  const { pick } = useI18n();
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [hydrated, setHydrated] = useState(false);
  const [saving, setSaving] = useState(false);

  const [currency, setCurrency] = useState<"USD" | "CNY">("USD");
  const [usdToCny, setUsdToCny] = useState("7.25");
  const [dailyTokenBudgetM, setDailyTokenBudgetM] = useState("5");
  const [dailyCostBudgetUsd, setDailyCostBudgetUsd] = useState("10");
  const [customRates, setCustomRates] = useState<CustomModelRate[]>([]);

  const handleBoardLoaded = useCallback(
    (data: UsageAnalyticsResponse) => {
      if (hydrated || !data?.pricing_config) return;
      const cfg = data.pricing_config;
      setCurrency(cfg.currency === "CNY" ? "CNY" : "USD");
      setUsdToCny(String(cfg.usd_to_cny ?? 7.25));
      setDailyTokenBudgetM(
        cfg.daily_token_budget > 0
          ? String(Number((cfg.daily_token_budget / 1_000_000).toFixed(2)))
          : "0"
      );
      setDailyCostBudgetUsd(String(cfg.daily_cost_budget_usd ?? 10));
      setCustomRates(Array.isArray(cfg.custom_rates) ? cfg.custom_rates : []);
      setHydrated(true);
    },
    [hydrated]
  );

  const handleAddCustomRate = () => {
    setCustomRates((prev) => [
      ...prev,
      {
        pattern: "",
        label: "",
        input_per_m: 1.0,
        cache_read_per_m: 0.25,
        cache_write_per_m: 1.0,
        output_per_m: 4.0,
      },
    ]);
  };

  const handleUpdateRate = (idx: number, patch: Partial<CustomModelRate>) => {
    setCustomRates((prev) =>
      prev.map((item, i) => (i === idx ? { ...item, ...patch } : item))
    );
  };

  const handleDeleteRate = (idx: number) => {
    setCustomRates((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSavePricing = async () => {
    setSaving(true);
    try {
      const fx = Math.max(0.5, Number(usdToCny) || 7.25);
      const tokenBudget = Math.max(0, Math.round((Number(dailyTokenBudgetM) || 0) * 1_000_000));
      const costBudget = Math.max(0, Number(dailyCostBudgetUsd) || 0);
      const cleanedRates = customRates
        .filter((r) => r.pattern.trim().length > 0)
        .map((r) => ({
          pattern: r.pattern.trim(),
          label: r.label.trim() || r.pattern.trim(),
          input_per_m: Math.max(0, Number(r.input_per_m) || 0),
          cache_read_per_m: Math.max(0, Number(r.cache_read_per_m) || 0),
          cache_write_per_m: Math.max(0, Number(r.cache_write_per_m ?? r.input_per_m) || 0),
          output_per_m: Math.max(0, Number(r.output_per_m) || 0),
        }));
      await api.saveUsagePricing({
        currency,
        usd_to_cny: fx,
        daily_token_budget: tokenBudget,
        daily_cost_budget_usd: costBudget,
        custom_rates: cleanedRates,
      });
      setCustomRates(cleanedRates);
      setRefreshNonce((n) => n + 1);
      showToast(pick("已保存日额度与 API 折算单价配置", "Saved daily quota & API pricing settings"), "ok");
    } catch (e: any) {
      showToast(e?.message || pick("保存单价配置失败", "Failed to save pricing config"), "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div key="panel-usage" className={`ade-usage-settings-stack ${tabPanelAnimClass || ""}`}>
      <UsageAnalyticsBoard
        variant="settings"
        refreshNonce={refreshNonce}
        onDataLoaded={handleBoardLoaded}
      />

      <section className="ade-settings-section">
        <div className="ade-settings-section-head">
          <h3>{pick("主页展示与日额度 / API 单价配置", "Home Widget, Daily Quota & API Rates")}</h3>
          <p>
            {pick(
              "自定义空白主页展示开关、每日消耗预警目标及按 1M Tokens 的模型折算单价（本地保存，仅用于个人估算）。",
              "Control the blank Home widget, daily quota targets, and per-1M-token model rates (stored locally for estimation)."
            )}
          </p>
        </div>

        <div className="ade-settings-card">
          <div className="ade-settings-row">
            <div className="ade-settings-row-text">
              <div className="ade-settings-row-title">
                {pick("在空白主页显示 Token 与日额度看板", "Show Usage & Quota Board on Blank Home")}
              </div>
              <div className="ade-settings-row-desc">
                {pick(
                  "经典居中主页下方显示 38px 单行摘要条，点击「概览 / 模型 / 配额」可就地弹出三 Tab 紧凑浮层；极简底舱模式下直接常驻显示。",
                  "Shows a 38px summary strip with an on-demand 3-Tab popover on Classic Home, or an inline 3-Tab card in Minimal Dock mode."
                )}
              </div>
            </div>
            <label className="ade-switch" aria-label={pick("在空白主页显示用量看板", "Show usage board on Home")}>
              <input
                type="checkbox"
                data-testid="settings-toggle-home-usage-board"
                checked={uiPrefs.showHomeUsageBoard}
                onChange={(e) =>
                  patchUiPrefs({ showHomeUsageBoard: e.target.checked })
                }
              />
              <span className="ade-switch-track" />
            </label>
          </div>

          <div className="ade-usage-budget-grid">
            <label className="ade-mcp-field">
              <span>{pick("默认折算币种", "Default Currency")}</span>
              <SelectPopover
                value={currency}
                options={[
                  { value: "USD", label: "USD ($)", subtitle: pick("美元折算（默认）", "US Dollar (Default)") },
                  { value: "CNY", label: "CNY (¥)", subtitle: pick("按汇率折算人民币", "Chinese Yuan via FX rate") },
                ]}
                onChange={(v) => setCurrency(v === "CNY" ? "CNY" : "USD")}
                ariaLabel={pick("默认折算币种", "Default Currency")}
              />
            </label>

            <label className="ade-mcp-field">
              <span>{pick("USD → CNY 参考汇率", "USD → CNY FX Rate")}</span>
              <input
                type="number"
                step="0.05"
                min="1"
                max="30"
                className="input"
                value={usdToCny}
                onChange={(e) => setUsdToCny(e.target.value)}
              />
            </label>

            <label className="ade-mcp-field">
              <span>{pick("日 Token 额度目标（百万 / M，0 为不设限）", "Daily Token Quota (Millions, 0 = unset)")}</span>
              <input
                type="number"
                step="0.5"
                min="0"
                className="input"
                data-testid="usage-daily-token-budget-input"
                value={dailyTokenBudgetM}
                onChange={(e) => setDailyTokenBudgetM(e.target.value)}
              />
            </label>

            <label className="ade-mcp-field">
              <span>{pick("日 API 折算预算（USD / 日，0 为不设限）", "Daily Cost Budget (USD / day, 0 = unset)")}</span>
              <input
                type="number"
                step="1"
                min="0"
                className="input"
                data-testid="usage-daily-cost-budget-input"
                value={dailyCostBudgetUsd}
                onChange={(e) => setDailyCostBudgetUsd(e.target.value)}
              />
            </label>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 6 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text)" }}>
                {pick("自定义模型单价覆盖（USD / 1M Tokens）", "Custom Model Rate Overrides (USD / 1M Tokens)")}
              </span>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                data-testid="usage-add-custom-rate-btn"
                onClick={handleAddCustomRate}
              >
                <Plus size={12.5} />
                <span>{pick("添加单价规则", "Add Custom Rate")}</span>
              </button>
            </div>

            {customRates.length > 0 && (
              <div className="ade-usage-rate-list">
                <div className="ade-usage-rate-row ade-usage-rate-head">
                  <span>{pick("匹配关键词（模型 / 引擎）", "Match Pattern")}</span>
                  <span>{pick("显示名称", "Label")}</span>
                  <span>{pick("输入 $/1M", "In $/1M")}</span>
                  <span>{pick("缓存 $/1M", "Cache $/1M")}</span>
                  <span>{pick("输出 $/1M", "Out $/1M")}</span>
                  <span />
                </div>
                {customRates.map((rate, idx) => (
                  <div key={idx} className="ade-usage-rate-row">
                    <input
                      type="text"
                      className="input"
                      placeholder="e.g. gemini-4-neon"
                      value={rate.pattern}
                      onChange={(e) => handleUpdateRate(idx, { pattern: e.target.value })}
                    />
                    <input
                      type="text"
                      className="input"
                      placeholder={pick("可选名称", "Optional")}
                      value={rate.label}
                      onChange={(e) => handleUpdateRate(idx, { label: e.target.value })}
                    />
                    <input
                      type="number"
                      step="0.05"
                      min="0"
                      className="input"
                      value={rate.input_per_m}
                      onChange={(e) => handleUpdateRate(idx, { input_per_m: Number(e.target.value) })}
                    />
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      className="input"
                      value={rate.cache_read_per_m}
                      onChange={(e) => handleUpdateRate(idx, { cache_read_per_m: Number(e.target.value) })}
                    />
                    <input
                      type="number"
                      step="0.05"
                      min="0"
                      className="input"
                      value={rate.output_per_m}
                      onChange={(e) => handleUpdateRate(idx, { output_per_m: Number(e.target.value) })}
                    />
                    <button
                      type="button"
                      className="ade-icon-btn sm"
                      aria-label={pick("删除规则", "Remove rate")}
                      onClick={() => handleDeleteRate(idx)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 4 }}>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                data-testid="usage-save-pricing-btn"
                disabled={saving}
                onClick={() => void handleSavePricing()}
              >
                <Save size={13} />
                <span>{saving ? pick("保存中...", "Saving...") : pick("保存日额度与单价配置", "Save Quota & Pricing")}</span>
              </button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
};
