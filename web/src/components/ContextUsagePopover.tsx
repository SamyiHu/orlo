import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  Check,
  Copy,
  Database,
  Play,
  Plus,
  RefreshCw,
  Settings2,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { api } from "../api/client";
import { SelectPopover } from "./SelectPopover";
import type {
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
  messages: SupervisorMessage[];
  toolCallCount: number;
  isLive: boolean;
  centerSlot?: React.ReactNode;
  onShowToast?: (msg: string, kind?: "ok" | "error" | "info") => void;
}

function formatTokens(n?: number | null): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "0";
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) {
    const k = n / 1_000;
    return k >= 100 ? `${Math.round(k)}K` : `${k.toFixed(1)}K`;
  }
  return `${Math.round(n)}`;
}

function inferDefaultContextWindow(modelName?: string, providerId?: string): number {
  const key = `${modelName || ""} ${providerId || ""}`.toLowerCase();
  if (key.includes("gemini")) return 1_000_000;
  if (key.includes("claude")) return 200_000;
  if (key.includes("deepseek")) return 128_000;
  if (key.includes("gpt-5") || key.includes("gpt-4.1") || key.includes("o3") || key.includes("o4")) {
    return 200_000;
  }
  if (key.includes("qwen")) return 128_000;
  return 200_000;
}

function estimateTokensFromText(text?: string | null): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
    else other++;
  }
  return Math.ceil(cjk * 1.45 + other / 4);
}

interface MiniRingProps {
  percent: number;
  size?: number;
  strokeWidth?: number;
  tone?: "default" | "good" | "warn" | "danger";
}

function MiniRing({ percent, size = 15, strokeWidth = 2.2, tone = "default" }: MiniRingProps) {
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

function MiniLiquidPool({ percent, size = 16, tone = "good" }: MiniLiquidPoolProps) {
  const clipId = useId();
  const clamped = Math.max(0, Math.min(100, percent));
  // Keep meniscus clearly visible across 5%..96% while 0% empties and 100% fills to rim.
  const levelY =
    clamped <= 0
      ? 18.4
      : clamped >= 100
        ? 1.1
        : 17.2 - (clamped / 100) * 14.4;

  return (
    <svg
      className={`ade-liquid-pool tone-${tone}`}
      width={size}
      height={size}
      viewBox="0 0 20 20"
      aria-hidden="true"
    >
      <defs>
        <clipPath id={clipId}>
          <circle cx="10" cy="10" r="8.1" />
        </clipPath>
      </defs>
      <circle className="ade-liquid-pool-bg" cx="10" cy="10" r="8.3" />
      <g clipPath={`url(#${clipId})`}>
        <g
          className="ade-liquid-pool-level"
          style={{ transform: `translateY(${levelY.toFixed(2)}px)` }}
        >
          <path
            className="ade-liquid-wave back"
            d="M 0 0 Q 5 -1.7 10 0 T 20 0 T 30 0 T 40 0 V 22 H 0 Z"
          />
          <path
            className="ade-liquid-wave front"
            d="M 0 0 Q 5 1.6 10 0 T 20 0 T 30 0 T 40 0 V 22 H 0 Z"
          />
        </g>
      </g>
      <path
        className="ade-liquid-pool-gloss"
        d="M 5.6 6.4 A 5.8 5.8 0 0 1 9.5 4.2"
        fill="none"
        strokeWidth="1.05"
        strokeLinecap="round"
      />
      <circle className="ade-liquid-pool-rim" cx="10" cy="10" r="8.5" fill="none" strokeWidth="1.25" />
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
  messages,
  toolCallCount,
  isLive,
  centerSlot,
  onShowToast,
}) => {
  const [openPanel, setOpenPanel] = useState<"context" | "quota" | null>(null);
  const [configOpen, setConfigOpen] = useState(false);
  const [groups, setGroups] = useState<UsageQuotaGroup[]>(() => moduleQuotaCache || []);
  const [providers, setProviders] = useState<UsageQuotaProviderConfig[]>([]);
  const [loadingQuotas, setLoadingQuotas] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [copiedSchema, setCopiedSchema] = useState(false);

  // Add/Edit custom provider form state
  const [formId, setFormId] = useState("");
  const [formLabel, setFormLabel] = useState("");
  const [formKind, setFormKind] = useState<"command" | "http_json" | "manual_push">("command");
  const [formCommand, setFormCommand] = useState("");
  const [formUrl, setFormUrl] = useState("");
  const [formJsonPath, setFormJsonPath] = useState("");
  const [savingProvider, setSavingProvider] = useState(false);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const followUpTimerRef = useRef<number | null>(null);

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
    if (openPanel !== "quota") return;
    void loadQuotas(false);
  }, [openPanel, loadQuotas]);

  useEffect(() => {
    if (!configOpen) return;
    void loadProviders();
  }, [configOpen, loadProviders]);

  useEffect(() => {
    if (!openPanel && !configOpen) return;
    const onDocDown = (e: MouseEvent) => {
      if (configOpen) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest(".sp-popover")) return;
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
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

    const hasRealContext =
      typeof usage?.used === "number" &&
      usage.used > 0 &&
      typeof usage?.size === "number" &&
      usage.size > 0;

    const contextSize =
      typeof usage?.size === "number" && usage.size > 0
        ? usage.size
        : inferDefaultContextWindow(modelName, providerId);

    const estConv = messages.reduce((acc, m) => acc + estimateTokensFromText(m.content), 0);
    const estInstr = Math.min(Math.round(contextSize * 0.06), 12_000 + toolCallCount * 220);

    const totalUsed = hasRealContext
      ? (usage!.used as number)
      : Math.min(contextSize, estConv + (messages.length > 0 ? estInstr : 0));

    const instrTokens =
      typeof usage?.instructions_tokens === "number" && usage.instructions_tokens >= 0
        ? usage.instructions_tokens
        : totalUsed > 0
          ? Math.min(totalUsed, Math.max(Math.round(totalUsed * 0.08), Math.min(estInstr, totalUsed)))
          : 0;

    const convTokens =
      typeof usage?.conversation_tokens === "number" && usage.conversation_tokens >= 0
        ? usage.conversation_tokens
        : Math.max(0, totalUsed - instrTokens);

    const freeTokens = Math.max(0, contextSize - totalUsed);
    const usedPct = contextSize > 0 ? Math.min(100, Math.round((totalUsed / contextSize) * 100)) : 0;

    const cumulativeTokens =
      typeof usage?.total_tokens === "number" && usage.total_tokens > 0
        ? usage.total_tokens
        : typeof usage?.input_tokens === "number" || typeof usage?.output_tokens === "number"
          ? (usage?.input_tokens || 0) + (usage?.output_tokens || 0)
          : totalUsed;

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
    const freshInputTokens =
      typeof usage?.uncached_input_tokens === "number" && usage.uncached_input_tokens >= 0
        ? usage.uncached_input_tokens
        : typeof cacheReadTokens === "number" && typeof inputBase === "number"
          ? cacheReadTokens > inputBase
            ? inputBase
            : Math.max(0, inputBase - cacheReadTokens - (typeof cacheWriteTokens === "number" && cacheWriteTokens > 0 ? cacheWriteTokens : 0))
          : null;

    const tokPerSec =
      typeof usage?.tokens_per_sec === "number" && usage.tokens_per_sec > 0
        ? Math.round(usage.tokens_per_sec)
        : null;

    const instrPct = contextSize > 0 ? Math.min(100, (instrTokens / contextSize) * 100) : 0;
    const convPct = contextSize > 0 ? Math.min(100 - instrPct, (convTokens / contextSize) * 100) : 0;

    return {
      turns,
      steps,
      hasRealContext,
      contextSize,
      totalUsed,
      instrTokens,
      convTokens,
      freeTokens,
      usedPct,
      instrPct,
      convPct,
      cumulativeTokens,
      cacheHitPct: computedCacheHitPct,
      lastTurnCacheHitPct,
      cacheReadTokens,
      cacheWriteTokens,
      freshInputTokens,
      tokPerSec,
    };
  }, [usage, messages, toolCallCount, modelName, providerId]);

  const contextTone: MiniRingProps["tone"] =
    metrics.usedPct >= 85 ? "danger" : metrics.usedPct >= 65 ? "warn" : "default";

  const bucketTone = (left?: number | null): MiniRingProps["tone"] => {
    if (left === null || left === undefined) return "default";
    if (left <= 15) return "warn";
    if (left >= 60) return "good";
    return "default";
  };

  const handleSaveProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = formId.trim();
    if (!id) {
      onShowToast?.("请填写数据源 ID（如 agy-quota）", "error");
      return;
    }
    if (formKind === "command" && !formCommand.trim()) {
      onShowToast?.("请填写要执行的本地命令", "error");
      return;
    }
    if (formKind === "http_json" && !formUrl.trim()) {
      onShowToast?.("请填写返回 JSON 的接口地址", "error");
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
      onShowToast?.(`已保存用量数据源：${id}`, "ok");
    } catch (err: any) {
      onShowToast?.(err?.message || "保存数据源失败", "error");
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
        onShowToast?.(`探测失败：${firstErr}`, "error");
      } else {
        onShowToast?.(`探测成功，返回 ${count} 个额度分组`, "ok");
      }
      await loadQuotas(true);
    } catch (err: any) {
      onShowToast?.(err?.message || "探测失败", "error");
    } finally {
      setTestingId(null);
    }
  };

  const handleDeleteProvider = async (id: string) => {
    try {
      await api.deleteUsageProvider(id);
      await Promise.all([loadProviders(), loadQuotas(true)]);
      onShowToast?.(`已删除数据源：${id}`, "info");
    } catch (err: any) {
      onShowToast?.(err?.message || "删除失败", "error");
    }
  };

  const handleCopySchema = () => {
    void navigator.clipboard?.writeText(PUSH_SCHEMA_SNIPPET).then(() => {
      setCopiedSchema(true);
      setTimeout(() => setCopiedSchema(false), 1600);
    });
  };

  return (
    <div className="ade-usage-bar" ref={rootRef}>
      <div className="ade-usage-bar-left">
        <span className="ade-usage-metric" title="当前会话轮次与执行步数">
          <Activity size={12.5} />
          <span>
            {metrics.turns} 轮 {metrics.steps} 步
            {metrics.tokPerSec ? ` · ${metrics.tokPerSec} tok/s` : ""}
          </span>
        </span>

        <span className="ade-usage-metric" title="累计 Token 用量">
          <Database size={12.5} />
          <span>{formatTokens(metrics.cumulativeTokens)} tok</span>
        </span>

        {metrics.cacheHitPct !== null && (
          <button
            type="button"
            className={`ade-usage-cache-pill tone-${
              metrics.cacheHitPct >= 75 ? "good" : metrics.cacheHitPct >= 40 ? "mid" : "low"
            }`}
            onClick={() => setOpenPanel((cur) => (cur === "context" ? null : "context"))}
            title={`Prompt 缓存命中率 ${metrics.cacheHitPct}%（命中 ${formatTokens(
              metrics.cacheReadTokens
            )} / 新增 ${formatTokens(metrics.freshInputTokens)}）· 点击查看上下文与缓存明细`}
          >
            <Zap size={11.5} />
            <span>缓存 {Math.round(metrics.cacheHitPct)}%</span>
          </button>
        )}
      </div>

      {centerSlot && <div className="ade-usage-bar-center">{centerSlot}</div>}

      <div className="ade-usage-bar-right">
        {(() => {
          const validGroups = groups.filter((g) => !g.error && (g.buckets || []).length > 0);
          const allBuckets = validGroups.flatMap((g) => g.buckets || []);
          const pctBuckets = allBuckets.filter((b) => typeof b.left_percent === "number");
          const balBuckets = allBuckets.filter((b) => Boolean(b.value_text));

          const activeKey = `${providerId || ""} ${modelName || ""}`.toLowerCase();
          const findGroupBuckets = (pred: (g: UsageQuotaGroup) => boolean) =>
            validGroups.filter(pred).flatMap((g) => g.buckets || []);

          let pillText = "额度 · 配置";
          let quotaTone: "good" | "warn" | "danger" | "idle" = "idle";
          let quotaPercent = 30;
          let hasData = pctBuckets.length > 0 || balBuckets.length > 0;

          if (hasData) {
            // Prefer the quota/balance bucket matching the current active ACP engine/model
            const dsBuckets = findGroupBuckets(
              (g) =>
                g.provider_id.toLowerCase().includes("deepseek") ||
                g.label.toLowerCase().includes("deepseek")
            ).filter((b) => Boolean(b.value_text));
            const claudeBuckets = findGroupBuckets((g) =>
              g.label.toLowerCase().includes("claude") || g.label.toLowerCase().includes("gpt")
            ).filter((b) => typeof b.left_percent === "number");
            const geminiBuckets = findGroupBuckets((g) =>
              g.label.toLowerCase().includes("gemini")
            ).filter((b) => typeof b.left_percent === "number");

            const isDeepSeek = activeKey.includes("dsh") || activeKey.includes("deepseek");
            const isClaudeOrGpt =
              activeKey.includes("claude") ||
              activeKey.includes("opus") ||
              activeKey.includes("sonnet") ||
              activeKey.includes("gpt");
            const isGeminiOrAgy =
              activeKey.includes("agy") ||
              activeKey.includes("gemini") ||
              activeKey.includes("neon") ||
              activeKey.includes("carbon") ||
              activeKey.includes("hydrogen");

            if (isDeepSeek && dsBuckets.length > 0) {
              const b = dsBuckets[0];
              pillText = `余额 ${b.value_text}`;
              const lowBal = typeof b.used === "number" && b.used <= 1.0;
              quotaTone = lowBal ? "warn" : "good";
              quotaPercent = lowBal ? 18 : 76;
            } else if (isClaudeOrGpt && claudeBuckets.length > 0) {
              const minP = Math.min(...claudeBuckets.map((b) => Math.round(b.left_percent as number)));
              pillText = `额度 ${minP}%`;
              quotaTone = minP <= 5 ? "danger" : minP <= 15 ? "warn" : "good";
              quotaPercent = minP;
            } else if (isGeminiOrAgy && geminiBuckets.length > 0) {
              const minP = Math.min(...geminiBuckets.map((b) => Math.round(b.left_percent as number)));
              pillText = `额度 ${minP}%`;
              quotaTone = minP <= 5 ? "danger" : minP <= 15 ? "warn" : "good";
              quotaPercent = minP;
            } else if (pctBuckets.length > 0) {
              const minP = Math.min(...pctBuckets.map((b) => Math.round(b.left_percent as number)));
              pillText = `额度 ${minP}%`;
              quotaTone = minP <= 5 ? "danger" : minP <= 15 ? "warn" : "good";
              quotaPercent = minP;
            } else if (balBuckets.length > 0) {
              const b = balBuckets[0];
              pillText = `余额 ${b.value_text}`;
              const lowBal = typeof b.used === "number" && b.used <= 1.0;
              quotaTone = lowBal ? "warn" : "good";
              quotaPercent = lowBal ? 18 : 76;
            }
          }

          return (
            <button
              type="button"
              className={`ade-usage-quota-pill tone-${quotaTone} ${openPanel === "quota" ? "open" : ""}`}
              data-testid="usage-quota-pill"
              aria-expanded={openPanel === "quota"}
              onClick={() =>
                hasData
                  ? setOpenPanel((cur) => (cur === "quota" ? null : "quota"))
                  : setConfigOpen(true)
              }
              title={
                hasData
                  ? "点击查看各模型实时额度、重置倒计时与余额明细"
                  : "配置 AGY / DeepSeek / 自定义额度数据源"
              }
            >
              <MiniLiquidPool percent={quotaPercent} size={16} tone={quotaTone} />
              <span>{pillText}</span>
            </button>
          );
        })()}

        <button
          type="button"
          className={`ade-usage-ring-btn ${openPanel === "context" ? "open" : ""}`}
          data-testid="usage-context-ring-btn"
          aria-expanded={openPanel === "context"}
          onClick={() => setOpenPanel((cur) => (cur === "context" ? null : "context"))}
          title="查看当前会话上下文窗口占比与提示词缓存明细"
        >
          <MiniRing percent={metrics.usedPct} size={15} strokeWidth={2.2} tone={contextTone} />
          <span className="ade-usage-ring-pct">{metrics.usedPct}%</span>
        </button>
      </div>

      {openPanel === "context" && (
        <div
          className="ade-usage-popover is-above"
          data-testid="usage-context-popover"
          role="dialog"
          aria-label="上下文窗口与提示词缓存"
        >
          {/* Section 1: Context Window */}
          <div className="ade-usage-sec">
            <div className="ade-usage-sec-head">
              <span>Context Window</span>
              {!metrics.hasRealContext && <span className="ade-usage-est-tag">估算</span>}
            </div>

            <div className="ade-ctx-summary">
              <strong className="ade-ctx-pct">{metrics.usedPct}% used</strong>
              <span className="ade-ctx-ratio">
                {formatTokens(metrics.totalUsed)} of {formatTokens(metrics.contextSize)} tokens
              </span>
            </div>

            <div className="ade-ctx-bar" aria-hidden="true">
              <div
                className="ade-ctx-seg instr"
                style={{ width: `${Math.max(metrics.instrPct, metrics.instrTokens > 0 ? 2 : 0)}%` }}
              />
              <div
                className="ade-ctx-seg conv"
                style={{ width: `${Math.max(metrics.convPct, metrics.convTokens > 0 ? 2 : 0)}%` }}
              />
            </div>

            <div className="ade-ctx-legend">
              <div className="ade-ctx-legend-row">
                <span className="ade-ctx-dot instr" />
                <span className="ade-ctx-legend-label">Instructions and tools</span>
                <span className="ade-ctx-legend-val">{formatTokens(metrics.instrTokens)}</span>
              </div>
              <div className="ade-ctx-legend-row">
                <span className="ade-ctx-dot conv" />
                <span className="ade-ctx-legend-label">Conversation</span>
                <span className="ade-ctx-legend-val">{formatTokens(metrics.convTokens)}</span>
              </div>
              <div className="ade-ctx-legend-row">
                <span className="ade-ctx-dot free" />
                <span className="ade-ctx-legend-label">Free</span>
                <span className="ade-ctx-legend-val">{formatTokens(metrics.freeTokens)}</span>
              </div>
            </div>
          </div>

          <div className="ade-usage-divider" />

          {/* Section 1.5: Prompt Cache Hit Rate */}
          <div className="ade-usage-sec">
            <div className="ade-usage-sec-head">
              <span>Prompt Cache（提示词缓存）</span>
              {metrics.lastTurnCacheHitPct !== null &&
                metrics.cacheHitPct !== null &&
                Math.abs(metrics.lastTurnCacheHitPct - metrics.cacheHitPct) >= 1 && (
                  <span className="ade-usage-est-tag">
                    本轮 {metrics.lastTurnCacheHitPct}%
                  </span>
                )}
            </div>

            {metrics.cacheHitPct !== null ? (
              <>
                <div className="ade-ctx-summary">
                  <strong className="ade-ctx-pct">{metrics.cacheHitPct}% hit</strong>
                  <span className="ade-ctx-ratio">
                    {formatTokens(metrics.cacheReadTokens)} cached ·{" "}
                    {formatTokens(metrics.freshInputTokens)} fresh
                  </span>
                </div>
                <div className="ade-ctx-bar" aria-hidden="true">
                  <div
                    className="ade-ctx-seg cache"
                    style={{ width: `${Math.max(metrics.cacheHitPct, metrics.cacheHitPct > 0 ? 2 : 0)}%` }}
                  />
                </div>
                <div className="ade-ctx-legend">
                  <div className="ade-ctx-legend-row">
                    <span className="ade-ctx-dot cache" />
                    <span className="ade-ctx-legend-label">缓存命中 (Cache Read)</span>
                    <span className="ade-ctx-legend-val">{formatTokens(metrics.cacheReadTokens)}</span>
                  </div>
                  <div className="ade-ctx-legend-row">
                    <span className="ade-ctx-dot conv" />
                    <span className="ade-ctx-legend-label">新增未缓存输入 (Fresh)</span>
                    <span className="ade-ctx-legend-val">{formatTokens(metrics.freshInputTokens)}</span>
                  </div>
                  {typeof metrics.cacheWriteTokens === "number" && metrics.cacheWriteTokens > 0 && (
                    <div className="ade-ctx-legend-row">
                      <span className="ade-ctx-dot instr" />
                      <span className="ade-ctx-legend-label">缓存写入 (Cache Write)</span>
                      <span className="ade-ctx-legend-val">{formatTokens(metrics.cacheWriteTokens)}</span>
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="ade-cache-empty-note">
                当前 ACP 引擎本会话尚未上报缓存命中字段（发完首轮后若引擎支持会自动显示）。
              </div>
            )}
          </div>
        </div>
      )}

      {openPanel === "quota" && (
        <div
          className="ade-usage-popover is-above"
          data-testid="usage-quota-popover"
          role="dialog"
          aria-label="模型额度与余额统计"
        >
          {/* Usage Quotas */}
          <div className="ade-usage-sec">
            <div className="ade-usage-sec-head">
              <span>Usage（模型额度与余额）</span>
              <div className="ade-usage-sec-actions">
                <button
                  type="button"
                  className="ade-usage-icon-btn"
                  onClick={() => void loadQuotas(true)}
                  disabled={loadingQuotas}
                  title="刷新额度统计"
                >
                  <RefreshCw size={12} className={loadingQuotas ? "spin" : ""} />
                </button>
                <button
                  type="button"
                  className="ade-usage-text-btn"
                  onClick={() => setConfigOpen(true)}
                  title="配置自定义用量 / 额度统计数据源"
                >
                  <Settings2 size={12} />
                  <span>自定义源</span>
                </button>
              </div>
            </div>

            {groups.length === 0 ? (
              <div className="ade-quota-empty">
                <p>尚未接入外部模型额度源（如 AGY / Gemini / Claude / GPT）。</p>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => setConfigOpen(true)}
                >
                  <Plus size={12} />
                  <span>添加自定义额度源 / 查看推送接口</span>
                </button>
              </div>
            ) : (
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
                        const tone = bucketTone(pct);
                        const subText = b.sub_text
                          ? b.sub_text
                          : b.reset_in
                            ? b.reset_in === "即将重置"
                              ? "即将重置"
                              : `${b.reset_in}后重置`
                            : b.reset_at
                              ? `重置于 ${b.reset_at}`
                              : "";
                        const balTone =
                          b.value_text && typeof b.used === "number"
                            ? b.used <= 1.0
                              ? "warn"
                              : "good"
                            : "default";
                        return (
                          <div className="ade-quota-row" key={b.id}>
                            <div className="ade-quota-row-left">
                              <span className="ade-quota-row-label">{b.label}</span>
                              {subText && <span className="ade-quota-row-sub">{subText}</span>}
                            </div>
                            <div className="ade-quota-row-right">
                              {pct !== null ? (
                                <>
                                  <span className={`ade-quota-pct tone-${tone}`}>{pct}% 剩余</span>
                                  <MiniLiquidPool percent={pct} size={17} tone={tone} />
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
                          </div>
                        );
                      })
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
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
                <span className="modal-title">自定义用量与额度统计接口</span>
                <button
                  type="button"
                  className="ade-icon-btn"
                  onClick={() => setConfigOpen(false)}
                  aria-label="关闭"
                >
                  <X size={15} />
                </button>
              </div>

              <div className="modal-body ade-quota-modal-body">
                <div className="ade-quota-section-title">已配置数据源（{providers.length}）</div>
                {providers.length === 0 ? (
                  <div className="ade-quota-empty-inline">
                    暂无拉取型数据源。可在下方新增本地脚本 / JSON 接口，或直接通过 Webhook 推送。
                  </div>
                ) : (
                  <div className="ade-quota-prov-list">
                    {providers.map((p) => (
                      <div className="ade-quota-prov-row" key={p.id}>
                        <div className="ade-quota-prov-info">
                          <div className="ade-quota-prov-name">
                            <strong>{p.label}</strong>
                            <span className="ade-quota-kind-tag">
                              {p.builtin ? "内置自动" : p.kind}
                            </span>
                          </div>
                          <div className="ade-quota-prov-detail">
                            {p.description
                              ? p.description
                              : p.kind === "command"
                                ? p.command
                                : p.kind === "http_json"
                                  ? p.url
                                  : "外部主动推送（POST /api/usage/quotas/push）"}
                          </div>
                        </div>
                        <div className="ade-quota-prov-actions">
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            disabled={testingId === p.id}
                            onClick={() => void handleTestProvider(p.id)}
                            title="立即拉取测试"
                          >
                            <Play size={11} />
                            <span>{testingId === p.id ? "测试中..." : "测试"}</span>
                          </button>
                          <button
                            type="button"
                            className="ade-icon-btn"
                            onClick={() => void handleDeleteProvider(p.id)}
                            title="删除此数据源"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <form className="ade-quota-form-box" onSubmit={handleSaveProvider}>
                  <div className="ade-quota-section-title">新增 / 更新数据源</div>
                  <div className="ade-quota-form-grid">
                    <label className="ade-quota-field">
                      <span>数据源 ID</span>
                      <input
                        className="input"
                        value={formId}
                        onChange={(e) => setFormId(e.target.value)}
                        placeholder="例如：agy-quota"
                      />
                    </label>
                    <label className="ade-quota-field">
                      <span>显示名称</span>
                      <input
                        className="input"
                        value={formLabel}
                        onChange={(e) => setFormLabel(e.target.value)}
                        placeholder="例如：Gemini Models"
                      />
                    </label>
                  </div>

                  <div className="ade-quota-field">
                    <span>接入方式</span>
                    <SelectPopover
                      size="md"
                      minMenuWidth={300}
                      ariaLabel="接入方式"
                      value={formKind}
                      options={[
                        { value: "command", label: "本地命令 / 脚本（stdout 输出标准 JSON）" },
                        { value: "http_json", label: "HTTP JSON 接口（GET/POST 返回额度 JSON）" },
                        { value: "manual_push", label: "主动推送（POST /api/usage/quotas/push）" },
                      ]}
                      onChange={(val) =>
                        setFormKind(val as "command" | "http_json" | "manual_push")
                      }
                    />
                  </div>

                  {formKind === "command" && (
                    <label className="ade-quota-field">
                      <span>执行命令</span>
                      <input
                        className="input"
                        value={formCommand}
                        onChange={(e) => setFormCommand(e.target.value)}
                        placeholder="例如：python scripts/fetch_agy_quota.py"
                      />
                    </label>
                  )}

                  {formKind === "http_json" && (
                    <>
                      <label className="ade-quota-field">
                        <span>接口地址</span>
                        <input
                          className="input"
                          value={formUrl}
                          onChange={(e) => setFormUrl(e.target.value)}
                          placeholder="输入返回额度 JSON 的本地或远程接口地址"
                        />
                      </label>
                      <label className="ade-quota-field">
                        <span>JSON 字段路径（可选）</span>
                        <input
                          className="input"
                          value={formJsonPath}
                          onChange={(e) => setFormJsonPath(e.target.value)}
                          placeholder="例如：data.quotas（留空则直接解析根节点）"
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
                      <span>{savingProvider ? "保存中..." : "保存数据源"}</span>
                    </button>
                  </div>
                </form>

                <div className="ade-quota-schema-box">
                  <div className="ade-quota-schema-head">
                    <span>标准 JSON 协议（适用于脚本输出 / HTTP 返回 / POST /api/usage/quotas/push）</span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={handleCopySchema}
                    >
                      {copiedSchema ? <Check size={11} /> : <Copy size={11} />}
                      <span>{copiedSchema ? "已复制" : "复制示例"}</span>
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
