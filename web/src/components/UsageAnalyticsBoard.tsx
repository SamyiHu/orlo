import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  ArrowUpRight,
  BarChart3,
  Columns2,
  EyeOff,
  Flame,
  Minimize2,
  RefreshCw,
  TrendingUp,
} from "lucide-react";
import {
  api,
  type UsageAnalyticsResponse,
  type UsageDailyPoint,
  type UsageModelBreakdown,
} from "../api/client";
import type { UsageQuotaGroup } from "../types";
import { useRunStore } from "../stores/runStore";
import { useGraphStore } from "../stores/graphStore";
import { useI18n } from "../i18n";
import { MiniRing } from "./ContextUsagePopover";
import { HarnessAvatar } from "./HarnessAvatar";
import { resolveProviderDisplayName } from "../utils/providerIdentity";
import type { HomeLayoutPreset } from "../utils/uiPrefs";
import {
  computeQuotaPaceInfo,
  formatBookEquivalent,
  formatCompactQuotaLabel,
  prettifyModelDisplayName,
  resolveDisplayedQuotaBucket,
} from "../utils/usageBarLayout";

type RangeOption = 7 | 30 | 90;
type CurrencyCode = "USD" | "CNY";
type HeatmapMetric = "tokens" | "cost";
type TrendSeriesMode = "cost" | "tokens";
type HomeCardTab = "overview" | "models" | "quotas";
type MetricScope = "all" | "billable";

const MODEL_SERIES_COLORS = [
  "var(--accent)",
  "var(--amber)",
  "var(--emerald)",
  "var(--violet)",
  "var(--teal)",
  "var(--rose)",
  "var(--cyan)",
] as const;

function resolveModelSeriesColorMap(models: UsageModelBreakdown[]): Map<string, string> {
  const map = new Map<string, string>();
  const used = new Set<string>();
  const preferToken = (m: UsageModelBreakdown): string => {
    const hay = `${m.provider_id} ${m.model_id} ${m.display_model}`.toLowerCase();
    if (/claude|anthropic|sonnet|opus|haiku/.test(hay)) return "var(--amber)";
    if (/deepseek|dsh/.test(hay)) return "var(--violet)";
    if (/gpt|openai|codex|o[134]/.test(hay)) return "var(--emerald)";
    if (/gemini|agy|neon|carbon|helium|orchestrator/.test(hay)) return "var(--accent)";
    return "var(--teal)";
  };
  for (const m of models) {
    const key = `${m.provider_id}::${m.model_id}`;
    const preferred = preferToken(m);
    const chosen = !used.has(preferred)
      ? preferred
      : MODEL_SERIES_COLORS.find((c) => !used.has(c)) ||
        MODEL_SERIES_COLORS[map.size % MODEL_SERIES_COLORS.length];
    used.add(chosen);
    map.set(key, chosen);
  }
  return map;
}

function getDailyScopeTokens(d: UsageDailyPoint | undefined | null, scope: MetricScope): number {
  if (!d) return 0;
  if (scope === "billable") {
    return Math.max(
      0,
      (d.uncached_input_tokens || 0) + (d.cache_write_tokens || 0) + (d.output_tokens || 0)
    );
  }
  return d.total_tokens || 0;
}

function getModelScopeTokens(m: UsageModelBreakdown, scope: MetricScope): number {
  if (scope === "billable") {
    return Math.max(
      0,
      (m.uncached_input_tokens || 0) + (m.cache_write_tokens || 0) + (m.output_tokens || 0)
    );
  }
  return m.total_tokens || 0;
}

export interface UsageAnalyticsBoardProps {
  variant: "home" | "settings";
  homeLayout?: HomeLayoutPreset;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  onHideFromHome?: () => void;
  /** Currently selected engine ID on the Home stage (used to prioritize matching live quota). */
  providerId?: string;
  /** Currently selected model ID/name on the Home stage. */
  modelName?: string;
  /** Optional user-pinned quota bucket key from uiPrefs. */
  pinnedQuotaKey?: string;
  /** Increment to force re-fetch after pricing config is saved in Settings. */
  refreshNonce?: number;
  /** Optional callback to propagate latest pricing config to Settings editor. */
  onDataLoaded?: (data: UsageAnalyticsResponse) => void;
}

export function formatTokensCompact(n: number): string {
  const v = Number(n) || 0;
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

export function formatCurrencyAmount(
  usd: number,
  currency: CurrencyCode,
  usdToCny: number
): string {
  const val = currency === "CNY" ? usd * usdToCny : usd;
  const sym = currency === "CNY" ? "¥" : "$";
  if (val === 0) return `${sym}0.00`;
  if (val < 0.01) return `${sym}${val.toFixed(4)}`;
  if (val < 100) return `${sym}${val.toFixed(2)}`;
  return `${sym}${val.toFixed(1)}`;
}

function buildSmoothPath(points: Array<{ x: number; y: number }>): string {
  if (points.length === 0) return "";
  if (points.length === 1) return `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  let d = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(points.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    // Clamp control point Y to avoid overshoot below baseline or above local extrema
    const minY = Math.min(p1.y, p2.y);
    const maxY = Math.max(p1.y, p2.y);
    const c1y = Math.max(minY, Math.min(maxY, cp1y));
    const c2y = Math.max(minY, Math.min(maxY, cp2y));
    d += ` C ${cp1x.toFixed(2)} ${c1y.toFixed(2)}, ${cp2x.toFixed(2)} ${c2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return d;
}

function formatShortMd(ymd: string): string {
  if (!ymd || ymd.length < 10) return ymd || "";
  return `${ymd.slice(5, 7)}/${ymd.slice(8, 10)}`;
}

function getMonthLabel(ymd: string, isEn: boolean): string {
  const m = Number(ymd.slice(5, 7));
  if (!m || m < 1 || m > 12) return "";
  if (isEn) {
    return ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m - 1];
  }
  return `${m}月`;
}

export const UsageAnalyticsBoard: React.FC<UsageAnalyticsBoardProps> = ({
  variant,
  homeLayout = "classic",
  onHideFromHome,
  providerId,
  modelName,
  pinnedQuotaKey,
  refreshNonce = 0,
  onDataLoaded,
}) => {
  const { locale, pick } = useI18n();
  const isEn = locale === "en-US";
  const gradId = `ade-usage-area-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const acpProviders = useRunStore((s) => s.overview?.acp_providers);

  const [data, setData] = useState<UsageAnalyticsResponse | null>(null);
  const [quotas, setQuotas] = useState<UsageQuotaGroup[]>([]);
  const [loading, setLoading] = useState(false);
  const [range, setRange] = useState<RangeOption>(30);
  const [currencyOverride, setCurrencyOverride] = useState<CurrencyCode | null>(null);
  const [heatmapMetric, setHeatmapMetric] = useState<HeatmapMetric>("tokens");
  const [trendMode, setTrendMode] = useState<TrendSeriesMode>("cost");
  const [hoveredDay, setHoveredDay] = useState<UsageDailyPoint | null>(null);
  const [hoveredTrendIdx, setHoveredTrendIdx] = useState<number | null>(null);

  // Scheme 2 & Inline 3-Tab Compact Card state
  const [activeCardTab, setActiveCardTab] = useState<HomeCardTab>("overview");
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [metricScope, setMetricScope] = useState<MetricScope>(() => {
    if (typeof window === "undefined") return "all";
    try {
      return window.localStorage.getItem("wf_usage_metric_scope_v1") === "billable"
        ? "billable"
        : "all";
    } catch {
      return "all";
    }
  });
  const [twoCol, setTwoCol] = useState(false);
  const [focusedModelKey, setFocusedModelKey] = useState("");
  const [syncCooldownSec, setSyncCooldownSec] = useState(0);
  const [popoverCoords, setPopoverCoords] = useState<{
    left: number;
    width: number;
    top?: number;
    bottom?: number;
    maxHeight: number;
    placement: "up" | "down";
  }>({
    left: 16,
    width: 440,
    bottom: 64,
    maxHeight: 460,
    placement: "up",
  });

  const stripRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const fetchAll = useCallback(
    async (forceRefreshQuotas = false) => {
      setLoading(true);
      try {
        const [analyticsRes, quotasRes] = await Promise.allSettled([
          api.getUsageAnalytics(168),
          api.getUsageQuotas(forceRefreshQuotas),
        ]);
        if (analyticsRes.status === "fulfilled" && analyticsRes.value) {
          setData(analyticsRes.value);
          onDataLoaded?.(analyticsRes.value);
        }
        if (quotasRes.status === "fulfilled" && Array.isArray(quotasRes.value?.groups)) {
          setQuotas(quotasRes.value.groups);
        }
      } finally {
        setLoading(false);
      }
    },
    [onDataLoaded]
  );

  useEffect(() => {
    void fetchAll(false);
  }, [fetchAll, refreshNonce]);

  useEffect(() => {
    if (syncCooldownSec <= 0) return;
    const timer = window.setInterval(() => {
      setSyncCooldownSec((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [syncCooldownSec > 0]);

  const handleManualSyncQuotas = useCallback(() => {
    if (syncCooldownSec > 0 || loading) return;
    setSyncCooldownSec(60);
    void fetchAll(true);
  }, [fetchAll, loading, syncCooldownSec]);

  const handleSetMetricScope = useCallback((next: MetricScope) => {
    setMetricScope(next);
    try {
      window.localStorage.setItem("wf_usage_metric_scope_v1", next);
    } catch {
      // ignore storage failure
    }
  }, []);

  const updatePopoverPosition = useCallback(() => {
    const rect = stripRef.current?.getBoundingClientRect();
    if (!rect || typeof window === "undefined") return;
    const consoleEl = stripRef.current?.closest(".ade-home-console") as HTMLElement | null;
    const consoleRect = consoleEl?.getBoundingClientRect();
    const stageEl = stripRef.current?.closest(
      ".ade-hero-stage, .ade-bottom-layout-stage, .ade-content-host"
    ) as HTMLElement | null;
    const stageRect = stageEl?.getBoundingClientRect();
    const minLeft = stageRect ? Math.max(12, Math.round(stageRect.left + 12)) : 12;
    const maxRight = stageRect
      ? Math.min(window.innerWidth - 12, Math.round(stageRect.right - 12))
      : window.innerWidth - 12;
    const availW = Math.max(300, maxRight - minLeft);
    const wantWide = twoCol && activeCardTab === "overview" && availW >= 620;
    const desiredW = wantWide ? 640 : 440;
    const width = Math.min(desiredW, availW);
    const anchorRight = consoleRect ? consoleRect.right : rect.right;
    const rightAlignedLeft = anchorRight - width;
    const left = Math.max(minLeft, Math.min(rightAlignedLeft, maxRight - width));

    const anchorTop = consoleRect ? Math.min(rect.top, consoleRect.top) : rect.top;
    const spaceAbove = anchorTop - 12;
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const preferDown = homeLayout === "classic";
    const placement: "up" | "down" = preferDown
      ? spaceBelow >= 300 || spaceBelow >= spaceAbove
        ? "down"
        : "up"
      : spaceAbove >= 260 || spaceAbove >= spaceBelow
        ? "up"
        : "down";
    const avail = placement === "up" ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(220, Math.min(540, Math.floor(avail - 10)));

    if (placement === "up") {
      setPopoverCoords({
        left: Math.round(left),
        width: Math.round(width),
        top: undefined,
        bottom: Math.max(12, Math.round(window.innerHeight - anchorTop + 10)),
        maxHeight,
        placement,
      });
    } else {
      setPopoverCoords({
        left: Math.round(left),
        width: Math.round(width),
        top: Math.min(window.innerHeight - 120, Math.round(rect.bottom + 8)),
        bottom: undefined,
        maxHeight,
        placement,
      });
    }
  }, [twoCol, activeCardTab, homeLayout]);

  // Promote floating 3-Tab card to browser Top Layer via native popover="manual"
  useLayoutEffect(() => {
    if (variant !== "home" || !popoverOpen) return;
    const el = popoverRef.current as
      | (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void })
      | null;
    if (!el) return;
    if (typeof el.showPopover === "function") {
      try {
        if (!el.matches(":popover-open")) el.showPopover();
      } catch {
        // graceful fixed-position fallback
      }
    }
    return () => {
      if (typeof el.hidePopover === "function") {
        try {
          if (el.matches(":popover-open")) el.hidePopover();
        } catch {
          // ignore
        }
      }
    };
  }, [variant, popoverOpen]);

  useLayoutEffect(() => {
    if (variant !== "home" || !popoverOpen) return;
    updatePopoverPosition();
    const onResize = () => updatePopoverPosition();
    const onScroll = (ev: Event) => {
      if (popoverRef.current && ev.target instanceof Node && popoverRef.current.contains(ev.target)) {
        return;
      }
      updatePopoverPosition();
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [variant, popoverOpen, updatePopoverPosition]);

  // Outside pointerdown, Escape (two-stage: reset focus -> close popover), and modal-opened auto-close
  useEffect(() => {
    if (variant !== "home") return;
    const onModalOpened = () => setPopoverOpen(false);
    window.addEventListener("wf:modal-opened", onModalOpened);
    return () => window.removeEventListener("wf:modal-opened", onModalOpened);
  }, [variant]);

  useEffect(() => {
    if (variant !== "home" || !popoverOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (popoverRef.current?.contains(target) || stripRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest(".sp-popover, .model-picker-popover")) return;
      setPopoverOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (document.querySelector("dialog[open], .sp-popover, .model-picker-popover, .ade-file-ctx-menu")) return;
      e.preventDefault();
      e.stopPropagation();
      if (activeCardTab === "models" && focusedModelKey) {
        setFocusedModelKey("");
        return;
      }
      setPopoverOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [variant, popoverOpen, activeCardTab, focusedModelKey]);

  const currency: CurrencyCode =
    currencyOverride ||
    (data?.pricing_config?.currency === "CNY" ? "CNY" : "USD");
  const usdToCny = data?.pricing_config?.usd_to_cny || 7.25;

  const openFullUsageSettings = () => {
    try {
      window.sessionStorage.setItem("wf_settings_subtab", "usage");
    } catch {
      // ignore
    }
    setActiveTab("settings");
    window.dispatchEvent(new CustomEvent("wf:open-settings-tab", { detail: "usage" }));
  };

  const activeSummary = useMemo(() => {
    if (!data) return null;
    if (range === 7) return data.summary_7d;
    if (range === 90) return data.summary_90d;
    return data.summary_30d;
  }, [data, range]);

  const activeModels: UsageModelBreakdown[] = useMemo(() => {
    if (!data) return [];
    if (range === 7) return data.by_model_7d || [];
    if (range === 90) return data.by_model_90d || [];
    return data.by_model_30d || [];
  }, [data, range]);

  // Build GitHub/ClaudeDesk-style Mon..Sun week columns
  const heatmapGrid = useMemo(() => {
    const daily = data?.daily || [];
    const weeksLimit = variant === "settings" ? 20 : 16;
    const slice = daily.slice(-weeksLimit * 7);
    if (slice.length === 0) {
      return { weeks: [] as Array<Array<UsageDailyPoint | null>>, monthLabels: [] as string[], maxVal: 0 };
    }

    const firstWeekday = slice[0].weekday ?? 0; // 0 = Mon .. 6 = Sun
    const padded: Array<UsageDailyPoint | null> = [];
    for (let i = 0; i < firstWeekday; i++) padded.push(null);
    for (const d of slice) padded.push(d);
    while (padded.length % 7 !== 0) padded.push(null);

    const weeks: Array<Array<UsageDailyPoint | null>> = [];
    for (let i = 0; i < padded.length; i += 7) {
      weeks.push(padded.slice(i, i + 7));
    }

    const monthLabels: string[] = [];
    let lastMonth = "";
    for (const w of weeks) {
      const firstReal = w.find((c): c is UsageDailyPoint => c !== null);
      const mKey = firstReal ? firstReal.date.slice(0, 7) : "";
      if (firstReal && mKey !== lastMonth) {
        monthLabels.push(getMonthLabel(firstReal.date, isEn));
        lastMonth = mKey;
      } else {
        monthLabels.push("");
      }
    }

    const maxVal = slice.reduce((acc, d) => {
      const v = heatmapMetric === "cost" ? d.cost_usd : d.total_tokens;
      return Math.max(acc, v);
    }, 0);

    return { weeks, monthLabels, maxVal };
  }, [data?.daily, variant, isEn, heatmapMetric]);

  const computeHeatLevel = (pt: UsageDailyPoint | null): number => {
    if (!pt) return 0;
    const val = heatmapMetric === "cost" ? pt.cost_usd : pt.total_tokens;
    if (val <= 0 || heatmapGrid.maxVal <= 0) return 0;
    // Slight square-root easing so medium days remain distinguishable next to 1 huge spike day
    const ratio = Math.sqrt(val / heatmapGrid.maxVal);
    if (ratio < 0.25) return 1;
    if (ratio < 0.52) return 2;
    if (ratio < 0.78) return 3;
    return 4;
  };

  // Build SVG trend chart points over selected range (7 / 30 / 90 days)
  const trendChart = useMemo(() => {
    const daily = data?.daily || [];
    const series = daily.slice(-range);
    const W = 420;
    const H = 122;
    const padL = 6;
    const padR = 46;
    const padT = 10;
    const padB = 20;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;

    if (series.length === 0) {
      return {
        W,
        H,
        padL,
        padR,
        padT,
        padB,
        innerH,
        series,
        maxY: 1,
        primaryPts: [] as Array<{ x: number; y: number }>,
        cachePts: [] as Array<{ x: number; y: number }>,
        outputPts: [] as Array<{ x: number; y: number }>,
        primaryPath: "",
        areaPath: "",
        cachePath: "",
        outputPath: "",
        yTicks: [] as Array<{ y: number; label: string }>,
        xTicks: [] as Array<{ x: number; label: string }>,
      };
    }

    const rawMax = series.reduce((m, d) => {
      if (trendMode === "cost") return Math.max(m, d.cost_usd);
      return Math.max(m, d.total_tokens);
    }, 0);
    const maxY = rawMax > 0 ? rawMax * 1.12 : 1;

    const toX = (i: number) =>
      series.length === 1 ? padL + innerW / 2 : padL + (i / (series.length - 1)) * innerW;
    const toY = (val: number) => padT + innerH - Math.min(1, Math.max(0, val / maxY)) * innerH;

    const primaryPts = series.map((d, i) => ({
      x: toX(i),
      y: toY(trendMode === "cost" ? d.cost_usd : d.total_tokens),
    }));
    const cachePts = series.map((d, i) => ({
      x: toX(i),
      y: toY(d.cache_read_tokens),
    }));
    const outputPts = series.map((d, i) => ({
      x: toX(i),
      y: toY(d.output_tokens),
    }));

    const primaryPath = buildSmoothPath(primaryPts);
    const baselineY = padT + innerH;
    const areaPath =
      primaryPts.length > 0
        ? `${primaryPath} L ${primaryPts[primaryPts.length - 1].x.toFixed(2)} ${baselineY.toFixed(2)} L ${primaryPts[0].x.toFixed(2)} ${baselineY.toFixed(2)} Z`
        : "";
    const cachePath = trendMode === "tokens" ? buildSmoothPath(cachePts) : "";
    const outputPath = trendMode === "tokens" ? buildSmoothPath(outputPts) : "";

    const yTicks = [0, 0.5, 1].map((frac) => {
      const val = maxY * frac;
      const y = padT + innerH * (1 - frac);
      const label =
        trendMode === "cost"
          ? formatCurrencyAmount(val, currency, usdToCny)
          : formatTokensCompact(val);
      return { y, label };
    });

    const tickIndices =
      series.length <= 7
        ? [0, Math.floor((series.length - 1) / 2), series.length - 1]
        : [0, Math.floor((series.length - 1) / 3), Math.floor(((series.length - 1) * 2) / 3), series.length - 1];
    const seenX = new Set<number>();
    const xTicks: Array<{ x: number; label: string }> = [];
    for (const idx of tickIndices) {
      if (idx >= 0 && idx < series.length && !seenX.has(idx)) {
        seenX.add(idx);
        xTicks.push({ x: toX(idx), label: formatShortMd(series[idx].date) });
      }
    }

    return {
      W,
      H,
      padL,
      padR,
      padT,
      padB,
      innerH,
      series,
      maxY,
      primaryPts,
      cachePts,
      outputPts,
      primaryPath,
      areaPath,
      cachePath,
      outputPath,
      yTicks,
      xTicks,
    };
  }, [data?.daily, range, trendMode, currency, usdToCny]);

  const today = data?.today;
  const dailyTokenBudget = today?.daily_token_budget || 0;
  const dailyCostBudgetUsd = today?.daily_cost_budget_usd || 0;
  const todayTokens = today?.total_tokens || 0;
  const todayCostUsd = today?.cost_usd || 0;
  const dailyQuotaPct = useMemo(() => {
    const tokenPct = dailyTokenBudget > 0 ? (todayTokens / dailyTokenBudget) * 100 : 0;
    const costPct = dailyCostBudgetUsd > 0 ? (todayCostUsd / dailyCostBudgetUsd) * 100 : 0;
    return Math.max(tokenPct, costPct);
  }, [dailyTokenBudget, dailyCostBudgetUsd, todayTokens, todayCostUsd]);

  const quotaToneClass =
    dailyQuotaPct >= 95 ? "is-danger" : dailyQuotaPct >= 75 ? "is-warn" : "";

  const liveQuotaPills = useMemo(() => {
    const items: Array<{ key: string; label: string; value: string; tone: string }> = [];
    for (const g of quotas) {
      for (const b of g.buckets || []) {
        const pct = typeof b.left_percent === "number" ? b.left_percent : null;
        const valText =
          b.value_text || (pct !== null ? `${Math.round(pct)}%` : "");
        if (!valText) continue;
        const tone =
          pct !== null && pct <= 15
            ? "is-danger"
            : pct !== null && pct <= 35
              ? "is-warn"
              : "";
        items.push({
          key: `${g.provider_id}-${g.group_id || g.label}-${b.id}`,
          label: `${g.label} · ${b.label}`,
          value: b.reset_in ? `${valText} (${b.reset_in})` : valText,
          tone,
        });
        if (items.length >= 4) return items;
      }
    }
    return items;
  }, [quotas]);

  const primaryHomeQuota = useMemo(
    () => resolveDisplayedQuotaBucket(quotas, providerId, modelName, pinnedQuotaKey),
    [quotas, providerId, modelName, pinnedQuotaKey]
  );

  const modelColorMap = useMemo(
    () => resolveModelSeriesColorMap(activeModels),
    [activeModels]
  );

  const homeHeat24w = useMemo(() => {
    const daily = data?.daily || [];
    if (daily.length === 0) {
      return { cells: [] as Array<UsageDailyPoint | null>, maxTok: 0 };
    }
    // Align Column 0 Row 0 strictly to Monday so the top-left corner has zero jagged gap
    const weeksTarget = twoCol ? 19 : 22;
    const lastWd = daily[daily.length - 1].weekday ?? 0; // 0 = Mon .. 6 = Sun
    const needed = (weeksTarget - 1) * 7 + (lastWd + 1);
    const slice = daily.length >= needed ? daily.slice(-needed) : daily;
    const cells: Array<UsageDailyPoint | null> = [];
    const firstWd = slice[0].weekday ?? 0;
    for (let i = 0; i < firstWd; i++) cells.push(null);
    for (const d of slice) cells.push(d);
    while (cells.length % 7 !== 0) cells.push(null);
    const maxTok = slice.reduce(
      (acc, d) => Math.max(acc, getDailyScopeTokens(d, metricScope)),
      0
    );
    return { cells, maxTok };
  }, [data?.daily, metricScope, twoCol]);

  const homeModelChart = useMemo(() => {
    const daily = data?.daily || [];
    const chartDays = range === 7 ? 7 : 30;
    const slice = daily.slice(-chartDays);
    const topModels = activeModels.slice(0, 6);
    const W = 540;
    const H = 122;
    const padL = 6;
    const padR = 46;
    const padT = 10;
    const padB = 20;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;

    if (slice.length === 0) {
      return {
        W,
        H,
        padL,
        padR,
        padT,
        padB,
        innerW,
        innerH,
        cols: [] as Array<{
          date: string;
          total: number;
          byModel: Record<string, number>;
        }>,
        maxVal: 1,
        linePath: "",
        areaPath: "",
        strokeColor: "var(--accent)",
      };
    }

    const totalScopeAll = topModels.reduce((acc, m) => acc + getModelScopeTokens(m, metricScope), 0);

    const cols = slice.map((d) => {
      const byModel: Record<string, number> = {};
      const bm = d.by_model;
      const hasExact = bm && Object.keys(bm).length > 0;
      const dayTotal = getDailyScopeTokens(d, metricScope);
      if (hasExact) {
        for (const m of topModels) {
          const key = `${m.provider_id}::${m.model_id}`;
          const sl = bm[key];
          byModel[key] = sl
            ? metricScope === "billable"
              ? sl.billable_tokens || 0
              : sl.total_tokens || 0
            : 0;
        }
      } else if (dayTotal > 0 && totalScopeAll > 0) {
        for (const m of topModels) {
          const key = `${m.provider_id}::${m.model_id}`;
          byModel[key] = Math.round(dayTotal * (getModelScopeTokens(m, metricScope) / totalScopeAll));
        }
      }
      const focusedTotal = focusedModelKey ? byModel[focusedModelKey] || 0 : dayTotal;
      return {
        date: d.date,
        total: dayTotal,
        focusedTotal,
        byModel,
      };
    });

    const rawMax = cols.reduce(
      (acc, c) => Math.max(acc, focusedModelKey ? c.focusedTotal : c.total),
      0
    );
    const maxVal = rawMax > 0 ? rawMax * 1.12 : 1;
    const stepW = innerW / cols.length;
    const pts = cols.map((c, i) => ({
      x: padL + (i + 0.5) * stepW,
      y: padT + innerH - Math.min(1, (focusedModelKey ? c.focusedTotal : c.total) / maxVal) * innerH,
    }));
    const linePath = buildSmoothPath(pts);
    const baselineY = padT + innerH;
    const areaPath =
      pts.length > 0
        ? `${linePath} L ${pts[pts.length - 1].x.toFixed(2)} ${baselineY.toFixed(2)} L ${pts[0].x.toFixed(2)} ${baselineY.toFixed(2)} Z`
        : "";
    const strokeColor =
      (focusedModelKey && modelColorMap.get(focusedModelKey)) || "var(--accent)";

    return {
      W,
      H,
      padL,
      padR,
      padT,
      padB,
      innerW,
      innerH,
      cols,
      maxVal,
      linePath,
      areaPath,
      strokeColor,
    };
  }, [data?.daily, range, activeModels, metricScope, focusedModelKey, modelColorMap]);

  const activeHoverDay = hoveredDay || (data?.daily?.[data.daily.length - 1] ?? null);
  const activeTrendPoint =
    hoveredTrendIdx !== null && trendChart.series[hoveredTrendIdx]
      ? trendChart.series[hoveredTrendIdx]
      : trendChart.series[trendChart.series.length - 1] ?? null;

  // =========================================================================
  // Home Variant (Unified Micro-Trigger inside Composer Rail -> Native Top-Layer 3-Tab Popover)
  // =========================================================================
  if (variant === "home") {
    const summary30d = data?.summary_30d;
    const cost30d = summary30d?.cost_usd || 0;
    const shortQuotaLabel = primaryHomeQuota
      ? formatCompactQuotaLabel(primaryHomeQuota.group.label, primaryHomeQuota.bucket.label)
      : "";
    const quotaDotTone =
      primaryHomeQuota?.tone === "danger"
        ? "is-danger"
        : primaryHomeQuota?.tone === "warn"
          ? "is-warn"
          : "";
    const primaryQuotaPct =
      typeof primaryHomeQuota?.bucket.left_percent === "number" &&
      Number.isFinite(primaryHomeQuota.bucket.left_percent)
        ? Math.max(0, Math.min(100, Math.round(primaryHomeQuota.bucket.left_percent)))
        : null;
    const ringTone: "good" | "warn" | "danger" =
      primaryHomeQuota?.tone === "danger"
        ? "danger"
        : primaryHomeQuota?.tone === "warn"
          ? "warn"
          : "good";
    const triggerTooltipParts = [
      `${pick("今日", "Today")} ${formatTokensCompact(todayTokens)}`,
      `${pick("近 30 天", "30D")} ${formatCurrencyAmount(cost30d, currency, usdToCny)}`,
    ];
    if (primaryHomeQuota) {
      triggerTooltipParts.push(
        `${shortQuotaLabel || primaryHomeQuota.group.label} ${primaryHomeQuota.valueText}${
          primaryHomeQuota.bucket.reset_in ? ` (${primaryHomeQuota.bucket.reset_in})` : ""
        }`
      );
    }
    const triggerTooltip = `${triggerTooltipParts.join(" · ")} — ${pick(
      "点击展开用量与配额悬浮窗",
      "Click to open usage & quota popover"
    )}`;

    const handleSelectCardTab = (tab: HomeCardTab) => {
      setActiveCardTab(tab);
      if (tab !== "models") setFocusedModelKey("");
    };

    const handleOpenSettingsAndClose = () => {
      setPopoverOpen(false);
      openFullUsageSettings();
    };

    const handleHideAndClose = () => {
      setPopoverOpen(false);
      onHideFromHome?.();
    };

    const validQuotaGroups = quotas.filter((g) => !g.error && (g.buckets || []).length > 0);
    const activeGroupKey = primaryHomeQuota
      ? `${primaryHomeQuota.group.provider_id}::${primaryHomeQuota.group.group_id}`
      : "";

    const renderQuotaPoolCards = (compactSide: boolean) => {
      if (validQuotaGroups.length === 0) {
        return (
          <div className="ade-u3-empty">
            {loading
              ? pick("正在获取实时订阅额度…", "Fetching live subscription quotas…")
              : pick("暂无活跃订阅配额池，可在「设置 → 用量看板」查看或配置", "No active subscription quota pools yet.")}
          </div>
        );
      }
      return (
        <div className={`ade-u3-quota-grid ${compactSide ? "is-side is-flat" : ""}`}>
          {validQuotaGroups.map((g) => {
            const gKey = `${g.provider_id}::${g.group_id}`;
            const isMatched = Boolean(activeGroupKey && gKey === activeGroupKey);
            const buckets = (g.buckets || []).filter(
              (b) => typeof b.left_percent === "number" || Boolean(b.value_text)
            );
            let worstStatus: "ok" | "tight" | "low" = "ok";
            for (const b of buckets) {
              const pct = typeof b.left_percent === "number" ? b.left_percent : null;
              const pace = computeQuotaPaceInfo(b);
              if (pct !== null && pct <= 15) {
                worstStatus = "low";
                break;
              }
              if ((pct !== null && pct <= 35) || pace?.trend === "fast") {
                worstStatus = "tight";
              }
            }
            const statusText =
              worstStatus === "low"
                ? pick("偏低", "Low")
                : worstStatus === "tight"
                  ? pick("偏紧", "Fast")
                  : pick("充裕", "Healthy");
            const displayGroupName = compactSide
              ? formatCompactQuotaLabel(g.label, "")
              : g.label;

            return (
              <div
                key={gKey}
                className={`ade-u3-quota-card ${isMatched ? "is-matched" : ""}`}
                data-testid={`usage-u3-quota-card-${g.group_id || g.provider_id}`}
              >
                <div className="ade-u3-quota-card-head">
                  <div className="ade-u3-quota-card-title">
                    <span
                      className={`ade-usage-live-quota-dot ${worstStatus === "low" ? "is-danger" : worstStatus === "tight" ? "is-warn" : ""}`}
                      aria-hidden="true"
                    />
                    <span className="ade-u3-quota-name" title={g.label}>
                      {displayGroupName || g.label}
                    </span>
                    {isMatched && (
                      <span className="ade-u3-match-inline">
                        · {pick("当前", "Active")}
                      </span>
                    )}
                  </div>
                  <span className={`ade-u3-pace-text is-${worstStatus}`}>
                    {statusText}
                  </span>
                </div>

                <div className="ade-u3-quota-tracks">
                  {buckets.map((b) => {
                    const hasPct =
                      typeof b.left_percent === "number" && Number.isFinite(b.left_percent);
                    const pct = hasPct
                      ? Math.max(0, Math.min(100, Math.round(b.left_percent!)))
                      : null;
                    const pace = hasPct ? computeQuotaPaceInfo(b) : null;
                    const warnClass =
                      pct !== null && pct <= 15
                        ? "is-danger"
                        : (pct !== null && pct <= 35) || pace?.trend === "fast"
                          ? "is-warn"
                          : "";
                    const paceTip = pace
                      ? `${pick("应余", "Exp")} ${pace.expectedPct}% · ${
                          pace.trend === "fast"
                            ? pick("偏快", "Fast")
                            : pace.trend === "slow"
                              ? pick("偏慢", "Slow")
                              : pick("正常", "On pace")
                        }${
                          pace.deltaPct !== 0
                            ? ` (${pace.deltaPct > 0 ? "+" : ""}${pace.deltaPct}%)`
                            : ""
                        }`
                      : "";

                    return (
                      <div key={b.id} className="ade-u3-track" title={paceTip || b.sub_text || ""}>
                        <div className="ade-u3-track-row">
                          <span className="ade-u3-track-lbl">{b.label}</span>
                          <span className="ade-u3-track-val">
                            <strong>{pct !== null ? `${pct}%` : b.value_text || "—"}</strong>
                            {b.reset_in && (
                              <span className="ade-u3-track-eta">· {b.reset_in}</span>
                            )}
                          </span>
                        </div>
                        {pct !== null ? (
                          <>
                            <div className="ade-u3-track-bar">
                              <span
                                className={`ade-u3-track-fill ${warnClass}`}
                                style={{ width: `${pct}%` }}
                              />
                              {pace && (
                                <span
                                  className={`ade-u3-pace-tick is-${pace.trend}`}
                                  style={{ left: `${pace.expectedPct}%` }}
                                  aria-hidden="true"
                                />
                              )}
                            </div>
                            {!compactSide && paceTip && (
                              <div className="ade-u3-track-note">{paceTip}</div>
                            )}
                          </>
                        ) : (
                          b.sub_text && <div className="ade-u3-track-note">{b.sub_text}</div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      );
    };

    const renderThreeTabCompactCard = () => {
      const sum = activeSummary;
      const isBillable = metricScope === "billable";
      const todayDispTok = getDailyScopeTokens(today, metricScope);
      const winDispTok = sum
        ? isBillable
          ? Math.max(
              0,
              (sum.uncached_input_tokens || 0) +
                (sum.cache_write_tokens || 0) +
                (sum.output_tokens || 0)
            )
          : sum.total_tokens || 0
        : 0;
      const topModel = activeModels[0] || null;
      const topModelPretty = topModel ? prettifyModelDisplayName(topModel.display_model) : "";
      const topProvLabel = topModel
        ? resolveProviderDisplayName(topModel.provider_id, acpProviders, isEn)
        : "";
      const bookEq = formatBookEquivalent(winDispTok, isEn, isBillable);
      const showMetricAndRange = activeCardTab === "overview" || activeCardTab === "models";
      const showTwoColToggle = activeCardTab === "overview";
      const focusedModelObj = focusedModelKey
        ? activeModels.find((m) => `${m.provider_id}::${m.model_id}` === focusedModelKey) || null
        : null;
      const topModelsList = activeModels.slice(0, 6);
      const totalModelsScopeTok = activeModels.reduce(
        (acc, m) => acc + getModelScopeTokens(m, metricScope),
        0
      );

      const computeCompactHeatLvl = (pt: UsageDailyPoint | null): number => {
        if (!pt || homeHeat24w.maxTok <= 0) return 0;
        const v = getDailyScopeTokens(pt, metricScope);
        if (v <= 0) return 0;
        const ratio = Math.sqrt(v / homeHeat24w.maxTok);
        if (ratio < 0.25) return 1;
        if (ratio < 0.52) return 2;
        if (ratio < 0.78) return 3;
        return 4;
      };

      const overviewMainBlock = (
        <div className="ade-u3-overview-main">
          {/* Single-Row 3-Column Recessed Hairline Well */}
          <div className="ade-u3-kpi-grid">
            <div className="ade-u3-kpi">
              <div className="ade-u3-kpi-top">
                <span>{pick("今日消耗", "Today")}</span>
                {dailyQuotaPct > 0 && (
                  <span className="mono">{Math.min(999, Math.round(dailyQuotaPct))}%</span>
                )}
              </div>
              <div className="ade-u3-kpi-val">{formatTokensCompact(todayDispTok)}</div>
              <div className="ade-u3-kpi-sub">
                {formatCurrencyAmount(todayCostUsd, currency, usdToCny)}
                {today?.turns ? ` · ${today.turns}${pick("轮", "t")}` : ""}
              </div>
              {todayTokens > 0 && dailyQuotaPct > 0 && (
                <div className="ade-u3-kpi-micro-bar" aria-hidden="true">
                  <div
                    className={`ade-usage-quota-fill ${quotaToneClass}`}
                    style={{ width: `${Math.min(100, Math.max(4, dailyQuotaPct))}%` }}
                  />
                </div>
              )}
            </div>

            <div className="ade-u3-kpi">
              <div className="ade-u3-kpi-top">
                <span>{pick(`近 ${range} 天折算`, `${range}D Cost`)}</span>
              </div>
              <div className="ade-u3-kpi-val">
                {formatCurrencyAmount(sum?.cost_usd || 0, currency, usdToCny)}
              </div>
              <div
                className={`ade-u3-kpi-sub ${(sum?.cache_savings_usd || 0) >= 0.01 ? "is-emerald" : ""}`}
              >
                {(sum?.cache_savings_usd || 0) >= 0.01
                  ? `${pick("省", "Saved")} ${formatCurrencyAmount(sum!.cache_savings_usd, currency, usdToCny)}`
                  : `${sum?.sessions || 0} ${pick("会话", "chats")}`}
              </div>
            </div>

            <div className="ade-u3-kpi">
              <div className="ade-u3-kpi-top">
                <span>
                  {isBillable ? pick("计费 Token", "Billable") : pick("总 Token", "Total")}
                </span>
              </div>
              <div className="ade-u3-kpi-val">{formatTokensCompact(winDispTok)}</div>
              <div className="ade-u3-kpi-sub">
                {pick("命中", "Hit")} {(sum?.cache_hit_pct || 0).toFixed(0)}%
              </div>
            </div>
          </div>

          {/* Calm 1-Line Insight Ribbon */}
          <div className="ade-u3-meta-ribbon">
            <span className="ade-u3-meta-left">
              {topModel ? (
                <>
                  <span className="ade-u3-meta-k">{pick("主力", "Top")}</span>
                  <strong
                    className="ade-u3-meta-v"
                    title={`${topProvLabel} · ${topModel.display_model}`}
                  >
                    {topModelPretty}
                  </strong>
                  <span className="ade-u3-meta-sep" aria-hidden="true">·</span>
                </>
              ) : null}
              <span className="ade-u3-meta-k">{pick("活跃", "Active")}</span>
              <strong className="ade-u3-meta-v">
                {sum?.active_days || 0}/{range}
                {pick("天", "d")}
              </strong>
              {(sum?.current_streak_days || 0) > 1 && (
                <span className="ade-u3-meta-streak">
                  ({sum!.current_streak_days}
                  {pick("连", "d")})
                </span>
              )}
            </span>
            {bookEq && <span className="ade-u3-book-eq">{bookEq}</span>}
          </div>

          {/* Borderless Monday-Aligned Micro-Heatmap */}
          {homeHeat24w.cells.length > 0 && (
            <div className="ade-u3-heat-section">
              <div
                className="ade-u3-heat-grid"
                data-testid="usage-u3-heatmap"
                onMouseLeave={() => setHoveredDay(null)}
              >
                {homeHeat24w.cells.map((day, idx) => {
                  if (!day) {
                    return <span key={`pad-${idx}`} className="ade-u3-heat-cell is-pad" />;
                  }
                  const lvl = computeCompactHeatLvl(day);
                  const isAct = hoveredDay?.date === day.date;
                  const tok = getDailyScopeTokens(day, metricScope);
                  return (
                    <button
                      key={day.date}
                      type="button"
                      className={`ade-u3-heat-cell lvl-${lvl} ${isAct ? "is-active" : ""}`}
                      aria-label={`${day.date}: ${formatTokensCompact(tok)}`}
                      onMouseEnter={() => setHoveredDay(day)}
                      onFocus={() => setHoveredDay(day)}
                      onBlur={() => setHoveredDay(null)}
                    />
                  );
                })}
              </div>
              <div className="ade-u3-heat-foot">
                <span className="ade-u3-heat-readout">
                  {hoveredDay ? (
                    <>
                      <strong>{hoveredDay.date}</strong>
                      {" · "}
                      {formatTokensCompact(getDailyScopeTokens(hoveredDay, metricScope))}
                      {" · "}
                      {formatCurrencyAmount(hoveredDay.cost_usd, currency, usdToCny)}
                      {hoveredDay.turns > 0
                        ? ` · ${hoveredDay.turns}${pick("轮", "t")}`
                        : ""}
                    </>
                  ) : sum?.peak_day_date ? (
                    <>
                      {pick("峰值", "Peak")}{" "}
                      <strong>{formatShortMd(sum.peak_day_date)}</strong> (
                      {formatTokensCompact(sum.peak_day_tokens)})
                    </>
                  ) : (
                    pick("悬停热力格查看单日明细", "Hover a day cell for breakdown")
                  )}
                </span>
                <span className="ade-u3-heat-legend" aria-hidden="true">
                  <i className="lvl-0" />
                  <i className="lvl-1" />
                  <i className="lvl-2" />
                  <i className="lvl-3" />
                  <i className="lvl-4" />
                </span>
              </div>
            </div>
          )}

          {/* 1-Column Live Quota Quick-Glance Footer */}
          {!twoCol && primaryHomeQuota && (
            <div className="ade-u3-quota-mini-foot">
              <div className="ade-u3-quota-mini-left">
                <span
                  className={`ade-usage-live-quota-dot ${quotaDotTone}`}
                  aria-hidden="true"
                />
                <span className="ade-u3-quota-mini-lbl" title={primaryHomeQuota.group.label}>
                  {shortQuotaLabel || primaryHomeQuota.group.label}
                </span>
                {primaryQuotaPct !== null && (
                  <span className="ade-u3-quota-mini-track" aria-hidden="true">
                    <span
                      className={`ade-u3-track-fill ${
                        primaryHomeQuota.tone === "danger"
                          ? "is-danger"
                          : primaryHomeQuota.tone === "warn"
                            ? "is-warn"
                            : ""
                      }`}
                      style={{ width: `${primaryQuotaPct}%` }}
                    />
                  </span>
                )}
                <strong className="ade-u3-quota-mini-val">{primaryHomeQuota.valueText}</strong>
                {validQuotaGroups.length > 1 && (
                  <span className="ade-u3-quota-mini-more">
                    +{validQuotaGroups.length - 1}
                  </span>
                )}
              </div>
              <button
                type="button"
                className="ade-u3-link-btn"
                onClick={() => handleSelectCardTab("quotas")}
              >
                {pick("配额 →", "Quotas →")}
              </button>
            </div>
          )}
        </div>
      );

      return (
        <div
          className={`ade-u3-card is-popover ${twoCol && activeCardTab === "overview" ? "is-twocol" : ""}`}
          data-testid="usage-home-popover-card"
        >
          {/* Card Header */}
          <div className="ade-u3-head">
            <div className="ade-usage-seg" role="tablist" aria-label={pick("统计视图", "Usage Views")}>
              {(
                [
                  ["overview", pick("概览", "Overview")],
                  ["models", pick("模型", "Models")],
                  ["quotas", pick("配额", "Quotas")],
                ] as Array<[HomeCardTab, string]>
              ).map(([tabId, label]) => (
                <button
                  key={tabId}
                  type="button"
                  role="tab"
                  aria-selected={activeCardTab === tabId}
                  data-testid={`usage-u3-tab-${tabId}`}
                  className={`ade-usage-seg-btn ${activeCardTab === tabId ? "active" : ""}`}
                  onClick={() => handleSelectCardTab(tabId)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="ade-u3-head-right">
              {showMetricAndRange && (
                <>
                  <div
                    className="ade-usage-seg"
                    role="group"
                    aria-label={pick("Token 统计口径", "Token Metric Scope")}
                  >
                    <button
                      type="button"
                      data-testid="usage-u3-metric-all"
                      className={`ade-usage-seg-btn ${metricScope === "all" ? "active" : ""}`}
                      title={pick("包含缓存读取的全部 Token", "All tokens including cache reads")}
                      onClick={() => handleSetMetricScope("all")}
                    >
                      {pick("总计", "All")}
                    </button>
                    <button
                      type="button"
                      data-testid="usage-u3-metric-billable"
                      className={`ade-usage-seg-btn ${metricScope === "billable" ? "active" : ""}`}
                      title={pick("剔除低价缓存读取后的实际计费 Token", "Billable tokens excluding cache reads")}
                      onClick={() => handleSetMetricScope("billable")}
                    >
                      {pick("计费", "Bill")}
                    </button>
                  </div>

                  <div className="ade-usage-seg" role="group" aria-label={pick("统计区间", "Range")}>
                    {([7, 30, 90] as RangeOption[]).map((r) => (
                      <button
                        key={r}
                        type="button"
                        data-testid={`usage-u3-range-${r}d`}
                        className={`ade-usage-seg-btn ${range === r ? "active" : ""}`}
                        onClick={() => {
                          setRange(r);
                          setFocusedModelKey("");
                        }}
                      >
                        {r}
                        {pick("天", "D")}
                      </button>
                    ))}
                  </div>
                </>
              )}

              {showTwoColToggle && (
                <button
                  type="button"
                  data-testid="usage-u3-twocol-btn"
                  className={`ade-usage-ghost-btn icon-only ade-u3-twocol-btn ${twoCol ? "is-active" : ""}`}
                  title={
                    twoCol
                      ? pick("收起为单栏视图", "Collapse to single column")
                      : pick("横向展开双栏（并列实时配额池）", "Expand to two columns with live quotas")
                  }
                  aria-label={
                    twoCol
                      ? pick("收起为单栏视图", "Collapse to single column")
                      : pick("横向展开双栏", "Expand two columns")
                  }
                  onClick={() => setTwoCol((v) => !v)}
                >
                  {twoCol ? <Minimize2 size={12.5} /> : <Columns2 size={12.5} />}
                </button>
              )}

              <button
                type="button"
                className="ade-usage-ghost-btn icon-only"
                data-testid="usage-open-full-settings-btn"
                title={pick("打开完整看板与单价配置", "Open full analytics & pricing in Settings")}
                aria-label={pick("打开完整看板", "Open full analytics")}
                onClick={handleOpenSettingsAndClose}
              >
                <ArrowUpRight size={13} />
              </button>

              {onHideFromHome && (
                <button
                  type="button"
                  className="ade-usage-ghost-btn icon-only"
                  data-testid="usage-home-hide-btn"
                  title={pick(
                    "在主页隐藏（可在「设置 → 用量看板」重新开启）",
                    "Hide on Home (re-enable in Settings → Usage & Cost)"
                  )}
                  aria-label={pick("在主页隐藏", "Hide on Home")}
                  onClick={handleHideAndClose}
                >
                  <EyeOff size={12.5} />
                </button>
              )}
            </div>
          </div>

          {/* Card Body */}
          <div className="ade-u3-body">
            {activeCardTab === "overview" &&
              (twoCol ? (
                <div className="ade-u3-split">
                  {overviewMainBlock}
                  <div className="ade-u3-side-quotas">
                    <div className="ade-u3-side-head">
                      <span className="ade-u3-side-title">
                        {pick("实时配额池", "Live Quotas")}
                      </span>
                      <button
                        type="button"
                        className="ade-usage-ghost-btn"
                        disabled={syncCooldownSec > 0 || loading}
                        onClick={handleManualSyncQuotas}
                      >
                        <RefreshCw size={11.5} className={loading ? "spin" : undefined} />
                        <span>
                          {syncCooldownSec > 0
                            ? `${syncCooldownSec}s`
                            : pick("同步", "Sync")}
                        </span>
                      </button>
                    </div>
                    <div className="ade-u3-side-body">{renderQuotaPoolCards(true)}</div>
                    <div className="ade-u3-side-foot">
                      <span>
                        {validQuotaGroups.length} {pick("个活跃池", "active pools")}
                      </span>
                      <button
                        type="button"
                        className="ade-u3-link-btn"
                        onClick={() => handleSelectCardTab("quotas")}
                      >
                        {pick("配额详情 →", "Inspect →")}
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                overviewMainBlock
              ))}

            {activeCardTab === "models" && (
              <div className="ade-u3-models" data-testid="usage-u3-models-panel">
                {focusedModelObj && (
                  <div className="ade-u3-focus-bar">
                    <span className="ade-u3-focus-info">
                      <span
                        className="ade-u3-swatch"
                        style={{
                          background: modelColorMap.get(focusedModelKey) || "var(--accent)",
                        }}
                      />
                      <span>
                        {pick("已聚焦", "Focused")}:{" "}
                        <strong>{prettifyModelDisplayName(focusedModelObj.display_model)}</strong> ·{" "}
                        {formatTokensCompact(getModelScopeTokens(focusedModelObj, metricScope))} (
                        {focusedModelObj.share_pct.toFixed(1)}%)
                      </span>
                    </span>
                    <button
                      type="button"
                      className="ade-u3-link-btn"
                      onClick={() => setFocusedModelKey("")}
                    >
                      {pick("恢复全览 (Esc)", "Reset (Esc)")}
                    </button>
                  </div>
                )}

                {homeModelChart.cols.length > 0 && topModelsList.length > 0 ? (
                  <div className="ade-u3-chart-box">
                    <svg
                      className="ade-u3-chart-svg"
                      viewBox={`0 0 ${homeModelChart.W} ${homeModelChart.H}`}
                      preserveAspectRatio="none"
                      role="img"
                      aria-label={pick("模型消耗堆叠柱与趋势图", "Model usage stacked bar and trend chart")}
                    >
                      <defs>
                        <linearGradient id={`${gradId}-u3`} x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor={homeModelChart.strokeColor} stopOpacity="0.2" />
                          <stop offset="100%" stopColor={homeModelChart.strokeColor} stopOpacity="0.01" />
                        </linearGradient>
                      </defs>

                      {[0, 0.5, 1].map((frac, idx) => {
                        const y = homeModelChart.padT + homeModelChart.innerH * (1 - frac);
                        const lbl = formatTokensCompact(homeModelChart.maxVal * frac);
                        return (
                          <g key={idx}>
                            <line
                              x1={homeModelChart.padL}
                              x2={homeModelChart.W - homeModelChart.padR}
                              y1={y}
                              y2={y}
                              className="ade-trend-gridline"
                            />
                            <text
                              x={homeModelChart.W - homeModelChart.padR + 5}
                              y={y + 3}
                              className="ade-trend-axis-label"
                            >
                              {lbl}
                            </text>
                          </g>
                        );
                      })}

                      {homeModelChart.areaPath && (
                        <path d={homeModelChart.areaPath} fill={`url(#${gradId}-u3)`} />
                      )}

                      {homeModelChart.cols.map((col, cIdx) => {
                        const stepW = homeModelChart.innerW / homeModelChart.cols.length;
                        const barW = Math.max(3, Math.min(18, stepW - 3));
                        const x = homeModelChart.padL + (cIdx + 0.5) * stepW - barW / 2;
                        let curY = homeModelChart.padT + homeModelChart.innerH;
                        const stack = [...topModelsList].reverse();
                        return (
                          <g key={col.date}>
                            {stack.map((m) => {
                              const mKey = `${m.provider_id}::${m.model_id}`;
                              const v = col.byModel[mKey] || 0;
                              if (v <= 0) return null;
                              const h = Math.max(
                                1.5,
                                (v / homeModelChart.maxVal) * homeModelChart.innerH
                              );
                              curY -= h;
                              const dim = Boolean(focusedModelKey && focusedModelKey !== mKey);
                              return (
                                <rect
                                  key={mKey}
                                  x={x}
                                  y={Math.max(homeModelChart.padT, curY)}
                                  width={barW}
                                  height={h}
                                  rx="1.5"
                                  fill={modelColorMap.get(mKey) || "var(--accent)"}
                                  opacity={dim ? 0.16 : 0.78}
                                  style={{ cursor: "pointer" }}
                                  onClick={() =>
                                    setFocusedModelKey((prev) => (prev === mKey ? "" : mKey))
                                  }
                                >
                                  <title>
                                    {`${col.date} · ${prettifyModelDisplayName(m.display_model)}: ${formatTokensCompact(v)}`}
                                  </title>
                                </rect>
                              );
                            })}
                          </g>
                        );
                      })}

                      {homeModelChart.linePath && (
                        <path
                          d={homeModelChart.linePath}
                          fill="none"
                          stroke={homeModelChart.strokeColor}
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      )}

                      {[
                        0,
                        Math.floor((homeModelChart.cols.length - 1) / 2),
                        homeModelChart.cols.length - 1,
                      ]
                        .filter((v, i, arr) => arr.indexOf(v) === i && homeModelChart.cols[v])
                        .map((idx, pos, arr) => {
                          const stepW = homeModelChart.innerW / homeModelChart.cols.length;
                          const x = homeModelChart.padL + (idx + 0.5) * stepW;
                          return (
                            <text
                              key={idx}
                              x={x}
                              y={homeModelChart.H - 4}
                              textAnchor={
                                pos === 0 ? "start" : pos === arr.length - 1 ? "end" : "middle"
                              }
                              className="ade-trend-axis-label"
                            >
                              {formatShortMd(homeModelChart.cols[idx].date)}
                            </text>
                          );
                        })}
                    </svg>
                  </div>
                ) : null}

                {topModelsList.length === 0 ? (
                  <div className="ade-u3-empty">
                    {pick(
                      "近区间暂无模型消耗记录，发送消息后将自动统计。",
                      "No model usage recorded in this window yet."
                    )}
                  </div>
                ) : (
                  <div className="ade-u3-model-list">
                    {topModelsList.map((m) => {
                      const mKey = `${m.provider_id}::${m.model_id}`;
                      const isAct = focusedModelKey === mKey;
                      const isDim = Boolean(focusedModelKey && !isAct);
                      const provLabel = resolveProviderDisplayName(
                        m.provider_id,
                        acpProviders,
                        isEn
                      );
                      const tok = getModelScopeTokens(m, metricScope);
                      const shareDisplay =
                        totalModelsScopeTok > 0
                          ? ((tok / totalModelsScopeTok) * 100).toFixed(1)
                          : m.share_pct.toFixed(1);
                      return (
                        <button
                          key={mKey}
                          type="button"
                          className={`ade-u3-model-row ${isAct ? "is-active" : ""} ${isDim ? "is-dim" : ""}`}
                          title={pick(
                            "点击聚焦该模型趋势曲线（再点恢复）",
                            "Click to focus this model trend"
                          )}
                          onClick={() =>
                            setFocusedModelKey((prev) => (prev === mKey ? "" : mKey))
                          }
                        >
                          <span className="ade-u3-model-left">
                            <span
                              className="ade-u3-swatch"
                              style={{ background: modelColorMap.get(mKey) || "var(--accent)" }}
                            />
                            <HarnessAvatar providerId={m.provider_id} size={16} />
                            <span className="ade-u3-model-name" title={m.display_model}>
                              {prettifyModelDisplayName(m.display_model)}
                            </span>
                            <span className="ade-u3-model-prov">{provLabel}</span>
                          </span>
                          <span className="ade-u3-model-right">
                            <span className="ade-u3-model-meta">
                              {formatTokensCompact(tok)} · {pick("命中", "Hit")}{" "}
                              {m.cache_hit_pct.toFixed(0)}%
                            </span>
                            <strong className="ade-u3-model-cost">
                              {formatCurrencyAmount(m.cost_usd, currency, usdToCny)}
                            </strong>
                            <span className="ade-u3-model-share">{shareDisplay}%</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {activeCardTab === "quotas" && (
              <div className="ade-u3-quotas-tab" data-testid="usage-u3-quotas-panel">
                <div className="ade-u3-quotas-toolbar">
                  <span>
                    {pick(
                      "进度条竖线表示按重置周期推算的「理论匀速应余量」",
                      "Vertical bar ticks indicate linear time-based expected remaining quota"
                    )}
                  </span>
                  <button
                    type="button"
                    className="ade-usage-ghost-btn"
                    disabled={syncCooldownSec > 0 || loading}
                    onClick={handleManualSyncQuotas}
                  >
                    <RefreshCw size={12} className={loading ? "spin" : undefined} />
                    <span>
                      {syncCooldownSec > 0
                        ? pick(`冷却中 (${syncCooldownSec}s)`, `Cooldown (${syncCooldownSec}s)`)
                        : pick("刷新实时额度", "Refresh Quotas")}
                    </span>
                  </button>
                </div>
                {renderQuotaPoolCards(false)}
              </div>
            )}
          </div>
        </div>
      );
    };

    const showCostBadge = primaryQuotaPct === null && cost30d >= 0.01;
    const isIconOnlyTrigger = primaryQuotaPct === null && !showCostBadge;

    return (
      <>
        <button
          ref={stripRef}
          type="button"
          className={`ade-usage-micro-trigger ${popoverOpen ? "is-open" : ""} ${isIconOnlyTrigger ? "is-icon-only" : ""} ${
            primaryQuotaPct !== null ? `tone-${ringTone}` : ""
          }`}
          data-testid="usage-analytics-board-home"
          aria-haspopup="dialog"
          aria-expanded={popoverOpen}
          aria-label={triggerTooltip}
          title={triggerTooltip}
          onClick={() => setPopoverOpen((v) => !v)}
        >
          {primaryQuotaPct !== null ? (
            <>
              <MiniRing percent={primaryQuotaPct} size={13} strokeWidth={2.1} tone={ringTone} />
              <span className="ade-usage-micro-val">{primaryQuotaPct}%</span>
            </>
          ) : showCostBadge ? (
            <>
              <BarChart3 size={12.5} aria-hidden="true" />
              <span className="ade-usage-micro-val">
                {formatCurrencyAmount(cost30d, currency, usdToCny)}
              </span>
            </>
          ) : (
            <BarChart3 size={13} aria-hidden="true" />
          )}
        </button>

        {popoverOpen &&
          typeof document !== "undefined" &&
          createPortal(
            <div
              ref={popoverRef}
              {...({ popover: "manual" } as Record<string, string>)}
              className={`ade-u3-popover is-${popoverCoords.placement}`}
              data-testid="usage-home-popover"
              role="dialog"
              aria-label={pick("Token 与配额紧凑统计卡", "Token & Quota Compact Analytics")}
              style={{
                left: popoverCoords.left,
                width: popoverCoords.width,
                top: popoverCoords.top ?? "auto",
                bottom: popoverCoords.bottom ?? "auto",
                maxHeight: popoverCoords.maxHeight,
              }}
            >
              {renderThreeTabCompactCard()}
            </div>,
            document.body
          )}
      </>
    );
  }

  return (
    <section
      className="ade-usage-board is-settings"
      data-testid="usage-analytics-board-settings"
      aria-label={pick("Token 与日额度消耗看板", "Token & Daily Quota Analytics")}
    >
      {/* Header */}
      <div className="ade-usage-head">
        <div className="ade-usage-head-left">
          <span className="ade-usage-head-ico" aria-hidden="true">
            <BarChart3 size={14} />
          </span>
          <div className="ade-usage-head-titles">
            <h3 className="ade-usage-title">
              {pick("Token 与日额度看板", "Token & Quota Analytics")}
            </h3>
          </div>
        </div>

        <div className="ade-usage-head-actions">
          <div className="ade-usage-seg" role="group" aria-label={pick("统计区间", "Time Window")}>
            {([7, 30, 90] as RangeOption[]).map((r) => (
              <button
                key={r}
                type="button"
                className={`ade-usage-seg-btn ${range === r ? "active" : ""}`}
                data-testid={`usage-range-${r}d`}
                onClick={() => {
                  setRange(r);
                  setHoveredTrendIdx(null);
                }}
              >
                {r}{pick("天", "D")}
              </button>
            ))}
          </div>

          <div className="ade-usage-seg" role="group" aria-label={pick("折算币种", "Currency")}>
            <button
              type="button"
              className={`ade-usage-seg-btn ${currency === "USD" ? "active" : ""}`}
              data-testid="usage-currency-usd"
              onClick={() => setCurrencyOverride("USD")}
            >
              $ USD
            </button>
            <button
              type="button"
              className={`ade-usage-seg-btn ${currency === "CNY" ? "active" : ""}`}
              data-testid="usage-currency-cny"
              onClick={() => setCurrencyOverride("CNY")}
            >
              ¥ CNY
            </button>
          </div>

          <button
            type="button"
            className="ade-usage-ghost-btn icon-only"
            title={pick("刷新统计", "Refresh Analytics")}
            aria-label={pick("刷新统计", "Refresh Analytics")}
            onClick={() => void fetchAll(true)}
          >
            <RefreshCw size={12.5} className={loading ? "spin" : undefined} />
          </button>
        </div>
      </div>

      {/* Hairline-divided 4-Metric Telemetry Strip */}
      <div className="ade-usage-kpi-strip">
            <div className="ade-usage-kpi-cell">
              <div className="ade-usage-kpi-label">
                <span>{pick("今日消耗 · 日额度", "Today · Daily Quota")}</span>
                <span className="mono">
                  {dailyQuotaPct > 0 ? `${Math.min(999, Math.round(dailyQuotaPct))}%` : `${today?.turns || 0} ${pick("轮", "turns")}`}
                </span>
              </div>
              <div className="ade-usage-kpi-value">
                {formatTokensCompact(todayTokens)}
              </div>
              <div className="ade-usage-kpi-sub">
                {pick("折算", "Est.")} {formatCurrencyAmount(todayCostUsd, currency, usdToCny)}
                {dailyTokenBudget > 0 ? ` / ${formatTokensCompact(dailyTokenBudget)}` : ""}
              </div>
              {(dailyTokenBudget > 0 || dailyCostBudgetUsd > 0) && (
                <div className="ade-usage-quota-track" aria-hidden="true">
                  <div
                    className={`ade-usage-quota-fill ${quotaToneClass}`}
                    style={{ width: `${Math.min(100, Math.max(todayTokens > 0 ? 3 : 0, dailyQuotaPct))}%` }}
                  />
                </div>
              )}
            </div>

            <div className="ade-usage-kpi-cell">
              <div className="ade-usage-kpi-label">
                <span>{pick(`近 ${range} 天 API 折算`, `${range}D API Equivalent`)}</span>
                <span className="mono">{formatTokensCompact(activeSummary?.total_tokens || 0)}</span>
              </div>
              <div className="ade-usage-kpi-value">
                {formatCurrencyAmount(activeSummary?.cost_usd || 0, currency, usdToCny)}
              </div>
              <div className="ade-usage-kpi-sub">
                {pick("输入", "In")} {formatTokensCompact((activeSummary?.uncached_input_tokens || 0) + (activeSummary?.cache_read_tokens || 0))} · {pick("输出", "Out")} {formatTokensCompact(activeSummary?.output_tokens || 0)}
              </div>
            </div>

            <div className="ade-usage-kpi-cell">
              <div className="ade-usage-kpi-label">
                <span>{pick("缓存命中节省", "Cache Savings")}</span>
                <span className="mono">{(activeSummary?.cache_hit_pct || 0).toFixed(1)}%</span>
              </div>
              <div className="ade-usage-kpi-value is-emerald">
                {pick("省", "Saved")} {formatCurrencyAmount(activeSummary?.cache_savings_usd || 0, currency, usdToCny)}
              </div>
              <div className="ade-usage-kpi-sub">
                {pick("缓存读取", "Cached")} {formatTokensCompact(activeSummary?.cache_read_tokens || 0)}
              </div>
            </div>

            <div className="ade-usage-kpi-cell">
              <div className="ade-usage-kpi-label">
                <span>{pick("连续活跃 · 单日峰值", "Streak · Peak Day")}</span>
                <span className="mono">
                  {activeSummary?.active_days || 0}/{range}{pick("天", "d")}
                </span>
              </div>
              <div className="ade-usage-kpi-value">
                {activeSummary?.current_streak_days || 0} {pick("天连续", "d streak")}
              </div>
              <div className="ade-usage-kpi-sub">
                {activeSummary?.peak_day_date
                  ? `${pick("峰值", "Peak")} ${formatShortMd(activeSummary.peak_day_date)} · ${formatTokensCompact(activeSummary.peak_day_tokens)}`
                  : pick("暂无活跃记录", "No activity yet")}
              </div>
            </div>
          </div>

          {/* Optional Live Subscription Quota Row */}
          {liveQuotaPills.length > 0 && (
            <div className="ade-usage-live-quotas">
              <span className="ade-usage-live-quota-label">{pick("实时订阅额度", "Live Quotas")}</span>
              {liveQuotaPills.map((q) => (
                <span key={q.key} className="ade-usage-live-quota-pill">
                  <span className={`ade-usage-live-quota-dot ${q.tone}`} aria-hidden="true" />
                  <span>{q.label}</span>
                  <span className="ade-usage-live-quota-val">{q.value}</span>
                </span>
              ))}
            </div>
          )}

          {/* Main Visual Body */}
          <div className="ade-usage-body">
            <div className="ade-usage-visual-grid">
              {/* Panel A: Grid Activity Heatmap */}
              <div className="ade-usage-panel" data-testid="usage-heatmap-panel">
                <div className="ade-usage-panel-head">
                  <h4 className="ade-usage-panel-title">
                    <Flame size={13} />
                    <span>{pick("活跃热力图", "Activity Heatmap")}</span>
                  </h4>
                  <div className="ade-usage-seg" role="group" aria-label={pick("热力指标", "Heatmap Metric")}>
                    <button
                      type="button"
                      className={`ade-usage-seg-btn ${heatmapMetric === "tokens" ? "active" : ""}`}
                      onClick={() => setHeatmapMetric("tokens")}
                    >
                      Tokens
                    </button>
                    <button
                      type="button"
                      className={`ade-usage-seg-btn ${heatmapMetric === "cost" ? "active" : ""}`}
                      onClick={() => setHeatmapMetric("cost")}
                    >
                      {pick("折算额", "Cost")}
                    </button>
                  </div>
                </div>

                <div className="ade-heatmap-wrap">
                  <div className="ade-heatmap-scroll">
                    <div className="ade-heatmap-inner">
                      <div
                        className="ade-heatmap-months"
                        style={{ gridTemplateColumns: `repeat(${heatmapGrid.weeks.length}, 11px)` }}
                      >
                        {heatmapGrid.monthLabels.map((lbl, idx) => (
                          <span key={idx} className="ade-heatmap-month-cell">
                            {lbl}
                          </span>
                        ))}
                      </div>
                      <div className="ade-heatmap-matrix">
                        <div className="ade-heatmap-weekdays" aria-hidden="true">
                          <span>{isEn ? "M" : "一"}</span>
                          <span />
                          <span>{isEn ? "W" : "三"}</span>
                          <span />
                          <span>{isEn ? "F" : "五"}</span>
                          <span />
                          <span />
                        </div>
                        <div className="ade-heatmap-weeks">
                          {heatmapGrid.weeks.map((week, wIdx) => (
                            <div key={wIdx} className="ade-heatmap-col">
                              {week.map((day, dIdx) => {
                                if (!day) {
                                  return <span key={`pad-${wIdx}-${dIdx}`} className="ade-heatmap-cell is-pad" />;
                                }
                                const lvl = computeHeatLevel(day);
                                const isActive = activeHoverDay?.date === day.date;
                                return (
                                  <button
                                    key={day.date}
                                    type="button"
                                    className={`ade-heatmap-cell lvl-${lvl} ${isActive ? "is-active" : ""}`}
                                    aria-label={`${day.date}: ${formatTokensCompact(day.total_tokens)} tokens, ${formatCurrencyAmount(day.cost_usd, currency, usdToCny)}`}
                                    onMouseEnter={() => setHoveredDay(day)}
                                    onFocus={() => setHoveredDay(day)}
                                  />
                                );
                              })}
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="ade-heatmap-foot">
                    <div className="ade-heatmap-readout" data-testid="usage-heatmap-readout">
                      {activeHoverDay ? (
                        <>
                          <strong>{activeHoverDay.date}</strong>
                          {" · "}
                          {formatTokensCompact(activeHoverDay.total_tokens)}
                          {" · "}
                          {formatCurrencyAmount(activeHoverDay.cost_usd, currency, usdToCny)}
                          {activeHoverDay.turns > 0 ? ` · ${activeHoverDay.turns} ${pick("轮", "turns")}` : ""}
                        </>
                      ) : (
                        pick("悬停格子查看单日明细", "Hover a cell to inspect daily totals")
                      )}
                    </div>
                    <div className="ade-heatmap-legend" aria-hidden="true">
                      <span>{pick("少", "Less")}</span>
                      <span className="ade-heatmap-legend-swatch lvl-0" />
                      <span className="ade-heatmap-legend-swatch lvl-1" />
                      <span className="ade-heatmap-legend-swatch lvl-2" />
                      <span className="ade-heatmap-legend-swatch lvl-3" />
                      <span className="ade-heatmap-legend-swatch lvl-4" />
                      <span>{pick("多", "More")}</span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Panel B: Consumption Trend Line Chart */}
              <div className="ade-usage-panel" data-testid="usage-trend-panel">
                <div className="ade-usage-panel-head">
                  <h4 className="ade-usage-panel-title">
                    <TrendingUp size={13} />
                    <span>{pick("消耗趋势折线", "Consumption Trend")}</span>
                  </h4>
                  <div className="ade-usage-seg" role="group" aria-label={pick("折线指标", "Trend Metric")}>
                    <button
                      type="button"
                      className={`ade-usage-seg-btn ${trendMode === "cost" ? "active" : ""}`}
                      onClick={() => setTrendMode("cost")}
                    >
                      {pick("API 折算", "API Cost")}
                    </button>
                    <button
                      type="button"
                      className={`ade-usage-seg-btn ${trendMode === "tokens" ? "active" : ""}`}
                      onClick={() => setTrendMode("tokens")}
                    >
                      {pick("Token 分项", "Tokens")}
                    </button>
                  </div>
                </div>

                <div className="ade-trend-wrap">
                  <div className="ade-trend-svg-box">
                    <svg
                      className="ade-trend-svg"
                      viewBox={`0 0 ${trendChart.W} ${trendChart.H}`}
                      preserveAspectRatio="none"
                      role="img"
                      aria-label={pick("消耗统计趋势折线图", "Consumption trend line chart")}
                      onMouseLeave={() => setHoveredTrendIdx(null)}
                      onMouseMove={(e) => {
                        if (trendChart.series.length === 0) return;
                        const rect = e.currentTarget.getBoundingClientRect();
                        const relX = ((e.clientX - rect.left) / Math.max(1, rect.width)) * trendChart.W;
                        const usableW = trendChart.W - trendChart.padL - trendChart.padR;
                        const frac = Math.max(0, Math.min(1, (relX - trendChart.padL) / Math.max(1, usableW)));
                        const idx = Math.round(frac * (trendChart.series.length - 1));
                        setHoveredTrendIdx(idx);
                      }}
                    >
                      <defs>
                        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.22" />
                          <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.01" />
                        </linearGradient>
                      </defs>

                      {trendChart.yTicks.map((tk, idx) => (
                        <g key={idx}>
                          <line
                            x1={trendChart.padL}
                            x2={trendChart.W - trendChart.padR}
                            y1={tk.y}
                            y2={tk.y}
                            className="ade-trend-gridline"
                          />
                          <text
                            x={trendChart.W - trendChart.padR + 5}
                            y={tk.y + 3}
                            className="ade-trend-axis-label"
                          >
                            {tk.label}
                          </text>
                        </g>
                      ))}

                      {trendChart.areaPath && (
                        <path d={trendChart.areaPath} fill={`url(#${gradId})`} />
                      )}
                      {trendChart.cachePath && (
                        <path d={trendChart.cachePath} className="ade-trend-line-cache" />
                      )}
                      {trendChart.outputPath && (
                        <path d={trendChart.outputPath} className="ade-trend-line-output" />
                      )}
                      {trendChart.primaryPath && (
                        <path d={trendChart.primaryPath} className="ade-trend-line-primary" />
                      )}

                      {trendChart.xTicks.map((tk, idx) => (
                        <text
                          key={idx}
                          x={tk.x}
                          y={trendChart.H - 4}
                          textAnchor={idx === 0 ? "start" : idx === trendChart.xTicks.length - 1 ? "end" : "middle"}
                          className="ade-trend-axis-label"
                        >
                          {tk.label}
                        </text>
                      ))}

                      {hoveredTrendIdx !== null && trendChart.primaryPts[hoveredTrendIdx] && (
                        <g>
                          <line
                            x1={trendChart.primaryPts[hoveredTrendIdx].x}
                            x2={trendChart.primaryPts[hoveredTrendIdx].x}
                            y1={trendChart.padT}
                            y2={trendChart.padT + trendChart.innerH}
                            className="ade-trend-crosshair"
                          />
                          <circle
                            cx={trendChart.primaryPts[hoveredTrendIdx].x}
                            cy={trendChart.primaryPts[hoveredTrendIdx].y}
                            r="3.5"
                            fill="var(--accent)"
                            stroke="var(--bg-panel)"
                            strokeWidth="1.5"
                          />
                        </g>
                      )}
                    </svg>
                  </div>

                  <div className="ade-trend-foot">
                    <div className="ade-heatmap-readout" data-testid="usage-trend-readout">
                      {activeTrendPoint ? (
                        <>
                          <strong>{activeTrendPoint.date}</strong>
                          {" · "}
                          {formatCurrencyAmount(activeTrendPoint.cost_usd, currency, usdToCny)}
                          {" · "}
                          {formatTokensCompact(activeTrendPoint.total_tokens)}
                          {activeTrendPoint.cache_savings_usd > 0
                            ? ` (${pick("省", "saved")} ${formatCurrencyAmount(activeTrendPoint.cache_savings_usd, currency, usdToCny)})`
                            : ""}
                        </>
                      ) : (
                        pick("暂无趋势数据", "No trend data")
                      )}
                    </div>
                    <div className="ade-trend-legend">
                      {trendMode === "cost" ? (
                        <span className="ade-trend-legend-item">
                          <span className="ade-trend-dot is-primary" />
                          <span>{pick("API 折算", "API Est.")}</span>
                        </span>
                      ) : (
                        <>
                          <span className="ade-trend-legend-item">
                            <span className="ade-trend-dot is-primary" />
                            <span>{pick("总 Token", "Total")}</span>
                          </span>
                          <span className="ade-trend-legend-item">
                            <span className="ade-trend-dot is-cache" />
                            <span>{pick("缓存读取", "Cached")}</span>
                          </span>
                          <span className="ade-trend-legend-item">
                            <span className="ade-trend-dot is-output" />
                            <span>{pick("输出", "Output")}</span>
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Panel C: API Price Equivalent Breakdown */}
            <div className="ade-usage-panel" data-testid="usage-models-table-panel">
              <div className="ade-usage-panel-head">
                <h4 className="ade-usage-panel-title" id="usage-model-table-heading">
                  <span>{pick(`按 API 价格折算明细（近 ${range} 天）`, `API Cost Breakdown by Model (${range}D)`)}</span>
                </h4>
                <span className="ade-usage-panel-meta">
                  {pick("单价单位：USD / 1M Tokens（支持下方自定义覆盖）", "Unit rates: USD / 1M tokens (customizable below)")}
                </span>
              </div>

              {activeModels.length === 0 ? (
                <div className="ade-usage-empty">
                  {pick("近区间暂无 Token 消耗记录，开始一次对话后将自动统计。", "No token usage recorded in this window yet. Start a chat to populate analytics.")}
                </div>
              ) : (
                <div
                  className="ade-usage-table-region"
                  role="region"
                  aria-labelledby="usage-model-table-heading"
                  tabIndex={0}
                >
                  <table className="ade-usage-table">
                    <caption className="sr-only">
                      {pick("各引擎与模型 Token 消耗及按 API 单价折算金额表", "Token usage and API-equivalent cost by engine and model")}
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">{pick("引擎 / 模型", "Engine / Model")}</th>
                        <th scope="col" className="is-num">{pick("未缓存输入", "Uncached In")}</th>
                        <th scope="col" className="is-num">{pick("缓存读取", "Cache Read")}</th>
                        <th scope="col" className="is-num">{pick("输出", "Output")}</th>
                        <th scope="col" className="is-num">{pick("参考单价 ($/1M)", "Rate ($/1M)")}</th>
                        <th scope="col" className="is-num">{pick("缓存节省", "Saved")}</th>
                        <th scope="col" className="is-num">{pick("API 折算", "API Cost")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeModels.map((m) => {
                        const provLabel = resolveProviderDisplayName(m.provider_id, acpProviders, isEn);
                        return (
                          <tr key={`${m.provider_id}::${m.model_id}`}>
                            <td data-label={pick("引擎 / 模型", "Engine / Model")}>
                              <div className="ade-usage-model-id">
                                <HarnessAvatar
                                  providerId={m.provider_id}
                                  size={18}
                                />
                                <div className="ade-usage-model-names">
                                  <span className="ade-usage-model-primary">{m.display_model}</span>
                                  <span className="ade-usage-model-secondary">
                                    {provLabel} · {m.pricing_tier_label}
                                  </span>
                                </div>
                              </div>
                            </td>
                            <td className="is-num" data-label={pick("未缓存输入", "Uncached In")}>
                              {formatTokensCompact(m.uncached_input_tokens)}
                            </td>
                            <td className="is-num" data-label={pick("缓存读取", "Cache Read")}>
                              {formatTokensCompact(m.cache_read_tokens)} ({m.cache_hit_pct.toFixed(0)}%)
                            </td>
                            <td className="is-num" data-label={pick("输出", "Output")}>
                              {formatTokensCompact(m.output_tokens)}
                            </td>
                            <td className="is-num mono" data-label={pick("参考单价 ($/1M)", "Rate ($/1M)")}>
                              {m.input_per_m}/{m.cache_read_per_m}/{m.output_per_m}
                            </td>
                            <td className="is-num is-saved" data-label={pick("缓存节省", "Saved")}>
                              {formatCurrencyAmount(m.cache_savings_usd, currency, usdToCny)}
                            </td>
                            <td className="is-num is-strong" data-label={pick("API 折算", "API Cost")}>
                              {formatCurrencyAmount(m.cost_usd, currency, usdToCny)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
    </section>
  );
};
