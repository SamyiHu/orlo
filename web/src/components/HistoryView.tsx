import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  BarChart3,
  Bot,
  Clock,
  Eye,
  FolderOpen,
  Play,
  RefreshCw,
  ScrollText,
  Search,
  Trash2,
  Workflow,
  X,
} from "lucide-react";
import { api } from "../api/client";
import { useI18n } from "../i18n";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import { useWindowStore } from "../stores/windowStore";
import type { BotRunInfo, RunSummary } from "../types";
import { SlidingIndicatorTrack } from "./SlidingIndicatorTrack";

type SourceFilter = "all" | "workflow" | "bot";
type StatusFilter = "all" | "ok" | "running" | "warn" | "fail";

interface UnifiedHistoryEntry {
  id: string;
  source: "workflow" | "bot";
  targetId: string;
  title: string;
  statusRaw: string;
  statusLabel: string;
  statusCategory: Exclude<StatusFilter, "all"> | "other";
  statusTone: "emerald" | "accent" | "amber" | "violet" | "danger" | "muted";
  summary: string;
  runId?: string | null;
  botId?: string | null;
  workflowId?: string | null;
  durationMs?: number | null;
  createdAt: string;
  tsMs: number;
}

function mapStatusMeta(raw?: string): {
  label: string;
  category: Exclude<StatusFilter, "all"> | "other";
  tone: UnifiedHistoryEntry["statusTone"];
} {
  const st = String(raw || "").toUpperCase();
  switch (st) {
    case "SUCCEEDED":
    case "OK":
      return { label: "已成功", category: "ok", tone: "emerald" };
    case "RUNNING":
    case "PENDING":
      return { label: "运行中", category: "running", tone: "accent" };
    case "WAITING_HUMAN":
      return { label: "待审批", category: "warn", tone: "amber" };
    case "WAITING_AI":
      return { label: "等待 AI", category: "warn", tone: "violet" };
    case "FILTERED":
      return { label: "预过滤", category: "warn", tone: "muted" };
    case "SKIPPED":
      return { label: "冷却跳过", category: "warn", tone: "muted" };
    case "FAILED":
    case "ERROR":
      return { label: "失败", category: "fail", tone: "danger" };
    case "REJECTED":
      return { label: "已驳回", category: "fail", tone: "danger" };
    case "CANCELLED":
    default:
      return { label: st === "CANCELLED" ? "已取消" : raw || "未知", category: "other", tone: "muted" };
  }
}

function formatDuration(ms?: number | null): string {
  if (ms == null || Number.isNaN(ms) || ms < 0) return "--";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const min = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return `${min}m ${remSec}s`;
}

function formatRelativeTime(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay}天前`;
  return iso.slice(5, 10);
}

function formatExactTime(iso?: string): string {
  if (!iso) return "";
  return iso.replace("T", " ").slice(0, 19);
}

export const HistoryView: React.FC = () => {
  const { t, pick } = useI18n();
  const overview = useRunStore((s) => s.overview);
  const storeRuns = useRunStore((s) => s.runs);
  const storeBotFeed = useRunStore((s) => s.botFeed);
  const bots = useRunStore((s) => s.bots);
  const selectRun = useRunStore((s) => s.selectRun);
  const deleteRun = useRunStore((s) => s.deleteRun);
  const openLaunchModal = useRunStore((s) => s.openLaunchModal);
  const focusBot = useRunStore((s) => s.focusBot);
  const refreshRuns = useRunStore((s) => s.refreshRuns);
  const refreshBots = useRunStore((s) => s.refreshBots);
  const showToast = useRunStore((s) => s.showToast);

  const threads = useWorkbenchStore((s) => s.threads);
  const loadGraph = useGraphStore((s) => s.loadGraph);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const setMode = useGraphStore((s) => s.setMode);
  const openWindow = useWindowStore((s) => s.openWindow);

  const [runsData, setRunsData] = useState<RunSummary[]>(storeRuns);
  const [botFeedData, setBotFeedData] = useState<BotRunInfo[]>(storeBotFeed);
  const [loading, setLoading] = useState(false);

  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [targetFilter, setTargetFilter] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [hoveredBucketIdx, setHoveredBucketIdx] = useState<number | null>(null);
  const [pinnedBucketIdx, setPinnedBucketIdx] = useState<number | null>(null);

  const fetchAll = useCallback(async () => {
    setLoading(true);
    try {
      const [rRes, bRes] = await Promise.all([
        api.listRunSummaries({ limit: 100 }),
        api.listBotFeed({ limit: 100 }),
      ]);
      setRunsData(rRes.items || []);
      setBotFeedData(bRes.feed || []);
      void refreshRuns();
      void refreshBots();
    } catch (err: any) {
      showToast(err?.message || "加载运行历史失败", "error");
    } finally {
      setLoading(false);
    }
  }, [refreshBots, refreshRuns, showToast]);

  useEffect(() => {
    void fetchAll();
  }, [fetchAll]);

  const workflows = overview?.workflows || [];
  const wfNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const w of workflows) map.set(w.id, w.name);
    return map;
  }, [workflows]);

  const botNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of bots) map.set(b.id, b.name);
    return map;
  }, [bots]);

  const allEntries = useMemo<UnifiedHistoryEntry[]>(() => {
    const merged: UnifiedHistoryEntry[] = [];

    for (const r of runsData) {
      const meta = mapStatusMeta(r.status);
      merged.push({
        id: `wf:${r.run_id}`,
        source: "workflow",
        targetId: `wf:${r.workflow_id}`,
        title: wfNameMap.get(r.workflow_id) || r.workflow_name || r.workflow_id,
        statusRaw: r.status,
        statusLabel: meta.label,
        statusCategory: meta.category,
        statusTone: meta.tone,
        summary: r.summary || (r.current_step_id ? `停留在步骤 ${r.current_step_id}` : `触发来源：${r.trigger_source || "manual"}`),
        runId: r.run_id,
        workflowId: r.workflow_id,
        durationMs: r.duration_ms,
        createdAt: r.created_at,
        tsMs: Date.parse(r.created_at || "") || 0,
      });
    }

    for (const br of botFeedData) {
      const meta = mapStatusMeta(br.status);
      merged.push({
        id: `bot:${br.bot_run_id}`,
        source: "bot",
        targetId: `bot:${br.bot_id}`,
        title: botNameMap.get(br.bot_id) || br.bot_name || br.bot_id,
        statusRaw: br.status,
        statusLabel: meta.label,
        statusCategory: meta.category,
        statusTone: meta.tone,
        summary: br.summary || br.error || br.trigger_detail || "后台哨兵触发记录",
        runId: br.run_id,
        botId: br.bot_id,
        workflowId: br.workflow_id,
        durationMs: br.duration_ms,
        createdAt: br.created_at,
        tsMs: Date.parse(br.created_at || "") || 0,
      });
    }

    merged.sort((a, b) => b.tsMs - a.tsMs);
    return merged;
  }, [runsData, botFeedData, wfNameMap, botNameMap]);

  const sourceEntries = useMemo(() => {
    if (sourceFilter === "all") return allEntries;
    return allEntries.filter((e) => e.source === sourceFilter);
  }, [allEntries, sourceFilter]);

  const stats = useMemo(() => {
    const now = new Date();
    const endHour = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours()).getTime();
    const startMs = endHour - 23 * 3600_000;
    const buckets = Array.from({ length: 24 }, (_, idx) => {
      const ts = startMs + idx * 3600_000;
      const d = new Date(ts);
      return {
        label: String(d.getHours()).padStart(2, "0"),
        total: 0,
        ok: 0,
        warn: 0,
        fail: 0,
      };
    });

    let okCount = 0;
    let failCount = 0;
    let count24h = 0;
    let durSum = 0;
    let durCount = 0;

    const rankMap = new Map<
      string,
      { targetId: string; title: string; source: "workflow" | "bot"; total: number; ok: number; fail: number }
    >();

    for (const e of sourceEntries) {
      if (e.statusCategory === "ok") okCount += 1;
      if (e.statusCategory === "fail") failCount += 1;
      if (e.durationMs != null && e.durationMs >= 0) {
        durSum += e.durationMs;
        durCount += 1;
      }
      if (e.tsMs >= startMs) {
        count24h += 1;
        const idx = Math.floor((e.tsMs - startMs) / 3600_000);
        if (idx >= 0 && idx < 24) {
          buckets[idx].total += 1;
          if (e.statusCategory === "fail") buckets[idx].fail += 1;
          else if (e.statusCategory === "warn") buckets[idx].warn += 1;
          else if (e.statusCategory === "ok" || e.statusCategory === "running") buckets[idx].ok += 1;
        }
      }

      const prev = rankMap.get(e.targetId);
      if (!prev) {
        rankMap.set(e.targetId, {
          targetId: e.targetId,
          title: e.title,
          source: e.source,
          total: 1,
          ok: e.statusCategory === "ok" ? 1 : 0,
          fail: e.statusCategory === "fail" ? 1 : 0,
        });
      } else {
        prev.total += 1;
        if (e.statusCategory === "ok") prev.ok += 1;
        if (e.statusCategory === "fail") prev.fail += 1;
      }
    }

    const terminal = okCount + failCount;
    const successRate = terminal > 0 ? Math.round((okCount / terminal) * 100) : null;
    const avgDurationMs = durCount > 0 ? durSum / durCount : null;
    const maxBucket = Math.max(1, ...buckets.map((b) => b.total));
    const ticks = [buckets[0].label, buckets[6].label, buckets[12].label, buckets[18].label, buckets[23].label];
    const ranking = [...rankMap.values()].sort((a, b) => b.total - a.total).slice(0, 5);
    const maxRankTotal = Math.max(1, ranking[0]?.total || 1);

    return {
      total: sourceEntries.length,
      count24h,
      okCount,
      failCount,
      successRate,
      avgDurationMs,
      durCount,
      buckets,
      maxBucket,
      ticks,
      ranking,
      maxRankTotal,
    };
  }, [sourceEntries]);

  const activeBots = useMemo(() => bots.filter((b) => b.effective_enabled ?? b.enabled).length, [bots]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sourceEntries.filter((e) => {
      if (targetFilter && e.targetId !== targetFilter) return false;
      if (statusFilter !== "all" && e.statusCategory !== statusFilter) return false;
      if (!q) return true;
      const hay = `${e.title} ${e.summary} ${e.runId || ""} ${e.botId || ""} ${e.workflowId || ""} ${e.statusLabel}`.toLowerCase();
      return hay.includes(q);
    });
  }, [sourceEntries, targetFilter, statusFilter, searchQuery]);

  const activeTargetLabel = targetFilter
    ? stats.ranking.find((r) => r.targetId === targetFilter)?.title ||
      allEntries.find((e) => e.targetId === targetFilter)?.title ||
      targetFilter
    : null;

  const openRunMonitor = async (entry: UnifiedHistoryEntry) => {
    if (!entry.runId) return;
    const rec = await selectRun(entry.runId);
    const wfId = rec?.workflow_id || entry.workflowId;
    if (wfId) await loadGraph(wfId);
    setMode("run");
    setActiveTab("studio");
  };

  const openRunLogs = async (entry: UnifiedHistoryEntry) => {
    if (!entry.runId) return;
    await selectRun(entry.runId);
    openWindow({
      id: `logs:${entry.runId}`,
      kind: "run_logs",
      title: `运行日志 · ${entry.runId}`,
      runId: entry.runId,
      w: 580,
      h: 440,
    });
  };

  const handleDeleteRun = async (runId: string) => {
    await deleteRun(runId);
    setRunsData((prev) => prev.filter((r) => r.run_id !== runId));
  };

  const activeBucketIdx = hoveredBucketIdx ?? pinnedBucketIdx;
  const activeBucket = activeBucketIdx != null ? stats.buckets[activeBucketIdx] || null : null;

  return (
    <div className="secondary-view">
      <div className="ade-page-container ade-hist-page">
        <div className="ade-clean-head">
          <div>
            <h2 className="ade-clean-title">{t("history.title")}</h2>
            <p className="ade-clean-subtitle">{t("history.subtitle")}</p>
          </div>
          <div className="ade-clean-actions">
            <SlidingIndicatorTrack activeKey={sourceFilter} className="ade-pill-tabs" role="tablist" ariaLabel={t("history.title")}>
              {([
                ["all", t("common.all")],
                ["workflow", t("nav.studio")],
                ["bot", t("nav.bots")],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={sourceFilter === key}
                  className={`ade-pill-tab ${sourceFilter === key ? "active" : ""}`}
                  onClick={() => {
                    setSourceFilter(key);
                    setTargetFilter(null);
                  }}
                >
                  {label}
                </button>
              ))}
            </SlidingIndicatorTrack>
            <button type="button" className="btn btn-sm btn-secondary" disabled={loading} aria-busy={loading} onClick={() => void fetchAll()}>
              <RefreshCw size={13} className={loading ? "spin" : ""} />
              <span>{t("common.refresh")}</span>
            </button>
          </div>
        </div>

        {/* Row 1: Unified Hairline-Divided Telemetry Strip */}
        <div className="hist-kpi-grid" role="region" aria-label={pick("运行核心指标", "Core run telemetry")}>
          <div className="hist-kpi-card">
            <span className="hist-kpi-label">{pick("累计运行", "Total Runs")}</span>
            <div className="hist-kpi-val mono">
              <strong>{stats.total}</strong>
              <span className="hist-kpi-unit">{pick("次", "")}</span>
            </div>
            <span className="hist-kpi-sub">{pick(`近 24 小时 ${stats.count24h} 次`, `Last 24h: ${stats.count24h}`)}</span>
          </div>

          <div className="hist-kpi-card">
            <span className="hist-kpi-label">{pick("成功率", "Success Rate")}</span>
            <div className="hist-kpi-val mono">
              <strong style={{ color: stats.successRate == null ? undefined : stats.successRate >= 80 ? "var(--emerald)" : "var(--amber)" }}>
                {stats.successRate == null ? "--" : `${stats.successRate}%`}
              </strong>
            </div>
            <span className="hist-kpi-sub">
              {pick(`成功 ${stats.okCount} · 失败 ${stats.failCount}`, `Passed ${stats.okCount} · Failed ${stats.failCount}`)}
            </span>
          </div>

          <div className="hist-kpi-card">
            <span className="hist-kpi-label">平均耗时</span>
            <div className="hist-kpi-val mono">
              <strong>{formatDuration(stats.avgDurationMs)}</strong>
            </div>
            <span className="hist-kpi-sub">基于 {stats.durCount} 条计时记录</span>
          </div>

          <div className="hist-kpi-card">
            <span className="hist-kpi-label">工作台概览</span>
            <div className="hist-kpi-val mono">
              <strong>{threads.length}</strong>
              <span className="hist-kpi-unit">个会话</span>
            </div>
            <span className="hist-kpi-sub">
              {activeBots}/{bots.length} 哨兵监听 · {workflows.length} 工作流
            </span>
          </div>
        </div>

        {/* Row 2: 24-Hour Trend Chart + Execution Ranking */}
        <div className="hist-charts-grid">
          <section className="hist-panel-card">
            <div className="hist-panel-head">
              <div className="hist-panel-title">
                <Activity size={14} style={{ color: "var(--emerald)" }} />
                <span>最近 24 小时运行分布</span>
              </div>
              {activeBucket ? (
                <div className="hist-spark-readout mono" role="status" aria-live="polite">
                  <strong>{activeBucket.label}:00</strong>
                  <span>共 {activeBucket.total} 次</span>
                  <span className="is-ok">正常 {activeBucket.ok}</span>
                  {activeBucket.warn > 0 && <span className="is-warn">待处理 {activeBucket.warn}</span>}
                  {activeBucket.fail > 0 && <span className="is-fail">失败 {activeBucket.fail}</span>}
                </div>
              ) : (
                <div className="hist-legend">
                  <span className="hist-legend-item">
                    <i className="is-ok" />
                    正常
                  </span>
                  <span className="hist-legend-item">
                    <i className="is-warn" />
                    待处理
                  </span>
                  <span className="hist-legend-item">
                    <i className="is-fail" />
                    失败
                  </span>
                </div>
              )}
            </div>

            <div
              className="hist-spark-bars"
              role="group"
              aria-label="最近 24 小时运行柱状图"
              onMouseLeave={() => setHoveredBucketIdx(null)}
            >
              {stats.buckets.map((b, idx) => {
                const pct = b.total > 0 ? Math.max(16, Math.round((b.total / stats.maxBucket) * 100)) : 8;
                const cls = b.fail > 0 ? "is-fail" : b.warn > 0 ? "is-warn" : b.total > 0 ? "is-ok" : "is-empty";
                const isSelected = activeBucketIdx === idx;
                const isPinned = pinnedBucketIdx === idx;
                const labelText = `${b.label}:00 · 共 ${b.total} 次（成功 ${b.ok} / 待处理 ${b.warn} / 失败 ${b.fail}）`;
                return (
                  <button
                    key={`${b.label}-${idx}`}
                    type="button"
                    className={`hist-spark-col ${isSelected ? "is-active" : ""}`}
                    aria-label={labelText}
                    aria-pressed={isPinned}
                    title={labelText}
                    onMouseEnter={() => setHoveredBucketIdx(idx)}
                    onFocus={() => setHoveredBucketIdx(idx)}
                    onBlur={() => setHoveredBucketIdx((cur) => (cur === idx ? null : cur))}
                    onClick={() => setPinnedBucketIdx((cur) => (cur === idx ? null : idx))}
                  >
                    <span className={`hist-spark-bar ${cls}`} style={{ height: `${pct}%` }} />
                  </button>
                );
              })}
            </div>
            <div className="hist-spark-ticks mono">
              {stats.ticks.map((tk, idx) => (
                <span key={`${tk}-${idx}`}>{tk}:00</span>
              ))}
            </div>
          </section>

          <section className="hist-panel-card">
            <div className="hist-panel-head">
              <div className="hist-panel-title">
                <BarChart3 size={14} style={{ color: "var(--accent)" }} />
                <span>{pick("执行排行（点击筛选）", "Top Workflows (click to filter)")}</span>
              </div>
              <span className="hist-panel-hint">{pick(`前 ${stats.ranking.length} 项`, `Top ${stats.ranking.length}`)}</span>
            </div>

            {stats.ranking.length === 0 ? (
              <div className="hist-empty-inline">{pick("暂无执行统计数据", "No execution stats yet")}</div>
            ) : (
              <div className="hist-rank-list">
                {stats.ranking.map((r) => {
                  const pct = Math.max(6, Math.round((r.total / stats.maxRankTotal) * 100));
                  const term = r.ok + r.fail;
                  const rate = term > 0 ? `${Math.round((r.ok / term) * 100)}%` : "--";
                  const selected = targetFilter === r.targetId;
                  return (
                    <button
                      key={r.targetId}
                      type="button"
                      className={`hist-rank-row ${selected ? "active" : ""}`}
                      onClick={() => setTargetFilter(selected ? null : r.targetId)}
                    >
                      <div className="hist-rank-meta">
                        <span className="hist-rank-ico">
                          {r.source === "workflow" ? <Workflow size={12} /> : <Bot size={12} />}
                        </span>
                        <span className="hist-rank-name" title={r.title}>
                          {r.title}
                        </span>
                        <span className="hist-rank-rate mono">{rate}</span>
                        <span className="hist-rank-count mono">{r.total} 次</span>
                      </div>
                      <div className="hist-rank-track">
                        <span className="hist-rank-fill" style={{ width: `${pct}%` }} />
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* Row 3: Unified History Table */}
        <section className="hist-list-card">
          <div className="hist-toolbar">
            <label className="hist-search-box">
              <Search size={13} />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜索名称、运行 ID、摘要或状态..."
              />
              {searchQuery && (
                <button
                  type="button"
                  className="hist-search-clear"
                  aria-label="清空搜索"
                  onClick={() => setSearchQuery("")}
                >
                  <X size={12} />
                </button>
              )}
            </label>

            <div className="hist-status-pills">
              {([
                ["all", "全部"],
                ["ok", "已成功"],
                ["running", "运行中"],
                ["warn", "待处理"],
                ["fail", "失败"],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`hist-status-pill ${statusFilter === key ? "active" : ""}`}
                  onClick={() => setStatusFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>

            {activeTargetLabel && (
              <button
                type="button"
                className="hist-target-chip"
                onClick={() => setTargetFilter(null)}
                title="点击清除目标筛选"
              >
                <span>{activeTargetLabel}</span>
                <X size={11} />
              </button>
            )}
          </div>

          {filteredEntries.length === 0 ? (
            <div className="hist-empty">
              <Clock size={18} style={{ color: "var(--text-subtle)" }} />
              <span>暂无符合条件的运行记录</span>
            </div>
          ) : (
            <div className="hist-rows">
              {filteredEntries.map((entry) => (
                <div key={entry.id} className="hist-row">
                  <div className="hist-row-status">
                    <span className={`hist-status-dot tone-${entry.statusTone}`} aria-hidden="true" />
                    <span className={`hist-status-tag tone-${entry.statusTone}`}>{entry.statusLabel}</span>
                  </div>

                  <div className="hist-row-main">
                    <div className="hist-row-title-line">
                      <span className="hist-row-title">{entry.title}</span>
                      <span className="hist-source-tag">
                        {entry.source === "workflow" ? "工作流" : "哨兵"}
                      </span>
                    </div>
                    <div className="hist-row-sub">
                      <span className="hist-row-summary" title={entry.summary}>
                        {entry.summary}
                      </span>
                      {entry.runId && <span className="hist-row-id mono">{entry.runId}</span>}
                    </div>
                  </div>

                  <div className="hist-row-metrics mono">
                    <span className="hist-row-dur">{formatDuration(entry.durationMs)}</span>
                    <span className="hist-row-time" title={formatExactTime(entry.createdAt)}>
                      {formatRelativeTime(entry.createdAt)}
                    </span>
                  </div>

                  <div className="hist-row-actions">
                    {entry.runId && (
                      <>
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          title="在工作流监控中打开"
                          onClick={() => void openRunMonitor(entry)}
                        >
                          <Eye size={12} />
                          <span>监控</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          title="查看运行日志"
                          onClick={() => void openRunLogs(entry)}
                        >
                          <ScrollText size={12} />
                          <span>日志</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          title="在文件夹中打开该次运行的产物目录"
                          aria-label="在文件夹中打开产物目录"
                          onClick={() => {
                            void api
                              .revealRunDir(entry.runId!)
                              .then(() => showToast("已打开产物所在文件夹", "ok"))
                              .catch((err: any) => showToast(err?.message || "无法打开产物目录", "error"));
                          }}
                        >
                          <FolderOpen size={12} />
                        </button>
                      </>
                    )}
                    {entry.source === "workflow" && entry.workflowId && (
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        title="按此工作流重新启动运行"
                        onClick={() => openLaunchModal(entry.workflowId!)}
                      >
                        <Play size={11} />
                        <span>重跑</span>
                      </button>
                    )}
                    {entry.source === "bot" && entry.botId && (
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        title="定位到该哨兵卡片"
                        onClick={() => {
                          focusBot(entry.botId!);
                          setActiveTab("bots");
                        }}
                      >
                        <Bot size={12} />
                        <span>定位</span>
                      </button>
                    )}
                    {entry.source === "workflow" && entry.runId && (
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost hist-del-btn"
                        title="删除此条运行记录"
                        onClick={() => void handleDeleteRun(entry.runId!)}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
