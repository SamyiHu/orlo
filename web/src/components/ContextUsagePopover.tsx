import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronRight,
  CircleDot,
  Copy,
  Gauge,
  Grid3X3,
  Minimize2,
  PieChart,
  Pin,
  Play,
  Plus,
  RefreshCw,
  Settings2,
  Sigma,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../api/client";
import { CacheIndicator } from "./MiniCacheMeter";
import { SelectPopover } from "./SelectPopover";
import {
  DEFAULT_FOOTER_BAR_VISIBILITY,
  loadUiPrefs,
  saveUiPrefs,
  subscribeUiPrefs,
  type FooterBarVisibilityPrefs,
  type UsageMetricMode,
} from "../utils/uiPrefs";
import {
  classifyBalanceTone,
  classifyCacheHitTone,
  classifyCacheHitToneForUsage,
  classifyQuotaTone,
  computeSubagentUsageRollup,
  formatTokPerSec,
  makeQuotaBucketKey,
  pickUsageBarTier,
  resolveCacheWarmupKind,
  resolveDisplayedQuotaBucket,
  type QuotaOrbTone,
  type UsageBarMetrics,
  type UsageBarTier,
} from "../utils/usageBarLayout";
import {
  deriveContextWindowMetrics,
  formatCompactTokens,
} from "../utils/contextWindow";
import { useI18n } from "../i18n";
import type {
  DelegationItem,
  QuotaBucket,
  SessionUsageInfo,
  SupervisorMessage,
  UsageQuotaGroup,
  UsageQuotaProviderConfig,
} from "../types";

export interface ContextUsageBarProps {
  providerId: string;
  modelName?: string;
  usage?: SessionUsageInfo | null;
  delegations?: DelegationItem[];
  messages: SupervisorMessage[];
  toolCalls?: Array<Record<string, any>>;
  toolCallCount: number;
  isLive: boolean;
  liveTokPerSec?: number | null;
  isStreaming?: boolean;
  canCompact?: boolean;
  compacting?: boolean;
  nativeCompactSupported?: boolean;
  nativeCompacting?: boolean;
  compactionStage?: "summarizing" | "rebuilding" | "native_compact" | null;
  onCompactSession?: (mode?: "auto" | "native" | "handoff" | "rebuild") => void | Promise<void>;
  centerSlot?: React.ReactNode;
  onShowToast?: (msg: string, kind?: "ok" | "error" | "info") => void;
}

const formatTokens = formatCompactTokens;

interface MiniRingProps {
  percent: number;
  size?: number;
  strokeWidth?: number;
  tone?: "default" | "good" | "warn" | "danger";
}

export function MiniRing({ percent, size = 15, strokeWidth = 2.2, tone = "default" }: MiniRingProps) {
  const clamped = Math.max(0, Math.min(100, percent));
  const r = (size - strokeWidth) / 2;
  const c = 2 * Math.PI * r;
  const dashOffset = c * (1 - clamped / 100);
  return (
    <svg
      className={`ade-mini-ring tone-${tone}`}
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      aria-hidden="true"
    >
      <circle
        className="ade-mini-ring-track"
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        strokeWidth={strokeWidth}
      />
      <circle
        className="ade-mini-ring-fill"
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        strokeWidth={strokeWidth}
        strokeDasharray={c}
        strokeDashoffset={dashOffset}
        strokeLinecap="round"
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  );
}

interface MiniLiquidPoolProps {
  percent: number;
  size?: number;
  tone?: "default" | "good" | "warn" | "danger" | "idle";
}

function MiniLiquidPool({ percent, size = 18, tone = "good" }: MiniLiquidPoolProps) {
  const uid = useId();
  const clipId = `${uid}-orb`;
  const liquidClipId = `${uid}-liq`;
  const gradId = `${uid}-grad`;
  const causticId = `${uid}-caustic`;
  const clamped = Math.max(0, Math.min(100, percent));
  // Keep meniscus chord wide and clearly visible even at 90%..96% while 0% empties and 100% fills to rim.
  const levelY =
    clamped <= 0
      ? 23.0
      : clamped >= 100
        ? 2.2
        : 20.8 - (clamped / 100) * 15.2;
  const showBubbles = clamped >= 12;
  const showCrest = clamped > 2 && clamped < 99;
  const showCaustic = clamped >= 15;

  return (
    <svg
      className={`ade-liquid-pool tone-${tone}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <defs>
        <clipPath id={clipId}>
          <circle cx="12" cy="12" r="9.6" />
        </clipPath>
        <clipPath id={liquidClipId}>
          <rect x="0" y={Number((levelY + 0.55).toFixed(2))} width="24" height="24" />
        </clipPath>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity="0.68" />
          <stop offset="48%" stopColor="currentColor" stopOpacity="0.92" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="1" />
        </linearGradient>
        <linearGradient id={causticId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="white" stopOpacity="0" />
          <stop offset="50%" stopColor="white" stopOpacity="0.28" />
          <stop offset="100%" stopColor="white" stopOpacity="0" />
        </linearGradient>
      </defs>
      <circle className="ade-liquid-pool-bg" cx="12" cy="12" r="9.7" />
      <g clipPath={`url(#${clipId})`}>
        <g className="ade-liquid-pool-slosh">
          <g
            className="ade-liquid-pool-level"
            style={{ transform: `translateY(${levelY.toFixed(2)}px)` }}
          >
            <g className="ade-liquid-pool-buoy">
              <path
                className="ade-liquid-wave back"
                d="M 0 -0.5 Q 6 -2.5 12 -0.5 T 24 -0.5 T 36 -0.5 T 48 -0.5 V 26 H 0 Z"
              />
              <g className="ade-liquid-wave-front-group">
                <path
                  className="ade-liquid-wave front"
                  fill={`url(#${gradId})`}
                  d="M 0 0 Q 6 2.1 12 0 T 24 0 T 36 0 T 48 0 V 26 H 0 Z"
                />
                {showCrest && (
                  <path
                    className="ade-liquid-crest"
                    d="M 0 0 Q 6 2.1 12 0 T 24 0 T 36 0 T 48 0"
                    fill="none"
                    strokeWidth="1.2"
                    strokeLinecap="round"
                  />
                )}
              </g>
            </g>
          </g>
          {showCaustic && (
            <rect
              className="ade-liquid-caustic"
              x="-10"
              y={Number(Math.max(2.2, levelY).toFixed(2))}
              width="11"
              height="24"
              fill={`url(#${causticId})`}
            />
          )}
          {showBubbles && (
            <g clipPath={`url(#${liquidClipId})`}>
              <circle className="ade-liquid-bubble b1" cx="8.8" cy="19.6" r="1.45" />
              <circle className="ade-liquid-bubble b2" cx="14.7" cy="19.2" r="1.15" />
              <circle className="ade-liquid-bubble b3" cx="11.6" cy="20.1" r="1.28" />
            </g>
          )}
        </g>
      </g>
      <path
        className="ade-liquid-pool-gloss"
        d="M 6.8 7.8 A 6.8 6.8 0 0 1 11.4 5.1"
        fill="none"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
      <circle className="ade-liquid-pool-rim" cx="12" cy="12" r="9.9" fill="none" strokeWidth="1.3" />
    </svg>
  );
}

const PUSH_SCHEMA_SNIPPET = JSON.stringify(
  {
    provider_id: "agy",
    label: "Gemini Models",
    buckets: [
      { id: "weekly", label: "Weekly limit", left_percent: 82, reset_in: "3d 12h" },
      { id: "5h", label: "5h limit", left_percent: 100, reset_in: "4h 59m" },
    ],
  },
  null,
  2
);

let moduleQuotaCache: UsageQuotaGroup[] | null = null;
let moduleQuotaFetchedAt = 0;
const MODULE_QUOTA_FRESH_MS = 60_000;

export const ContextUsageBar: React.FC<ContextUsageBarProps> = ({
  providerId,
  modelName,
  usage,
  delegations = [],
  messages,
  toolCalls = [],
  toolCallCount,
  isLive,
  liveTokPerSec = null,
  isStreaming = false,
  canCompact = false,
  compacting = false,
  nativeCompactSupported = false,
  nativeCompacting = false,
  compactionStage = null,
  onCompactSession,
  centerSlot,
  onShowToast,
}) => {
  const { locale, pick, t } = useI18n();
  const [openPanel, setOpenPanel] = useState<"context" | "quota" | null>(null);
  const [footerVisExpanded, setFooterVisExpanded] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [groups, setGroups] = useState<UsageQuotaGroup[]>(() => moduleQuotaCache || []);
  const [providers, setProviders] = useState<UsageQuotaProviderConfig[]>([]);
  const [loadingQuotas, setLoadingQuotas] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [copiedSchema, setCopiedSchema] = useState(false);
  const [metricMode, setMetricMode] = useState<UsageMetricMode>(
    () => loadUiPrefs().usageMetricMode || "speed"
  );
  const [footerBar, setFooterBar] = useState<FooterBarVisibilityPrefs>(
    () => loadUiPrefs().footerBar || { ...DEFAULT_FOOTER_BAR_VISIBILITY }
  );
  const [pinnedQuotaKey, setPinnedQuotaKey] = useState<string>(
    () => loadUiPrefs().pinnedQuotaKey || ""
  );
  const [barTier, setBarTier] = useState<UsageBarTier>("full");

  // Add/Edit custom provider form state
  const [formId, setFormId] = useState("");
  const [formLabel, setFormLabel] = useState("");
  const [formKind, setFormKind] = useState<"command" | "http_json" | "manual_push">("command");
  const [formCommand, setFormCommand] = useState("");
  const [formUrl, setFormUrl] = useState("");
  const [formJsonPath, setFormJsonPath] = useState("");
  const [savingProvider, setSavingProvider] = useState(false);
  const [popoverCoords, setPopoverCoords] = useState<{ bottom: number; right: number }>({
    bottom: 52,
    right: 16,
  });

  const rootRef = useRef<HTMLDivElement | null>(null);
  const panelPopoverRef = useRef<HTMLDivElement | null>(null);
  const barMetricsRef = useRef<UsageBarMetrics>({
    fullWidth: 0,
    compactWidth: 0,
    tightWidth: 0,
  });
  const barTierRef = useRef<UsageBarTier>("full");
  const followUpTimerRef = useRef<number | null>(null);

  useEffect(
    () =>
      subscribeUiPrefs((next) => {
        setMetricMode(next.usageMetricMode || "speed");
        setFooterBar(next.footerBar || { ...DEFAULT_FOOTER_BAR_VISIBILITY });
        setPinnedQuotaKey(next.pinnedQuotaKey || "");
      }),
    []
  );

  const setPinnedQuota = useCallback(
    (nextKey: string, labelForToast?: string) => {
      const clean = nextKey.trim();
      setPinnedQuotaKey(clean);
      saveUiPrefs({ pinnedQuotaKey: clean });
      if (clean && labelForToast) {
        onShowToast?.(
          pick(`底栏已固定显示：${labelForToast}`, `Pinned to footer: ${labelForToast}`),
          "ok"
        );
      } else if (!clean) {
        onShowToast?.(
          pick("底栏额度已恢复自动匹配当前模型", "Footer quota reset to auto-match"),
          "info"
        );
      }
    },
    [onShowToast, pick]
  );

  const setUsageMetricMode = useCallback((next: UsageMetricMode) => {
    setMetricMode(next);
    saveUiPrefs({ usageMetricMode: next });
  }, []);

  const toggleFooterItem = useCallback(
    (key: keyof FooterBarVisibilityPrefs, value?: boolean) => {
      const cur = loadUiPrefs().footerBar || { ...DEFAULT_FOOTER_BAR_VISIBILITY };
      const nextVal = value !== undefined ? value : !cur[key];
      const saved = saveUiPrefs({ footerBar: { ...cur, [key]: nextVal } });
      setFooterBar(saved.footerBar);
      if (!saved.footerBar.visible) {
        setOpenPanel(null);
        onShowToast?.(
          pick(
            "已隐藏底栏状态条，可在「设置 → 常规」随时重新开启",
            "Footer status bar hidden — re-enable anytime in Settings → General"
          ),
          "info"
        );
      }
    },
    [onShowToast, pick]
  );

  const loadQuotas = useCallback(async (refresh = false, forceNetwork = false) => {
    if (
      !refresh &&
      !forceNetwork &&
      moduleQuotaCache &&
      Date.now() - moduleQuotaFetchedAt < MODULE_QUOTA_FRESH_MS
    ) {
      setGroups(moduleQuotaCache);
      return;
    }
    setLoadingQuotas(true);
    try {
      const res = await api.getUsageQuotas(refresh);
      const nextGroups = Array.isArray(res?.groups) ? res.groups : [];
      moduleQuotaCache = nextGroups;
      moduleQuotaFetchedAt = Date.now();
      setGroups(nextGroups);
      if (
        !refresh &&
        (res as any)?.refreshing &&
        nextGroups.length === 0 &&
        followUpTimerRef.current === null
      ) {
        followUpTimerRef.current = window.setTimeout(() => {
          followUpTimerRef.current = null;
          void loadQuotas(false, true);
        }, 6500);
      }
    } catch {
      // keep existing groups on transient failure
    } finally {
      setLoadingQuotas(false);
    }
  }, []);

  useEffect(() => {
    return () => {
      if (followUpTimerRef.current !== null) {
        window.clearTimeout(followUpTimerRef.current);
        followUpTimerRef.current = null;
      }
    };
  }, []);

  const loadProviders = useCallback(async () => {
    try {
      const res = await api.listUsageProviders();
      setProviders(Array.isArray(res?.providers) ? res.providers : []);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadQuotas(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void loadQuotas(false, true);
      }
    }, 180_000);
    return () => window.clearInterval(timer);
  }, [loadQuotas]);

  useEffect(() => {
    setFooterVisExpanded(false);
  }, [openPanel]);

  useEffect(() => {
    if (openPanel !== "quota") return;
    void loadQuotas(false);
  }, [openPanel, loadQuotas]);

  useEffect(() => {
    if (!configOpen) return;
    void loadProviders();
  }, [configOpen, loadProviders]);

  const updatePanelCoords = useCallback(() => {
    const el = rootRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const bottom = Math.max(12, window.innerHeight - rect.top + 8);
    const right = Math.max(12, window.innerWidth - rect.right);
    setPopoverCoords({ bottom, right });
  }, []);

  useLayoutEffect(() => {
    if (!openPanel) return;
    updatePanelCoords();
    const pop = panelPopoverRef.current;
    if (pop && typeof (pop as any).showPopover === "function") {
      try {
        (pop as any).showPopover();
      } catch {
        // already open
      }
    }
    const onRelayout = () => updatePanelCoords();
    window.addEventListener("resize", onRelayout);
    window.addEventListener("scroll", onRelayout, true);
    return () => {
      window.removeEventListener("resize", onRelayout);
      window.removeEventListener("scroll", onRelayout, true);
      if (pop && typeof (pop as any).hidePopover === "function") {
        try {
          (pop as any).hidePopover();
        } catch {
          // ignore
        }
      }
    };
  }, [openPanel, updatePanelCoords]);

  useEffect(() => {
    if (!openPanel && !configOpen) return;
    const onDocDown = (e: MouseEvent) => {
      if (configOpen) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest(".sp-popover")) return;
      const node = e.target as Node;
      if (
        panelPopoverRef.current &&
        panelPopoverRef.current.contains(node)
      ) {
        return;
      }
      if (rootRef.current && !rootRef.current.contains(node)) {
        setOpenPanel(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector(".sp-popover, .model-picker-popover")) return;
        if (configOpen) setConfigOpen(false);
        else setOpenPanel(null);
      }
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openPanel, configOpen]);

  const metrics = useMemo(() => {
    const turns = messages.filter((m) => m.role === "user").length;
    const steps = Math.max(toolCallCount, messages.filter((m) => m.role === "assistant").length);

    const ctx = deriveContextWindowMetrics({
      usage,
      messages,
      toolCalls,
      toolCallCount,
      modelName,
      providerId,
      locale,
    });

    const cumulativeTokens =
      typeof usage?.cum_total_tokens === "number" && usage.cum_total_tokens > 0
        ? usage.cum_total_tokens
        : typeof usage?.total_tokens === "number" && usage.total_tokens > 0
          ? usage.total_tokens
          : typeof usage?.cum_input_tokens === "number" || typeof usage?.cum_output_tokens === "number"
            ? (usage?.cum_input_tokens || 0) + (usage?.cum_output_tokens || 0)
            : typeof usage?.input_tokens === "number" || typeof usage?.output_tokens === "number"
              ? (usage?.input_tokens || 0) + (usage?.output_tokens || 0)
              : ctx.totalUsed;

    const cacheReadTokens =
      usage?.cum_cache_read_tokens ??
      usage?.cache_read_tokens ??
      usage?.cached_tokens ??
      null;
    const cacheWriteTokens =
      usage?.cum_cache_write_tokens ?? usage?.cache_write_tokens ?? null;
    const inputBase =
      usage?.cum_input_tokens ?? usage?.input_tokens ?? usage?.used ?? null;
    const computedCacheHitPct = (() => {
      if (typeof usage?.cache_hit_pct === "number" && Number.isFinite(usage.cache_hit_pct)) {
        return Math.min(100, Math.max(0, Math.round(usage.cache_hit_pct * 10) / 10));
      }
      if (
        typeof cacheReadTokens === "number" &&
        typeof inputBase === "number" &&
        inputBase > 0 &&
        cacheReadTokens >= 0
      ) {
        const cw = typeof cacheWriteTokens === "number" && cacheWriteTokens > 0 ? cacheWriteTokens : 0;
        const denom = cacheReadTokens > inputBase ? inputBase + cacheReadTokens + cw : inputBase;
        if (denom > 0) {
          return Math.min(100, Math.round((cacheReadTokens / denom) * 1000) / 10);
        }
      }
      return null;
    })();
    const lastTurnCacheHitPct =
      typeof usage?.last_turn_cache_hit_pct === "number" &&
      Number.isFinite(usage.last_turn_cache_hit_pct)
        ? Math.min(100, Math.max(0, Math.round(usage.last_turn_cache_hit_pct * 10) / 10))
        : null;
    const lastStepCacheHitPct =
      typeof usage?.last_step_cache_hit_pct === "number" &&
      Number.isFinite(usage.last_step_cache_hit_pct)
        ? Math.min(100, Math.max(0, Math.round(usage.last_step_cache_hit_pct * 10) / 10))
        : null;
    const freshInputTokens =
      typeof usage?.cum_uncached_input_tokens === "number" && usage.cum_uncached_input_tokens >= 0
        ? usage.cum_uncached_input_tokens
        : typeof usage?.uncached_input_tokens === "number" && usage.uncached_input_tokens >= 0
          ? usage.uncached_input_tokens
          : typeof cacheReadTokens === "number" && typeof inputBase === "number"
            ? cacheReadTokens > inputBase
              ? inputBase
              : Math.max(0, inputBase - cacheReadTokens - (typeof cacheWriteTokens === "number" && cacheWriteTokens > 0 ? cacheWriteTokens : 0))
            : null;
    const lastTurnCacheReadTokens = usage?.last_turn_cache_read_tokens ?? null;
    const lastTurnCacheWriteTokens = usage?.last_turn_cache_write_tokens ?? null;
    const lastTurnFreshTokens =
      typeof usage?.last_turn_uncached_input_tokens === "number" && usage.last_turn_uncached_input_tokens >= 0
        ? usage.last_turn_uncached_input_tokens
        : typeof lastTurnCacheReadTokens === "number" && typeof usage?.last_turn_input_tokens === "number"
          ? lastTurnCacheReadTokens > usage.last_turn_input_tokens
            ? usage.last_turn_input_tokens
            : Math.max(0, usage.last_turn_input_tokens - lastTurnCacheReadTokens - (typeof lastTurnCacheWriteTokens === "number" && lastTurnCacheWriteTokens > 0 ? lastTurnCacheWriteTokens : 0))
          : null;
    const lastStepCacheReadTokens = usage?.last_step_cache_read_tokens ?? null;
    const lastStepCacheWriteTokens = usage?.last_step_cache_write_tokens ?? null;
    const lastStepFreshTokens =
      typeof usage?.last_step_uncached_input_tokens === "number" && usage.last_step_uncached_input_tokens >= 0
        ? usage.last_step_uncached_input_tokens
        : typeof lastStepCacheReadTokens === "number" && typeof usage?.last_step_input_tokens === "number"
          ? lastStepCacheReadTokens > usage.last_step_input_tokens
            ? usage.last_step_input_tokens
            : Math.max(0, usage.last_step_input_tokens - lastStepCacheReadTokens - (typeof lastStepCacheWriteTokens === "number" && lastStepCacheWriteTokens > 0 ? lastStepCacheWriteTokens : 0))
          : null;

    const tokPerSec =
      typeof usage?.tokens_per_sec === "number" &&
      Number.isFinite(usage.tokens_per_sec) &&
      usage.tokens_per_sec > 0
        ? Math.round(usage.tokens_per_sec * 10) / 10
        : null;

    const outputTokens =
      typeof usage?.cum_output_tokens === "number" && usage.cum_output_tokens > 0
        ? usage.cum_output_tokens
        : typeof usage?.output_tokens === "number" && usage.output_tokens > 0
          ? usage.output_tokens
          : null;

    const thoughtTokens =
      typeof usage?.thought_tokens === "number" && usage.thought_tokens > 0
        ? usage.thought_tokens
        : null;

    const totalInputTokens =
      typeof usage?.cum_input_tokens === "number" && usage.cum_input_tokens > 0
        ? usage.cum_input_tokens
        : typeof usage?.input_tokens === "number" && usage.input_tokens > 0
          ? usage.input_tokens
          : typeof cacheReadTokens === "number" && typeof freshInputTokens === "number"
            ? cacheReadTokens +
              freshInputTokens +
              (typeof cacheWriteTokens === "number" && cacheWriteTokens > 0 ? cacheWriteTokens : 0)
            : inputBase;

    const thoughtIncludedInOutput =
      usage?.thought_included_in_output === true ||
      usage?.last_turn_thought_included_in_output === true ||
      (typeof totalInputTokens === "number" &&
        typeof outputTokens === "number" &&
        typeof thoughtTokens === "number" &&
        thoughtTokens > 0 &&
        cumulativeTokens > 0 &&
        Math.abs(totalInputTokens + outputTokens - cumulativeTokens) <=
          Math.max(16, thoughtTokens * 0.2));

    const lastTurnOutputTokens =
      typeof usage?.last_turn_output_tokens === "number" && usage.last_turn_output_tokens > 0
        ? usage.last_turn_output_tokens
        : null;
    const lastTurnThoughtTokens =
      typeof usage?.last_turn_thought_tokens === "number" && usage.last_turn_thought_tokens > 0
        ? usage.last_turn_thought_tokens
        : null;

    return {
      turns,
      steps,
      ctx,
      hasRealContext: ctx.hasRealContext,
      contextSize: ctx.contextSize,
      totalUsed: ctx.totalUsed,
      freeTokens: ctx.freeTokens,
      usedPct: ctx.usedPct,
      cumulativeTokens,
      totalInputTokens,
      outputTokens,
      thoughtTokens,
      thoughtIncludedInOutput,
      lastTurnOutputTokens,
      lastTurnThoughtTokens,
      cacheHitPct: computedCacheHitPct,
      lastTurnCacheHitPct,
      lastStepCacheHitPct,
      cacheReadTokens,
      cacheWriteTokens,
      freshInputTokens,
      lastTurnCacheReadTokens,
      lastTurnCacheWriteTokens,
      lastTurnFreshTokens,
      lastStepCacheReadTokens,
      lastStepCacheWriteTokens,
      lastStepFreshTokens,
      tokPerSec,
    };
  }, [usage, messages, toolCalls, toolCallCount, modelName, providerId, locale]);

  const isCompactingAny = Boolean(compacting || nativeCompacting);
  const contextTone: MiniRingProps["tone"] = metrics.ctx.tone;

  const displayedQuota = useMemo(
    () => resolveDisplayedQuotaBucket(groups, providerId, modelName, pinnedQuotaKey),
    [groups, providerId, modelName, pinnedQuotaKey]
  );

  const handleSaveProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = formId.trim();
    if (!id) {
      onShowToast?.(pick("请填写数据源 ID（如 agy-quota）", "Enter a source ID (e.g., agy-quota)"), "error");
      return;
    }
    if (formKind === "command" && !formCommand.trim()) {
      onShowToast?.(pick("请填写要执行的本地命令", "Enter the local command to run"), "error");
      return;
    }
    if (formKind === "http_json" && !formUrl.trim()) {
      onShowToast?.(pick("请填写返回 JSON 的接口地址", "Enter the JSON endpoint URL"), "error");
      return;
    }
    setSavingProvider(true);
    try {
      await api.upsertUsageProvider({
        id,
        label: formLabel.trim() || id,
        kind: formKind,
        enabled: true,
        command: formKind === "command" ? formCommand.trim() : "",
        url: formKind === "http_json" ? formUrl.trim() : "",
        json_path: formKind === "http_json" ? formJsonPath.trim() : "",
      });
      setFormId("");
      setFormLabel("");
      setFormCommand("");
      setFormUrl("");
      setFormJsonPath("");
      await Promise.all([loadProviders(), loadQuotas(true)]);
      onShowToast?.(pick(`已保存用量数据源：${id}`, `Saved quota source: ${id}`), "ok");
    } catch (err: any) {
      onShowToast?.(err?.message || pick("保存数据源失败", "Failed to save source"), "error");
    } finally {
      setSavingProvider(false);
    }
  };

  const handleTestProvider = async (id: string) => {
    setTestingId(id);
    try {
      const res = await api.testUsageProvider(id);
      const count = Array.isArray(res?.groups) ? res.groups.length : 0;
      const firstErr = res?.groups?.find((g) => g.error)?.error;
      if (firstErr) {
        onShowToast?.(pick(`探测失败：${firstErr}`, `Probe failed: ${firstErr}`), "error");
      } else {
        onShowToast?.(pick(`探测成功，返回 ${count} 个额度分组`, `Probe succeeded (${count} quota group(s))`), "ok");
      }
      await loadQuotas(true);
    } catch (err: any) {
      onShowToast?.(err?.message || pick("探测失败", "Probe failed"), "error");
    } finally {
      setTestingId(null);
    }
  };

  const handleDeleteProvider = async (id: string) => {
    try {
      await api.deleteUsageProvider(id);
      await Promise.all([loadProviders(), loadQuotas(true)]);
      onShowToast?.(pick(`已删除数据源：${id}`, `Removed quota source: ${id}`), "info");
    } catch (err: any) {
      onShowToast?.(err?.message || pick("删除失败", "Failed to remove source"), "error");
    }
  };

  const handleCopySchema = () => {
    void navigator.clipboard?.writeText(PUSH_SCHEMA_SNIPPET).then(() => {
      setCopiedSchema(true);
      setTimeout(() => setCopiedSchema(false), 1600);
    });
  };

  const effectiveTokPerSec =
    isStreaming && liveTokPerSec !== null && liveTokPerSec > 0
      ? liveTokPerSec
      : metrics.tokPerSec !== null && metrics.tokPerSec > 0
        ? metrics.tokPerSec
        : liveTokPerSec !== null && liveTokPerSec > 0
          ? liveTokPerSec
          : null;
  const speedText = formatTokPerSec(effectiveTokPerSec);
  const displayCacheScope: "step" | "turn" | "session" | null =
    metrics.lastStepCacheHitPct !== null
      ? "step"
      : metrics.lastTurnCacheHitPct !== null
        ? "turn"
        : metrics.cacheHitPct !== null
          ? "session"
          : null;
  const displayCacheHitPct =
    displayCacheScope === "step"
      ? metrics.lastStepCacheHitPct
      : displayCacheScope === "turn"
        ? metrics.lastTurnCacheHitPct
        : metrics.cacheHitPct;
  const scopedCacheRead =
    displayCacheScope === "step"
      ? metrics.lastStepCacheReadTokens ?? metrics.cacheReadTokens
      : displayCacheScope === "turn"
        ? metrics.lastTurnCacheReadTokens ?? metrics.cacheReadTokens
        : metrics.cacheReadTokens;
  const scopedCacheWrite =
    displayCacheScope === "step"
      ? metrics.lastStepCacheWriteTokens ?? metrics.cacheWriteTokens
      : displayCacheScope === "turn"
        ? metrics.lastTurnCacheWriteTokens ?? metrics.cacheWriteTokens
        : metrics.cacheWriteTokens;
  const scopedFreshInput =
    displayCacheScope === "step"
      ? metrics.lastStepFreshTokens ?? metrics.freshInputTokens
      : displayCacheScope === "turn"
        ? metrics.lastTurnFreshTokens ?? metrics.freshInputTokens
        : metrics.freshInputTokens;
  const displayCacheScopeLabel =
    displayCacheScope === "step"
      ? pick("最近一步", "Last Step")
      : displayCacheScope === "turn"
        ? pick("本轮", "Last Turn")
        : pick("会话累计", "Session");
  const cacheWarmupKind =
    displayCacheHitPct === 0 ? resolveCacheWarmupKind(usage) : null;
  const isCacheWarmup = cacheWarmupKind !== null;
  const cacheTone =
    displayCacheHitPct !== null
      ? isCacheWarmup
        ? "warmup"
        : classifyCacheHitToneForUsage(displayCacheHitPct, usage)
      : null;
  const isSingleStepMiss =
    !isCacheWarmup && cacheTone === "mid" && displayCacheHitPct !== null && displayCacheHitPct < 40;
  const subRollup = useMemo(
    () => computeSubagentUsageRollup(usage, delegations),
    [usage, delegations]
  );
  const subAvgTone =
    subRollup && subRollup.subAvgCacheHitPct !== null
      ? classifyCacheHitTone(subRollup.subAvgCacheHitPct)
      : null;
  const combinedCacheTone =
    subRollup && subRollup.combinedCacheHitPct !== null
      ? classifyCacheHitTone(subRollup.combinedCacheHitPct)
      : null;
  const cacheStatusHint =
    cacheWarmupKind === "early_miss"
      ? pick(
          "隐式前缀缓存为尽力而为：新写入的前缀通常需 1–2 轮后才会被命中，会话前几步暂未命中属正常现象",
          "Implicit prefix cache is best-effort: newly written prefixes usually become readable 1–2 turns later, so early misses are normal"
        )
      : cacheTone === "warmup"
        ? pick(
            "首轮冷启动已建立前缀缓存基线，后续轮次与工具调用将自动命中复用",
            "First request seeded prefix cache — subsequent turns reuse it"
          )
        : isSingleStepMiss
          ? pick(
              "本步未命中：隐式缓存为尽力而为，偶发单步未命中属正常；连续多步偏低才需关注",
              "This step missed: implicit cache is best-effort and an occasional single miss is normal; only sustained lows need attention"
            )
          : cacheTone === "low"
            ? pick(
                "连续多步缓存命中偏低：可能发生了系统前缀变化、模型/模式切换或空闲超过缓存 TTL",
                "Sustained low hit rate — watch for system prefix drift, model/mode switch, or cache TTL expiry"
              )
            : cacheTone === "mid"
              ? pick("命中率一般", "Moderate hit rate")
              : pick("缓存命中良好", "Healthy cache hit rate");

  const [cachePulse, setCachePulse] = useState(false);
  const prevCachePctRef = useRef<number | null>(displayCacheHitPct);
  useEffect(() => {
    if (
      displayCacheHitPct !== null &&
      prevCachePctRef.current !== null &&
      displayCacheHitPct !== prevCachePctRef.current
    ) {
      setCachePulse(true);
      const timer = window.setTimeout(() => setCachePulse(false), 950);
      prevCachePctRef.current = displayCacheHitPct;
      return () => window.clearTimeout(timer);
    }
    prevCachePctRef.current = displayCacheHitPct;
  }, [displayCacheHitPct]);

  const hasLeftMetrics = Boolean(
    effectiveTokPerSec !== null ||
      metrics.cumulativeTokens > 0 ||
      metrics.outputTokens ||
      displayCacheHitPct !== null ||
      messages.length > 0
  );

  const showSpeed = footerBar.visible && footerBar.speed && hasLeftMetrics;
  const showCache =
    footerBar.visible && footerBar.cache && displayCacheHitPct !== null && Boolean(cacheTone);
  const showLeft = showSpeed || showCache;
  const showCenter = footerBar.visible && footerBar.pluginDock && Boolean(centerSlot);
  const showQuota = footerBar.visible && footerBar.quota;
  const showContext = footerBar.visible && footerBar.context;
  const showRight = showQuota || showContext;
  const barVisible = footerBar.visible && (showLeft || showCenter || showRight);

  const barContentKey = useMemo(() => {
    const qSig = groups
      .map((g) => `${g.provider_id}:${(g.buckets || []).length}`)
      .join(",");
    return [
      metricMode,
      speedText,
      formatTokens(metrics.cumulativeTokens),
      displayCacheHitPct !== null ? Math.round(displayCacheHitPct) : "nc",
      metrics.usedPct ?? "unk",
      isCompactingAny ? 1 : 0,
      Boolean(centerSlot),
      showSpeed ? 1 : 0,
      showCache ? 1 : 0,
      showCenter ? 1 : 0,
      showQuota ? 1 : 0,
      showContext ? 1 : 0,
      barVisible ? 1 : 0,
      qSig,
    ].join("|");
  }, [
    metricMode,
    speedText,
    metrics.cumulativeTokens,
    displayCacheHitPct,
    metrics.usedPct,
    isCompactingAny,
    centerSlot,
    showSpeed,
    showCache,
    showCenter,
    showQuota,
    showContext,
    barVisible,
    groups,
  ]);

  useLayoutEffect(() => {
    const barEl = rootRef.current;
    if (!barEl) return;

    const measureAndApply = (remeasureContent: boolean) => {
      const availWidth = Math.floor(barEl.clientWidth);
      if (availWidth <= 0) return;

      if (remeasureContent || barMetricsRef.current.fullWidth <= 0) {
        const prevMeasure = barEl.dataset.usageMeasure;
        barEl.dataset.usageMeasure = "full";

        const style = window.getComputedStyle(barEl);
        const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
        const leftEl = barEl.querySelector<HTMLElement>(".ade-usage-bar-left");
        const centerEl = barEl.querySelector<HTMLElement>(".ade-usage-bar-center");
        const rightEl = barEl.querySelector<HTMLElement>(".ade-usage-bar-right");

        const leftW = leftEl ? Math.ceil(leftEl.getBoundingClientRect().width) : 0;
        const centerW = centerEl ? Math.ceil(centerEl.getBoundingClientRect().width) : 0;
        const rightW = rightEl ? Math.ceil(rightEl.getBoundingClientRect().width) : 0;
        const sectionCount = (leftW > 0 ? 1 : 0) + (centerW > 0 ? 1 : 0) + (rightW > 0 ? 1 : 0);

        const mgrSpan = centerEl?.querySelector<HTMLElement>(".ade-plugin-dock-mgr-btn > span");
        const mgrLabelW = mgrSpan ? Math.ceil(mgrSpan.getBoundingClientRect().width) + 4 : 0;
        let unitLabelsW = 0;
        barEl.querySelectorAll<HTMLElement>(".ade-usage-unit").forEach((el) => {
          unitLabelsW += Math.ceil(el.getBoundingClientRect().width);
        });
        // In `tight` tier, plugin dock chips collapse to icon + live status dot (hiding
        // `.ade-plugin-dock-label` + reducing horizontal padding/gap), keeping the whole
        // telemetry + dock strip on ONE clean row down to ~355px before wrapping to 2 rows.
        let dockLabelsSavingsW = 0;
        centerEl?.querySelectorAll<HTMLElement>(".ade-plugin-dock-label").forEach((el) => {
          dockLabelsSavingsW += Math.ceil(el.getBoundingClientRect().width) + 9;
        });

        const fullGaps = Math.max(0, sectionCount - 1) * 10;
        const fullWidth = Math.ceil(padX + leftW + centerW + rightW + fullGaps + 4);

        const compactPadX = 12;
        const compactGaps = Math.max(0, sectionCount - 1) * 6;
        const compactCenterW = Math.max(0, centerW - mgrLabelW);
        const compactWidth = Math.max(
          140,
          Math.ceil(compactPadX + Math.max(0, leftW + rightW - 10) + compactCenterW + compactGaps + 6)
        );

        const tightPadX = 8;
        const tightGaps = Math.max(0, sectionCount - 1) * 4;
        const tightCenterW = Math.max(0, compactCenterW - dockLabelsSavingsW);
        const tightWidth = Math.min(
          compactWidth,
          Math.max(
            120,
            Math.ceil(
              tightPadX +
                Math.max(0, leftW + rightW - unitLabelsW - 14) +
                tightCenterW +
                tightGaps +
                8
            )
          )
        );

        barMetricsRef.current = { fullWidth, compactWidth, tightWidth };
        barEl.dataset.usageFullW = String(fullWidth);
        barEl.dataset.usageCompactW = String(compactWidth);
        barEl.dataset.usageTightW = String(tightWidth);

        if (prevMeasure === undefined) delete barEl.dataset.usageMeasure;
        else barEl.dataset.usageMeasure = prevMeasure;
      }

      const nextTier = pickUsageBarTier(availWidth, barMetricsRef.current, barTierRef.current);
      if (nextTier !== barTierRef.current) {
        barTierRef.current = nextTier;
        setBarTier(nextTier);
      }
    };

    measureAndApply(true);

    let roRaf = 0;
    let lastObservedWidth = Math.round(barEl.clientWidth);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        const w = Math.round(barEl.clientWidth);
        if (w === lastObservedWidth) return;
        lastObservedWidth = w;
        if (roRaf) window.cancelAnimationFrame(roRaf);
        roRaf = window.requestAnimationFrame(() => {
          roRaf = 0;
          measureAndApply(false);
        });
      });
      ro.observe(barEl);
    }

    let mo: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined") {
      mo = new MutationObserver(() => measureAndApply(true));
      mo.observe(barEl, { childList: true, subtree: true, characterData: true });
    }

    let cancelled = false;
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!cancelled) measureAndApply(true);
      });
    }

    return () => {
      cancelled = true;
      if (roRaf) window.cancelAnimationFrame(roRaf);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [barContentKey]);

  const renderFooterVisSection = () => {
    const footerItems = [
      { key: "speed", label: pick("速度 / 消耗", "Speed / Tokens"), Icon: Gauge },
      { key: "cache", label: pick("缓存命中", "Cache"), Icon: Grid3X3 },
      { key: "pluginDock", label: pick("插件小窗", "Plugin Dock"), Icon: SlidersHorizontal },
      { key: "quota", label: pick("模型额度", "Quotas"), Icon: CircleDot },
      { key: "context", label: pick("上下文窗口", "Context"), Icon: PieChart },
    ] as const;
    const enabledCount = footerItems.filter(({ key }) => footerBar[key] !== false).length;

    return (
      <>
        <div className="ade-usage-divider is-footer-vis" />
        <div className="ade-footer-vis-sec">
          <div className="ade-footer-vis-head">
            <button
              type="button"
              className={`ade-footer-vis-toggle ${footerVisExpanded ? "is-open" : ""}`}
              data-testid="usage-footer-vis-toggle"
              aria-expanded={footerVisExpanded}
              onClick={() => setFooterVisExpanded((v) => !v)}
            >
              <span className="ade-footer-vis-toggle-left">
                <ChevronRight size={12} className="ade-footer-vis-chevron" aria-hidden="true" />
                <span>{pick("底栏显示项", "Footer Items")}</span>
              </span>
              <span className="ade-footer-vis-count">{enabledCount}/{footerItems.length}</span>
            </button>
            {footerVisExpanded && (
              <button
                type="button"
                className="ade-usage-text-btn"
                data-testid="usage-hide-footer-bar-btn"
                onClick={() => toggleFooterItem("visible", false)}
              >
                {pick("隐藏底栏", "Hide Bar")}
              </button>
            )}
          </div>
          {footerVisExpanded && (
            <div className="ade-footer-vis-list" role="group" aria-label={pick("底栏显示项", "Footer Items")}>
              {footerItems.map(({ key, label, Icon }) => {
                const active = footerBar[key] !== false;
                return (
                  <button
                    key={key}
                    type="button"
                    role="switch"
                    aria-checked={active}
                    data-testid={`usage-footer-vis-row-${key}`}
                    className={`ade-footer-vis-row ${active ? "is-active" : ""}`}
                    onClick={() => toggleFooterItem(key)}
                  >
                    <span className="ade-footer-vis-row-left">
                      <Icon size={12.5} className="ade-footer-vis-row-ico" aria-hidden="true" />
                      <span>{label}</span>
                    </span>
                    <span className={`ade-footer-vis-switch ${active ? "is-on" : ""}`} aria-hidden="true">
                      <span className="ade-footer-vis-switch-thumb" />
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </>
    );
  };

  if (!barVisible) {
    return null;
  }

  return (
    <div className="ade-usage-bar" ref={rootRef} data-usage-tier={barTier}>
      {showLeft && (
        <div className="ade-usage-bar-left">
          {showSpeed && (
            <button
              type="button"
              className={`ade-usage-metric-btn ${
                metricMode === "speed" && isStreaming && effectiveTokPerSec ? "is-streaming" : ""
              }`}
              data-testid="usage-metric-toggle"
              data-metric-mode={metricMode}
              onClick={() =>
                setUsageMetricMode(metricMode === "speed" ? "total_tokens" : "speed")
              }
              title={
                metricMode === "speed"
                  ? pick(
                      `解码速度：${speedText}（纯模型生成吞吐，已扣除首字等待与工具耗时${
                        metrics.lastTurnOutputTokens
                          ? `；本轮生成 ${formatTokens(metrics.lastTurnOutputTokens)}${
                              metrics.lastTurnThoughtTokens
                                ? `，含思考 ${formatTokens(metrics.lastTurnThoughtTokens)}`
                                : ""
                            }`
                          : ""
                      }；窗口总消耗 ${formatTokens(metrics.cumulativeTokens)} tok）· 点击切换为窗口总消耗`,
                      `Decode speed: ${speedText} (model generation throughput excluding TTFT & tool waits${
                        metrics.lastTurnOutputTokens
                          ? `; last turn ${formatTokens(metrics.lastTurnOutputTokens)}${
                              metrics.lastTurnThoughtTokens
                                ? ` incl. ${formatTokens(metrics.lastTurnThoughtTokens)} thought`
                                : ""
                            }`
                          : ""
                      }; session total ${formatTokens(metrics.cumulativeTokens)} tok) · Click to show total tokens`
                    )
                  : pick(
                      `窗口总消耗：${formatTokens(metrics.cumulativeTokens)} tok（解码速度 ${speedText}）· 点击切换为解码速度 (t/s)`,
                      `Session total: ${formatTokens(metrics.cumulativeTokens)} tok (decode speed ${speedText}) · Click to show speed (t/s)`
                    )
              }
            >
              {metricMode === "speed" ? (
                <>
                  <Gauge size={12} />
                  <span className="ade-usage-pill-text">{speedText}</span>
                </>
              ) : (
                <>
                  <Sigma size={12} />
                  <span className="ade-usage-pill-text">
                    <span className="ade-usage-unit">{pick("总消耗 ", "Total ")}</span>
                    <span>{formatTokens(metrics.cumulativeTokens)}</span>
                  </span>
                </>
              )}
            </button>
          )}

          {showCache && displayCacheHitPct !== null && cacheTone && (
            <button
              type="button"
              className={`ade-usage-cache-pill tone-${cacheTone}${cachePulse ? " is-hit-pulse" : ""}`}
              data-testid="usage-cache-pill"
              data-cache-tone={cacheTone}
              onClick={() => setOpenPanel((cur) => (cur === "context" ? null : "context"))}
              title={
                cacheWarmupKind === "early_miss"
                  ? pick(
                      `隐式缓存预热中（会话尚未命中）· ${cacheStatusHint} · 点击查看上下文与缓存明细`,
                      `Implicit cache warming up (no hits yet) · ${cacheStatusHint} · Click for details`
                    )
                  : isCacheWarmup
                    ? pick(
                        `首轮前缀缓存预热（已写入基线 ${formatTokens(scopedFreshInput)} tok）· ${cacheStatusHint} · 点击查看上下文与缓存明细`,
                        `Prefix cache warmup (baseline ${formatTokens(scopedFreshInput)} tok) · ${cacheStatusHint} · Click for details`
                      )
                    : pick(
                        `${displayCacheScopeLabel}缓存命中率 ${displayCacheHitPct}%${
                        metrics.cacheHitPct !== null && displayCacheScope !== "session"
                          ? `（会话累计 ${metrics.cacheHitPct}%）`
                          : ""
                      }${
                        subRollup && subRollup.subAvgCacheHitPct !== null
                          ? ` · 含 ${subRollup.subagentCount} 个子智能体均命中 ${subRollup.subAvgCacheHitPct}%`
                          : ""
                      } · ${cacheStatusHint} · 命中 ${formatTokens(scopedCacheRead)} / 新增 ${formatTokens(scopedFreshInput)} · 点击查看上下文与缓存明细`,
                      `${displayCacheScopeLabel} cache hit ${displayCacheHitPct}%${
                        metrics.cacheHitPct !== null && displayCacheScope !== "session"
                          ? ` (session ${metrics.cacheHitPct}%)`
                          : ""
                      }${
                        subRollup && subRollup.subAvgCacheHitPct !== null
                          ? ` · ${subRollup.subagentCount} subagents avg ${subRollup.subAvgCacheHitPct}%`
                          : ""
                      } · ${cacheStatusHint} · Read ${formatTokens(scopedCacheRead)} / New ${formatTokens(scopedFreshInput)} · Click for details`
                    )
              }
            >
              <CacheIndicator tone={cacheTone} percent={displayCacheHitPct} variant="lattice" size={15} />
              <span className="ade-usage-pill-text">
                <span className="ade-usage-unit">{pick("缓存 ", "Cache ")}</span>
                <span className="ade-usage-cache-val">
                  {isCacheWarmup ? pick("预热", "Warm") : `${Math.round(displayCacheHitPct)}%`}
                </span>
              </span>
            </button>
          )}
        </div>
      )}

      {showCenter && <div className="ade-usage-bar-center">{centerSlot}</div>}

      {showRight && (
      <div className="ade-usage-bar-right">
        {showQuota && (() => {
          const hasData = Boolean(displayedQuota);
          const quotaPrefix = displayedQuota
            ? displayedQuota.kind === "balance"
              ? pick("余额 ", "Bal ")
              : pick("额度 ", "Quota ")
            : pick("额度 · ", "Quota · ");
          const quotaValue = displayedQuota ? displayedQuota.valueText : pick("配置", "Setup");
          const quotaTone: QuotaOrbTone = displayedQuota ? displayedQuota.tone : "idle";
          const quotaPercent = displayedQuota ? displayedQuota.percent : 30;
          const activeSourceDesc = displayedQuota
            ? `${displayedQuota.group.label} · ${displayedQuota.bucket.label}: ${displayedQuota.valueText}${
                displayedQuota.isPinned
                  ? pick("（已固定）", " (Pinned)")
                  : pick("（自动匹配）", " (Auto)")
              }`
            : "";

          return (
            <button
              type="button"
              className={`ade-usage-quota-pill tone-${quotaTone} ${openPanel === "quota" ? "open" : ""}`}
              data-testid="usage-quota-pill"
              data-quota-tone={quotaTone}
              data-quota-key={displayedQuota?.key || ""}
              aria-expanded={openPanel === "quota"}
              onClick={() =>
                hasData
                  ? setOpenPanel((cur) => (cur === "quota" ? null : "quota"))
                  : setConfigOpen(true)
              }
              title={
                hasData
                  ? pick(
                      `${activeSourceDesc} · 点击查看全部额度并选择底栏显示项`,
                      `${activeSourceDesc} · Click to inspect quotas or pin a bucket to the footer`
                    )
                  : pick("配置 AGY / DeepSeek / 自定义额度数据源", "Configure AGY / DeepSeek / custom quota sources")
              }
            >
              <MiniLiquidPool percent={quotaPercent} size={18} tone={quotaTone} />
              <span className="ade-usage-pill-text">
                {quotaPrefix && <span className="ade-usage-unit">{quotaPrefix}</span>}
                <span>{quotaValue}</span>
              </span>
            </button>
          );
        })()}

        {showContext && (
          <button
            type="button"
            className={`ade-usage-ring-btn ${openPanel === "context" ? "open" : ""}${
              isCompactingAny ? " is-compacting" : ""
            }`}
            data-testid="usage-context-ring-btn"
            aria-expanded={openPanel === "context"}
            onClick={() => setOpenPanel((cur) => (cur === "context" ? null : "context"))}
            title={
              isCompactingAny
                ? pick("正在压缩上下文…", "Compacting context…")
                : pick(
                    `上下文窗口${
                      metrics.ctx.provenanceLabel ? `（${metrics.ctx.provenanceLabel}）` : ""
                    }：${formatTokens(metrics.totalUsed)}${
                      metrics.contextSize !== null ? ` / ${formatTokens(metrics.contextSize)}` : ""
                    } · 点击查看明细与提示词缓存`,
                    `Context Window${
                      metrics.ctx.provenanceLabel ? ` (${metrics.ctx.provenanceLabel})` : ""
                    }: ${formatTokens(metrics.totalUsed)}${
                      metrics.contextSize !== null ? ` / ${formatTokens(metrics.contextSize)}` : ""
                    } · Click for context & prompt cache details`
                  )
            }
          >
            <MiniRing
              percent={metrics.usedPct ?? 0}
              size={15}
              strokeWidth={2.2}
              tone={contextTone}
            />
            <span className="ade-usage-ring-pct">
              {isCompactingAny
                ? pick("压缩中", "Compacting")
                : metrics.usedPct !== null
                  ? `${metrics.usedPct}%`
                  : formatTokens(metrics.totalUsed)}
            </span>
          </button>
        )}
      </div>
      )}

      {openPanel === "context" &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={panelPopoverRef}
            popover="manual"
            className="ade-usage-popover is-above"
            data-testid="usage-context-popover"
            role="dialog"
            aria-label={pick("上下文窗口与提示词缓存", "Context Window & Prompt Cache")}
            style={{ bottom: popoverCoords.bottom, right: popoverCoords.right }}
          >
          {/* Section 1: Context Window */}
          <div className="ade-usage-sec">
            <div className="ade-usage-sec-head">
              <div className="ade-usage-sec-title-group">
                <span>{pick("上下文窗口", "Context Window")}</span>
                {metrics.ctx.provenanceLabel && (
                  <span
                    className={`ade-ctx-source-pill ${
                      metrics.ctx.justCompacted ? "is-compacted" : "is-estimated"
                    }`}
                    data-testid="usage-context-source-pill"
                    data-source={metrics.ctx.usedSource}
                    title={metrics.ctx.provenanceTooltip || undefined}
                  >
                    {metrics.ctx.provenanceLabel}
                  </span>
                )}
              </div>
              <div className="ade-usage-sec-actions">
                {canCompact && onCompactSession && (
                  <button
                    type="button"
                    className={`ade-usage-text-btn${
                      metrics.ctx.tone === "danger"
                        ? " is-tone-danger"
                        : metrics.ctx.tone === "warn"
                          ? " is-tone-warn"
                          : ""
                    }`}
                    data-testid="usage-compact-btn"
                    disabled={isCompactingAny || isStreaming}
                    title={
                      nativeCompactSupported
                        ? pick(
                            "优先调用底层引擎原生 /compact（保留原生会话状态与工具缓存）",
                            "Run engine-native /compact (preserves session state and tool cache)"
                          )
                        : pick(
                            "由当前热缓存模型提炼结构化交接摘要并重开干净会话（离线时自动退回本地规则压实）",
                            "Distill a structured handoff summary via the warm-cache model and open a clean session (falls back locally if offline)"
                          )
                    }
                    onClick={() => {
                      void onCompactSession("auto");
                      setOpenPanel(null);
                    }}
                  >
                    <Minimize2 size={11.5} />
                    <span>
                      {isCompactingAny
                        ? compactionStage === "summarizing"
                          ? pick("提炼摘要中…", "Summarizing…")
                          : pick("压缩中…", "Compacting…")
                        : nativeCompactSupported
                          ? pick("原生 /compact", "Native /compact")
                          : pick("高保真压缩", "Smart Compact")}
                    </span>
                  </button>
                )}
              </div>
            </div>

            {isCompactingAny && (
              <div className="ade-ctx-compacting-row" data-testid="usage-compacting-banner">
                <RefreshCw size={11.5} className="spin" />
                <span>
                  {compactionStage === "summarizing"
                    ? pick(
                        "正在由当前热缓存模型提炼高保真交接摘要…",
                        "Distilling high-fidelity handoff summary from warm session…"
                      )
                    : compactionStage === "rebuilding"
                      ? pick(
                          "正在保存交接摘要并无缝重建干净会话…",
                          "Saving handoff summary and opening a clean session…"
                        )
                      : pick(
                          "引擎正在压缩上下文，完成后将自动刷新占用…",
                          "Engine is compacting context — usage will refresh automatically…"
                        )}
                </span>
              </div>
            )}

            <div className="ade-ctx-summary">
              <strong
                className={`ade-ctx-pct${
                  metrics.ctx.tone !== "default" ? ` tone-${metrics.ctx.tone}` : ""
                }`}
              >
                {metrics.ctx.justCompacted
                  ? pick("已压缩 · 待更新", "Compacted · Pending")
                  : metrics.usedPct !== null
                    ? pick(`已用 ${metrics.usedPct}%`, `${metrics.usedPct}% used`)
                    : pick(`已用 ${formatTokens(metrics.totalUsed)}`, `${formatTokens(metrics.totalUsed)} used`)}
              </strong>
              <span
                className="ade-ctx-ratio"
                title={
                  metrics.ctx.sizeSource === "inferred"
                    ? pick(
                        "总窗口容量按当前模型规格推算",
                        "Window size inferred from model spec"
                      )
                    : undefined
                }
              >
                {metrics.contextSize !== null
                  ? `${formatTokens(metrics.totalUsed)} / ${formatTokens(metrics.contextSize)}`
                  : pick("模型窗口未知", "Window unknown")}
              </span>
            </div>

            {metrics.contextSize !== null && (
              <div className="ade-ctx-bar-wrap">
                <div className="ade-ctx-bar" aria-hidden="true">
                  {metrics.ctx.hasRealBreakdown ? (
                    <>
                      <div
                        className="ade-ctx-seg instr"
                        style={{
                          width: `${Math.max(
                            metrics.ctx.instrPct,
                            (metrics.ctx.instrTokens || 0) > 0 ? 2 : 0
                          )}%`,
                        }}
                      />
                      <div
                        className="ade-ctx-seg conv"
                        style={{
                          width: `${Math.max(
                            metrics.ctx.convPct,
                            (metrics.ctx.convTokens || 0) > 0 ? 2 : 0
                          )}%`,
                        }}
                      />
                    </>
                  ) : (
                    <div
                      className={`ade-ctx-seg used tone-${metrics.ctx.tone}`}
                      style={{
                        width: `${Math.max(
                          metrics.ctx.usedBarPct,
                          metrics.totalUsed > 0 ? 2 : 0
                        )}%`,
                      }}
                    />
                  )}
                </div>
                {metrics.ctx.autoCompactPct !== null && metrics.ctx.autoCompactThreshold !== null && (
                  <span
                    className="ade-ctx-threshold-tick"
                    data-testid="usage-autocompact-tick"
                    style={{ left: `${metrics.ctx.autoCompactPct}%` }}
                    title={pick(
                      `自动压缩警戒线：约 ${formatTokens(metrics.ctx.autoCompactThreshold)} tokens（${
                        metrics.ctx.autoCompactSource === "engine" ? "引擎声明" : "引擎参考值"
                      }）`,
                      `Auto-compact threshold: ~${formatTokens(metrics.ctx.autoCompactThreshold)} tokens (${
                        metrics.ctx.autoCompactSource === "engine" ? "engine" : "reference"
                      })`
                    )}
                  />
                )}
              </div>
            )}

            {metrics.ctx.autoCompactThreshold !== null && (
              <div
                className={`ade-ctx-threshold-note${
                  metrics.ctx.tone !== "default" ? ` tone-${metrics.ctx.tone}` : ""
                }`}
                data-testid="usage-autocompact-note"
              >
                <span>
                  {pick(
                    `自动压缩警戒线约 ${formatTokens(metrics.ctx.autoCompactThreshold)}（${
                      metrics.ctx.autoCompactSource === "engine" ? "引擎声明" : "引擎参考"
                    }）`,
                    `Auto-compact threshold ~${formatTokens(metrics.ctx.autoCompactThreshold)} (${
                      metrics.ctx.autoCompactSource === "engine" ? "engine" : "reference"
                    })`
                  )}
                </span>
              </div>
            )}

            <div className="ade-ctx-legend">
              {metrics.ctx.hasRealBreakdown ? (
                <>
                  <div className="ade-ctx-legend-row">
                    <span className="ade-ctx-dot instr" />
                    <span className="ade-ctx-legend-label">{pick("系统指令与工具", "Instructions & Tools")}</span>
                    <span className="ade-ctx-legend-val">{formatTokens(metrics.ctx.instrTokens)}</span>
                  </div>
                  <div className="ade-ctx-legend-row">
                    <span className="ade-ctx-dot conv" />
                    <span className="ade-ctx-legend-label">{pick("对话内容", "Conversation")}</span>
                    <span className="ade-ctx-legend-val">{formatTokens(metrics.ctx.convTokens)}</span>
                  </div>
                </>
              ) : (
                <div className="ade-ctx-legend-row" data-testid="usage-legend-used">
                  <span className={`ade-ctx-dot used tone-${metrics.ctx.tone}`} />
                  <span className="ade-ctx-legend-label">{pick("当前占用", "Used")}</span>
                  <span className="ade-ctx-legend-val">
                    {metrics.ctx.justCompacted ? pick("待下轮更新", "Pending next turn") : formatTokens(metrics.totalUsed)}
                  </span>
                </div>
              )}
              {metrics.freeTokens !== null && (
                <div className="ade-ctx-legend-row" data-testid="usage-legend-free">
                  <span className="ade-ctx-dot free" />
                  <span className="ade-ctx-legend-label">{pick("剩余空间", "Remaining")}</span>
                  <span className="ade-ctx-legend-val">{formatTokens(metrics.freeTokens)}</span>
                </div>
              )}
              {metrics.ctx.autoCompactThreshold !== null && (
                <div className="ade-ctx-legend-row">
                  <span className="ade-ctx-dot threshold" />
                  <span className="ade-ctx-legend-label">{pick("距自动压缩线", "To auto-compact")}</span>
                  <span className="ade-ctx-legend-val">
                    {metrics.totalUsed >= metrics.ctx.autoCompactThreshold
                      ? pick("已触达", "Reached")
                      : formatTokens(metrics.ctx.autoCompactThreshold - metrics.totalUsed)}
                  </span>
                </div>
              )}
              {metrics.outputTokens !== null && (
                <div className="ade-ctx-legend-row">
                  <span className="ade-ctx-dot conv" />
                  <span className="ade-ctx-legend-label">
                    {metrics.thoughtTokens
                      ? metrics.thoughtIncludedInOutput
                        ? pick("累计输出（含思考）", "Output (incl. thought)")
                        : pick("累计输出 / 思考", "Output / Thought")
                      : pick("累计输出", "Output")}
                  </span>
                  <span className="ade-ctx-legend-val">
                    {metrics.thoughtTokens
                      ? metrics.thoughtIncludedInOutput
                        ? pick(
                            `${formatTokens(metrics.outputTokens)}（思考 ${formatTokens(metrics.thoughtTokens)}）`,
                            `${formatTokens(metrics.outputTokens)} (${formatTokens(metrics.thoughtTokens)} thought)`
                          )
                        : `${formatTokens(metrics.outputTokens)} + ${formatTokens(metrics.thoughtTokens)}`
                      : formatTokens(metrics.outputTokens)}
                  </span>
                </div>
              )}
            </div>

            {metrics.ctx.compactionCount > 0 && (
              <div className="ade-ctx-history-row" data-testid="usage-compaction-history">
                <span>
                  {pick(
                    `本会话已压缩 ${metrics.ctx.compactionCount} 次${
                      metrics.ctx.lastCompactedSource === "native_acp"
                        ? "（原生压缩）"
                        : metrics.ctx.lastCompactedSource === "detected_drop"
                          ? "（检测到自动压缩）"
                          : metrics.ctx.lastCompactedSource === "handoff"
                            ? "（高保真交接）"
                            : metrics.ctx.lastCompactedSource === "rebuild"
                              ? "（本地规则压实）"
                              : ""
                    }`,
                    `Compacted ${metrics.ctx.compactionCount}×${
                      metrics.ctx.lastCompactedSource === "native_acp"
                        ? " (native)"
                        : metrics.ctx.lastCompactedSource === "detected_drop"
                          ? " (auto-compacted)"
                          : metrics.ctx.lastCompactedSource === "handoff"
                            ? " (handoff)"
                            : metrics.ctx.lastCompactedSource === "rebuild"
                              ? " (local rebuild)"
                              : ""
                    }`
                  )}
                </span>
                {metrics.ctx.lastCompactedBefore !== null && (
                  <span className="ade-ctx-history-span">
                    {formatTokens(metrics.ctx.lastCompactedBefore)} →{" "}
                    {metrics.ctx.lastCompactedAfter !== null
                      ? formatTokens(metrics.ctx.lastCompactedAfter)
                      : pick("待更新", "Pending")}
                  </span>
                )}
              </div>
            )}

            {canCompact && onCompactSession && (
              <div className="ade-ctx-rebuild-row">
                <span className="ade-ctx-rebuild-hint">
                  {nativeCompactSupported
                    ? pick("也可由模型提炼摘要并重开干净会话", "Or distill a handoff into a clean session")
                    : pick("需零等待瞬时压缩？", "Need instant zero-LLM compaction?")}
                </span>
                <button
                  type="button"
                  className="ade-ctx-rebuild-btn"
                  data-testid="usage-compact-rebuild-btn"
                  disabled={isCompactingAny || isStreaming}
                  onClick={() => {
                    void onCompactSession(nativeCompactSupported ? "handoff" : "rebuild");
                    setOpenPanel(null);
                  }}
                >
                  {nativeCompactSupported
                    ? pick("高保真交接重开", "Handoff Rebuild")
                    : pick("快速本地压实", "Fast Local Rebuild")}
                </button>
              </div>
            )}

            <div className="ade-usage-mode-strip">
              <div className="ade-usage-mode-stats">
                <span>{pick(`总消耗 ${formatTokens(metrics.cumulativeTokens)}`, `Total ${formatTokens(metrics.cumulativeTokens)}`)}</span>
                <span className="ade-usage-mode-sep">·</span>
                <span>{pick(`速度 ${speedText}`, `Speed ${speedText}`)}</span>
              </div>
              <div className="ade-usage-mode-switch" role="radiogroup" aria-label={pick("底栏令牌指标显示", "Footer metric display")}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={metricMode === "speed"}
                  className={metricMode === "speed" ? "active" : ""}
                  onClick={() => setUsageMetricMode("speed")}
                >
                  {pick("速度 t/s", "Speed t/s")}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={metricMode === "total_tokens"}
                  className={metricMode === "total_tokens" ? "active" : ""}
                  onClick={() => setUsageMetricMode("total_tokens")}
                >
                  {pick("窗口总消耗", "Total Tokens")}
                </button>
              </div>
            </div>
          </div>

          <div className="ade-usage-divider" />

          {/* Section 1.5: Prompt Cache Hit Rate */}
          <div className="ade-usage-sec">
            <div className="ade-usage-sec-head">
              <span>{pick("提示词缓存", "Prompt Cache")}</span>
              {displayCacheScope && displayCacheScope !== "session" && metrics.cacheHitPct !== null && (
                <span className="ade-usage-est-tag">
                  {pick(`会话累计 ${metrics.cacheHitPct}%`, `Session ${metrics.cacheHitPct}%`)}
                </span>
              )}
            </div>

            {displayCacheHitPct !== null ? (
              <>
                <div className="ade-ctx-summary">
                  <strong className={`ade-ctx-pct cache-tone-${cacheTone || "good"}`}>
                    {cacheWarmupKind === "early_miss"
                      ? pick("预热中（尚未命中）", "Warming up (no hits yet)")
                      : cacheWarmupKind === "first_step"
                        ? pick("首轮预热", "First-turn Warmup")
                        : pick(`命中率 ${displayCacheHitPct}%`, `${displayCacheHitPct}% hit`)}
                  </strong>
                  <span className="ade-ctx-ratio">
                    {pick(
                      `${displayCacheScopeLabel} · ${formatTokens(scopedCacheRead)} 命中 · ${formatTokens(scopedFreshInput)} 新增`,
                      `${displayCacheScopeLabel} · ${formatTokens(scopedCacheRead)} hit · ${formatTokens(scopedFreshInput)} new`
                    )}
                  </span>
                </div>
                <div className="ade-ctx-bar" aria-hidden="true">
                  <div
                    className={`ade-ctx-seg cache tone-${cacheTone || "good"}`}
                    style={{
                      width: `${Math.max(displayCacheHitPct, displayCacheHitPct > 0 ? 2 : 0)}%`,
                    }}
                  />
                </div>
                <div className="ade-ctx-legend">
                  <div className="ade-ctx-legend-row">
                    <span className={`ade-ctx-dot cache tone-${cacheTone || "good"}`} />
                    <span className="ade-ctx-legend-label">
                      {pick(`缓存命中（${displayCacheScopeLabel}）`, `Cache Read (${displayCacheScopeLabel})`)}
                    </span>
                    <span className="ade-ctx-legend-val">{formatTokens(scopedCacheRead)}</span>
                  </div>
                  <div className="ade-ctx-legend-row">
                    <span className="ade-ctx-dot conv" />
                    <span className="ade-ctx-legend-label">
                      {pick(`新增未缓存（${displayCacheScopeLabel}）`, `Uncached Input (${displayCacheScopeLabel})`)}
                    </span>
                    <span className="ade-ctx-legend-val">{formatTokens(scopedFreshInput)}</span>
                  </div>
                  {typeof scopedCacheWrite === "number" && scopedCacheWrite > 0 && (
                    <div className="ade-ctx-legend-row">
                      <span className="ade-ctx-dot instr" />
                      <span className="ade-ctx-legend-label">
                        {pick(`缓存写入（${displayCacheScopeLabel}）`, `Cache Write (${displayCacheScopeLabel})`)}
                      </span>
                      <span className="ade-ctx-legend-val">{formatTokens(scopedCacheWrite)}</span>
                    </div>
                  )}
                  {displayCacheScope !== "session" && metrics.cacheHitPct !== null && (
                    <div className="ade-ctx-legend-row">
                      <span className="ade-ctx-dot free" />
                      <span className="ade-ctx-legend-label">
                        {pick(`会话累计（${metrics.cacheHitPct}%）`, `Session Total (${metrics.cacheHitPct}%)`)}
                      </span>
                      <span className="ade-ctx-legend-val">
                        {formatTokens(metrics.cacheReadTokens)} / {formatTokens(metrics.totalInputTokens)}
                      </span>
                    </div>
                  )}
                </div>
                {(isCacheWarmup || isSingleStepMiss || cacheTone === "low") && (
                  <div
                    className={`ade-ctx-threshold-note${cacheTone === "low" ? " tone-danger" : ""}`}
                    data-testid="usage-cache-diagnostic-note"
                  >
                    <span>{cacheStatusHint}</span>
                  </div>
                )}
              </>
            ) : (
              <div className="ade-cache-empty-note">
                {pick(
                  "当前 ACP 引擎本会话尚未上报缓存命中字段（发完首轮后若引擎支持会自动显示）。",
                  "This ACP engine hasn't reported prompt cache metrics yet (appears automatically once reported)."
                )}
              </div>
            )}

            {subRollup && (
              <div className="ade-usage-rollup" data-testid="usage-subagent-rollup">
                <div className="ade-usage-rollup-head">
                  <span className="ade-usage-rollup-title">
                    {pick(
                      `子智能体归集（${subRollup.subagentCount}）${subRollup.runningCount > 0 ? ` · ${subRollup.runningCount} 运行中` : ""}`,
                      `Subagents (${subRollup.subagentCount})${subRollup.runningCount > 0 ? ` · ${subRollup.runningCount} active` : ""}`
                    )}
                  </span>
                  {subRollup.subAvgCacheHitPct !== null && subAvgTone && (
                    <span className={`ade-usage-rollup-hit mono tone-${subAvgTone}`}>
                      <CacheIndicator tone={subAvgTone} variant="dot" />
                      <span>{pick(`均命中 ${subRollup.subAvgCacheHitPct}%`, `Avg ${subRollup.subAvgCacheHitPct}%`)}</span>
                    </span>
                  )}
                </div>
                <div className="ade-usage-rollup-meta mono">
                  <span>{pick(`子会话消耗 ${formatTokens(subRollup.subTotalTokens)}`, `Subagents ${formatTokens(subRollup.subTotalTokens)}`)}</span>
                  <span className="ade-usage-mode-sep">·</span>
                  <span>
                    {pick(`父+子合计 ${formatTokens(subRollup.combinedTotalTokens)}`, `Combined ${formatTokens(subRollup.combinedTotalTokens)}`)}
                    {subRollup.combinedCacheHitPct !== null && combinedCacheTone ? (
                      <>
                        {" "}
                        ({pick("综合", "overall")}{" "}
                        <strong className={`ade-usage-rollup-comb tone-${combinedCacheTone}`}>
                          {subRollup.combinedCacheHitPct}%
                        </strong>
                        )
                      </>
                    ) : null}
                  </span>
                </div>
              </div>
            )}
          </div>
          {renderFooterVisSection()}
        </div>,
          document.body
        )}

      {openPanel === "quota" &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={panelPopoverRef}
            popover="manual"
            className="ade-usage-popover is-above"
            data-testid="usage-quota-popover"
            role="dialog"
            aria-label={pick("模型额度与余额统计", "Model Quotas & Balances")}
            style={{ bottom: popoverCoords.bottom, right: popoverCoords.right }}
          >
          {/* Usage Quotas */}
          <div className="ade-usage-sec">
            <div className="ade-usage-sec-head">
              <span>{pick("模型额度与余额", "Usage Quotas & Balance")}</span>
              <div className="ade-usage-sec-actions">
                <button
                  type="button"
                  className="ade-usage-icon-btn"
                  onClick={() => void loadQuotas(true)}
                  disabled={loadingQuotas}
                  title={pick("刷新额度统计", "Refresh quotas")}
                >
                  <RefreshCw size={12} className={loadingQuotas ? "spin" : ""} />
                </button>
                <button
                  type="button"
                  className="ade-usage-text-btn"
                  onClick={() => setConfigOpen(true)}
                  title={pick("配置自定义用量 / 额度统计数据源", "Configure custom usage & quota sources")}
                >
                  <Settings2 size={12} />
                  <span>{pick("自定义源", "Sources")}</span>
                </button>
              </div>
            </div>

            {groups.length === 0 ? (
              <div className="ade-quota-empty">
                <p>
                  {pick(
                    "尚未接入外部模型额度源（如 AGY / Gemini / Claude / GPT）。",
                    "No external quota sources connected yet (e.g., AGY / Gemini / Claude / GPT)."
                  )}
                </p>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => setConfigOpen(true)}
                >
                  <Plus size={12} />
                  <span>{pick("添加自定义额度源 / 查看推送接口", "Add Quota Source / Push API")}</span>
                </button>
              </div>
            ) : (
              <>
              <div className="ade-quota-mode-bar" data-testid="quota-display-mode-bar">
                <span className="ade-quota-mode-hint">
                  {displayedQuota?.isPinned
                    ? pick(
                        `底栏固定：${displayedQuota.group.label} · ${displayedQuota.bucket.label}`,
                        `Footer pinned: ${displayedQuota.group.label} · ${displayedQuota.bucket.label}`
                      )
                    : pick("点击任意项可固定到底栏显示", "Click any item to pin to footer")}
                </span>
                {displayedQuota?.isPinned && (
                  <button
                    type="button"
                    className="ade-usage-text-btn"
                    data-testid="quota-reset-auto-btn"
                    onClick={() => setPinnedQuota("")}
                  >
                    {pick("恢复自动", "Auto")}
                  </button>
                )}
              </div>
              <div className="ade-quota-groups">
                {groups.map((grp) => (
                  <div className="ade-quota-group" key={`${grp.provider_id}:${grp.group_id}`}>
                    <div className="ade-quota-group-title">{grp.label}</div>
                    {grp.error ? (
                      <div className="ade-quota-err">{grp.error}</div>
                    ) : (
                      grp.buckets.map((b: QuotaBucket) => {
                        const pct =
                          typeof b.left_percent === "number" ? Math.round(b.left_percent) : null;
                        const tone = classifyQuotaTone(pct);
                        const rowKey = makeQuotaBucketKey(grp, b);
                        const isDisplayed = displayedQuota?.key === rowKey;
                        const isPinned = Boolean(isDisplayed && displayedQuota?.isPinned);
                        const selectable = pct !== null || Boolean(b.value_text);
                        const subText = b.sub_text
                          ? b.sub_text
                          : b.reset_in
                            ? b.reset_in === "即将重置"
                              ? pick("即将重置", "Resetting soon")
                              : pick(`${b.reset_in}后重置`, `Resets in ${b.reset_in}`)
                            : b.reset_at
                              ? pick(`重置于 ${b.reset_at}`, `Resets at ${b.reset_at}`)
                              : "";
                        const balTone = b.value_text ? classifyBalanceTone(b.used) : "default";
                        const rowContent = (
                          <>
                            <div className="ade-quota-row-left">
                              <span className="ade-quota-row-label-line">
                                <span className="ade-quota-row-label">{b.label}</span>
                                {isDisplayed && (
                                  <span
                                    className={`ade-quota-active-tag ${isPinned ? "is-pinned" : ""}`}
                                    data-testid={isPinned ? "quota-row-pinned-tag" : "quota-row-auto-tag"}
                                  >
                                    {isPinned && <Pin size={9} aria-hidden="true" />}
                                    <span>
                                      {isPinned
                                        ? pick("已固定", "Pinned")
                                        : pick("底栏", "Shown")}
                                    </span>
                                  </span>
                                )}
                              </span>
                              {subText && <span className="ade-quota-row-sub">{subText}</span>}
                            </div>
                            <div className="ade-quota-row-right">
                              {pct !== null ? (
                                <>
                                  <span className={`ade-quota-pct tone-${tone}`}>
                                    {pick(`${pct}% 剩余`, `${pct}% left`)}
                                  </span>
                                  <MiniLiquidPool percent={pct} size={18} tone={tone} />
                                </>
                              ) : b.value_text ? (
                                <span className={`ade-quota-pct mono tone-${balTone}`}>
                                  {b.value_text}
                                </span>
                              ) : b.used !== null && b.used !== undefined && b.limit ? (
                                <span className="ade-quota-pct">
                                  {formatTokens(b.used)} / {formatTokens(b.limit)} {b.unit || ""}
                                </span>
                              ) : (
                                <span className="ade-quota-pct">--</span>
                              )}
                            </div>
                          </>
                        );
                        if (!selectable) {
                          return (
                            <div className="ade-quota-row" key={b.id}>
                              {rowContent}
                            </div>
                          );
                        }
                        return (
                          <button
                            type="button"
                            key={b.id}
                            className={`ade-quota-row is-selectable ${isDisplayed ? "is-displayed" : ""} ${isPinned ? "is-pinned" : ""}`}
                            data-testid={`quota-row-${grp.group_id}-${b.id}`}
                            data-quota-tone={pct !== null ? tone : balTone}
                            aria-pressed={isPinned}
                            title={
                              isPinned
                                ? pick("点击取消固定，恢复自动匹配", "Click to unpin and return to auto-match")
                                : pick("点击固定到底栏显示", "Click to pin this item in the footer")
                            }
                            onClick={() =>
                              setPinnedQuota(
                                isPinned ? "" : rowKey,
                                `${grp.label} · ${b.label}`
                              )
                            }
                          >
                            {rowContent}
                          </button>
                        );
                      })
                    )}
                  </div>
                ))}
              </div>
              </>
            )}
          </div>
          {renderFooterVisSection()}
        </div>,
          document.body
        )}

      {/* Custom Usage / Quota Provider Configuration Modal */}
      {configOpen &&
        createPortal(
          <div
            className="modal-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget) setConfigOpen(false);
            }}
          >
            <div className="modal-card ade-quota-modal">
              <div className="modal-header">
                <span className="modal-title">{pick("自定义用量与额度统计接口", "Custom Usage & Quota Sources")}</span>
                <button
                  type="button"
                  className="ade-icon-btn"
                  onClick={() => setConfigOpen(false)}
                  aria-label={t("common.close")}
                >
                  <X size={15} />
                </button>
              </div>

              <div className="modal-body ade-quota-modal-body">
                <div className="ade-quota-section-title">
                  {pick(`已配置数据源（${providers.length}）`, `Configured Sources (${providers.length})`)}
                </div>
                {providers.length === 0 ? (
                  <div className="ade-quota-empty-inline">
                    {pick(
                      "暂无拉取型数据源。可在下方新增本地脚本 / JSON 接口，或直接通过 Webhook 推送。",
                      "No pull sources yet. Add a local command / HTTP JSON source below, or push via webhook."
                    )}
                  </div>
                ) : (
                  <div className="ade-quota-prov-list">
                    {providers.map((p) => (
                      <div className="ade-quota-prov-row" key={p.id}>
                        <div className="ade-quota-prov-info">
                          <div className="ade-quota-prov-name">
                            <strong>{p.label}</strong>
                            <span className="ade-quota-kind-tag">
                              {p.builtin ? pick("内置自动", "Built-in") : p.kind}
                            </span>
                          </div>
                          <div className="ade-quota-prov-detail">
                            {p.description
                              ? p.description
                              : p.kind === "command"
                                ? p.command
                                : p.kind === "http_json"
                                  ? p.url
                                  : pick("外部主动推送（POST /api/usage/quotas/push）", "External Push (POST /api/usage/quotas/push)")}
                          </div>
                        </div>
                        <div className="ade-quota-prov-actions">
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            disabled={testingId === p.id}
                            onClick={() => void handleTestProvider(p.id)}
                            title={pick("立即拉取测试", "Test source now")}
                          >
                            <Play size={11} />
                            <span>{testingId === p.id ? pick("测试中...", "Testing…") : pick("测试", "Test")}</span>
                          </button>
                          <button
                            type="button"
                            className="ade-icon-btn"
                            onClick={() => void handleDeleteProvider(p.id)}
                            title={pick("删除此数据源", "Delete source")}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <form className="ade-quota-form-box" onSubmit={handleSaveProvider}>
                  <div className="ade-quota-section-title">{pick("新增 / 更新数据源", "Add / Update Source")}</div>
                  <div className="ade-quota-form-grid">
                    <label className="ade-quota-field">
                      <span>{pick("数据源 ID", "Source ID")}</span>
                      <input
                        className="input"
                        value={formId}
                        onChange={(e) => setFormId(e.target.value)}
                        placeholder={pick("例如：agy-quota", "e.g., agy-quota")}
                      />
                    </label>
                    <label className="ade-quota-field">
                      <span>{pick("显示名称", "Display Name")}</span>
                      <input
                        className="input"
                        value={formLabel}
                        onChange={(e) => setFormLabel(e.target.value)}
                        placeholder={pick("例如：Gemini Models", "e.g., Gemini Models")}
                      />
                    </label>
                  </div>

                  <div className="ade-quota-field">
                    <span>{pick("接入方式", "Source Type")}</span>
                    <SelectPopover
                      size="md"
                      minMenuWidth={300}
                      ariaLabel={pick("接入方式", "Source Type")}
                      value={formKind}
                      options={[
                        { value: "command", label: pick("本地命令 / 脚本（stdout 输出标准 JSON）", "Local Command / Script (stdout JSON)") },
                        { value: "http_json", label: pick("HTTP JSON 接口（GET/POST 返回额度 JSON）", "HTTP JSON Endpoint (GET/POST quota JSON)") },
                        { value: "manual_push", label: pick("主动推送（POST /api/usage/quotas/push）", "Webhook Push (POST /api/usage/quotas/push)") },
                      ]}
                      onChange={(val) =>
                        setFormKind(val as "command" | "http_json" | "manual_push")
                      }
                    />
                  </div>

                  {formKind === "command" && (
                    <label className="ade-quota-field">
                      <span>{pick("执行命令", "Command")}</span>
                      <input
                        className="input"
                        value={formCommand}
                        onChange={(e) => setFormCommand(e.target.value)}
                        placeholder={pick("例如：python scripts/fetch_agy_quota.py", "e.g., python scripts/fetch_agy_quota.py")}
                      />
                    </label>
                  )}

                  {formKind === "http_json" && (
                    <>
                      <label className="ade-quota-field">
                        <span>{pick("接口地址", "Endpoint URL")}</span>
                        <input
                          className="input"
                          value={formUrl}
                          onChange={(e) => setFormUrl(e.target.value)}
                          placeholder={pick("输入返回额度 JSON 的本地或远程接口地址", "Enter local or remote JSON endpoint URL")}
                        />
                      </label>
                      <label className="ade-quota-field">
                        <span>{pick("JSON 字段路径（可选）", "JSON Path (optional)")}</span>
                        <input
                          className="input"
                          value={formJsonPath}
                          onChange={(e) => setFormJsonPath(e.target.value)}
                          placeholder={pick("例如：data.quotas（留空则直接解析根节点）", "e.g., data.quotas (leave blank for root)")}
                        />
                      </label>
                    </>
                  )}

                  <div className="ade-quota-form-footer">
                    <button
                      type="submit"
                      className="btn btn-primary btn-sm"
                      disabled={savingProvider}
                    >
                      <Plus size={13} />
                      <span>{savingProvider ? pick("保存中...", "Saving…") : pick("保存数据源", "Save Source")}</span>
                    </button>
                  </div>
                </form>

                <div className="ade-quota-schema-box">
                  <div className="ade-quota-schema-head">
                    <span>
                      {pick(
                        "标准 JSON 协议（适用于脚本输出 / HTTP 返回 / POST /api/usage/quotas/push）",
                        "Standard JSON Schema (for script stdout / HTTP response / POST /api/usage/quotas/push)"
                      )}
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={handleCopySchema}
                    >
                      {copiedSchema ? <Check size={11} /> : <Copy size={11} />}
                      <span>{copiedSchema ? pick("已复制", "Copied") : pick("复制示例", "Copy Example")}</span>
                    </button>
                  </div>
                  <pre className="ade-quota-schema-pre">{PUSH_SCHEMA_SNIPPET}</pre>
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};
