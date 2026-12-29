import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Activity, Copy, Cpu, Gauge, HardDrive, Minimize2, RefreshCw, Trash2 } from "lucide-react";
import { api, type PerfDiagnosticsPayload } from "../api/client";
import { useRunStore } from "../stores/runStore";
import { perfMonitor } from "../utils/perfMonitor";
import {
  invokeRustPerfStats,
  invokeRustTrimMemory,
  type RustNativePerfStats,
} from "../utils/rustBridge";
import { loadUiPrefs, subscribeUiPrefs } from "../utils/uiPrefs";
import { useI18n } from "../i18n";

type PerfTab = "api" | "boot" | "system";

function fmtBytes(bytes: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const PerformanceWindow: React.FC = () => {
  const { pick, t } = useI18n();
  const showToast = useRunStore((s) => s.showToast);
  const [tab, setTab] = useState<PerfTab>("api");
  const [onlySlow, setOnlySlow] = useState(false);
  const [tick, setTick] = useState(0);
  const [fps, setFps] = useState(60);
  const [backend, setBackend] = useState<PerfDiagnosticsPayload | null>(null);
  const [rustStats, setRustStats] = useState<RustNativePerfStats | null>(null);
  const [trimming, setTrimming] = useState(false);
  const [loading, setLoading] = useState(false);
  const [slowThreshold, setSlowThreshold] = useState(() => loadUiPrefs().slowApiThresholdMs);

  useEffect(() => {
    const unsubPerf = perfMonitor.subscribe(() => setTick((t) => t + 1));
    const unsubPrefs = subscribeUiPrefs((p) => setSlowThreshold(p.slowApiThresholdMs));
    return () => {
      unsubPerf();
      unsubPrefs();
    };
  }, []);

  // Measure live FPS only while PerformanceWindow is mounted
  useEffect(() => {
    let frames = 0;
    let last = performance.now();
    let rafId = 0;
    const loop = (now: number) => {
      frames += 1;
      if (now - last >= 1000) {
        setFps(Math.round((frames * 1000) / (now - last)));
        frames = 0;
        last = now;
      }
      rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const fetchBackend = useCallback(async () => {
    setLoading(true);
    try {
      const [nativeRes, res] = await Promise.all([
        invokeRustPerfStats().catch(() => null),
        api.getPerfDiagnostics().catch(() => null),
      ]);
      if (nativeRes) setRustStats(nativeRes);
      if (res) setBackend(res);
    } finally {
      setLoading(false);
    }
  }, []);

  const handleTrimMemory = useCallback(async () => {
    setTrimming(true);
    try {
      const apiRep = await api.trimBackendMemory().catch(() => null);
      if (apiRep) {
        const r = apiRep.reaped;
        const reapedTotal = r
          ? r.warm_workers + r.sessions + r.pools + r.copilot_sessions + r.plugin_bridges + r.swarm_runs
          : 0;
        const reapNote =
          reapedTotal > 0
            ? pick(`，回收 ${reapedTotal} 个空闲资源`, `, reaped ${reapedTotal} idle resource(s)`)
            : "";
        showToast(
          pick(
            `已压缩物理内存：Rust ${apiRep.host_before_mb}→${apiRep.host_after_mb}MB${reapNote}`,
            `Trimmed physical memory: Rust ${apiRep.host_before_mb}→${apiRep.host_after_mb}MB${reapNote}`
          ),
          "ok"
        );
        void fetchBackend();
        return;
      }
      const rep = await invokeRustTrimMemory();
      if (!rep) {
        showToast(pick("内存工作集压缩仅在桌面端（Tauri）可用", "Working-set trim is only available in the desktop app"), "info");
        return;
      }
      showToast(
        pick(
          `已压缩物理内存：Rust ${rep.host_before_mb}→${rep.host_after_mb}MB`,
          `Trimmed physical memory: Rust ${rep.host_before_mb}→${rep.host_after_mb}MB`
        ),
        "ok"
      );
      void fetchBackend();
    } finally {
      setTrimming(false);
    }
  }, [fetchBackend, pick, showToast]);

  useEffect(() => {
    void fetchBackend();
    const timer = window.setInterval(() => void fetchBackend(), 4000);
    return () => window.clearInterval(timer);
  }, [fetchBackend]);

  const records = useMemo(() => {
    const all = perfMonitor.getApiRecords();
    return onlySlow ? all.filter((r) => r.durationMs >= slowThreshold) : all;
  }, [tick, onlySlow, slowThreshold]);

  const summary = useMemo(() => perfMonitor.getSummary(slowThreshold), [tick, slowThreshold]);
  const bootMilestones = useMemo(() => perfMonitor.getBootMilestones(), [tick]);

  const jsHeapMb = useMemo(() => {
    const mem = (performance as any)?.memory;
    if (!mem || !mem.usedJSHeapSize) return null;
    return Math.round(mem.usedJSHeapSize / (1024 * 1024));
  }, [tick, fps]);

  const [domNodes, setDomNodes] = useState(0);

  useEffect(() => {
    if (tab !== "system" || typeof document === "undefined") return;
    const sample = () => setDomNodes(document.getElementsByTagName("*").length);
    sample();
    const timer = window.setInterval(sample, 2000);
    return () => window.clearInterval(timer);
  }, [tab]);

  const copySnapshot = async () => {
    const currentDomNodes =
      typeof document !== "undefined" ? document.getElementsByTagName("*").length : domNodes;
    const snapshot = {
      captured_at: new Date().toISOString(),
      fps,
      js_heap_mb: jsHeapMb,
      dom_nodes: currentDomNodes,
      slow_threshold_ms: slowThreshold,
      frontend_summary: summary,
      boot_milestones: bootMilestones,
      recent_slow_apis: perfMonitor.getApiRecords().filter((r) => r.durationMs >= slowThreshold).slice(0, 20),
      backend,
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(snapshot, null, 2));
      showToast(pick("已复制性能诊断快照（JSON）", "Copied performance snapshot (JSON)"), "ok");
    } catch {
      showToast(pick("复制失败，请检查剪贴板权限", "Copy failed — check clipboard permissions"), "error");
    }
  };

  return (
    <div className="wf-perf-hud">
      {/* Top KPI Strip */}
      <div className="wf-perf-kpis">
        <div className="wf-perf-kpi">
          <span className="wf-perf-kpi-label">{pick("帧率 (FPS)", "Frame Rate (FPS)")}</span>
          <strong className={`wf-perf-kpi-val mono ${fps < 45 ? "warn" : "ok"}`}>{fps}</strong>
        </div>
        <div className="wf-perf-kpi">
          <span className="wf-perf-kpi-label">{pick("接口 P95", "API P95")}</span>
          <strong className={`wf-perf-kpi-val mono ${summary.p95 >= slowThreshold ? "err" : ""}`}>
            {summary.p95}ms
          </strong>
        </div>
        <div
          className="wf-perf-kpi"
          title={
            typeof (rustStats?.host_private_mb ?? backend?.private_mb) === "number"
              ? pick(
                  `工作集 (含 OS 共享 DLL): ${rustStats?.host_rss_mb ?? backend?.rss_mb ?? "--"}MB · 实际私有堆: ${rustStats?.host_private_mb ?? backend?.private_mb}MB`,
                  `Working Set (incl. shared DLLs): ${rustStats?.host_rss_mb ?? backend?.rss_mb ?? "--"}MB · Private Heap: ${rustStats?.host_private_mb ?? backend?.private_mb}MB`
                )
              : undefined
          }
        >
          <span className="wf-perf-kpi-label">
            {rustStats ? pick("Rust / JS 内存", "Rust / JS Memory") : pick("后端 / 前端内存", "Backend / UI Memory")}
          </span>
          <strong className="wf-perf-kpi-val mono">
            {rustStats
              ? `${rustStats.host_rss_mb}M / ${jsHeapMb !== null ? `${jsHeapMb}M` : "--"}`
              : `${backend ? `${backend.rss_mb}M` : "--"} / ${jsHeapMb !== null ? `${jsHeapMb}M` : "--"}`}
          </strong>
        </div>
        <div className="wf-perf-kpi">
          <span className="wf-perf-kpi-label">{pick("事件循环延迟", "Event Loop Lag")}</span>
          <strong
            className={`wf-perf-kpi-val mono ${(backend?.event_loop_lag_ms ?? 0) > 80 ? "warn" : ""}`}
          >
            {backend ? `${backend.event_loop_lag_ms}ms` : "--"}
          </strong>
        </div>
      </div>

      {/* Sub-Tabs & Actions */}
      <div className="wf-perf-toolbar">
        <div className="ag-seg-pill">
          <button
            type="button"
            className={`ag-seg-opt ${tab === "api" ? "active" : ""}`}
            onClick={() => setTab("api")}
          >
            <Activity size={12} />
            <span>{pick(`接口追踪 (${summary.slowCount} 慢)`, `API Trace (${summary.slowCount} slow)`)}</span>
          </button>
          <button
            type="button"
            className={`ag-seg-opt ${tab === "boot" ? "active" : ""}`}
            onClick={() => setTab("boot")}
          >
            <Gauge size={12} />
            <span>{pick("启动瀑布流", "Boot Waterfall")}</span>
          </button>
          <button
            type="button"
            className={`ag-seg-opt ${tab === "system" ? "active" : ""}`}
            onClick={() => setTab("system")}
          >
            <Cpu size={12} />
            <span>{pick("进程与存储", "Process & Storage")}</span>
          </button>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            title={pick("回收空闲 ACP/桥接/预热资源并裁剪 Rust 进程物理内存工作集", "Reap idle ACP/bridge/warm resources and trim Rust working set")}
            disabled={trimming}
            onClick={() => void handleTrimMemory()}
          >
            <Minimize2 size={12} />
            <span>{trimming ? pick("压缩中", "Trimming…") : pick("压缩内存", "Trim Memory")}</span>
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title={pick("刷新后端指标", "Refresh backend metrics")}
            onClick={() => void fetchBackend()}
          >
            <RefreshCw size={12} className={loading ? "spin" : ""} />
          </button>
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            title={pick("复制 JSON 性能报告", "Copy JSON diagnostics snapshot")}
            onClick={() => void copySnapshot()}
          >
            <Copy size={12} />
            <span>{pick("复制快照", "Copy Snapshot")}</span>
          </button>
        </div>
      </div>

      {/* Tab Body */}
      <div className="wf-perf-body">
        {tab === "api" && (
          <>
            <div className="wf-perf-subbar">
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={onlySlow}
                  onChange={(e) => setOnlySlow(e.target.checked)}
                />
                <span>{pick(`仅看慢请求 (≥ ${slowThreshold}ms)`, `Slow only (≥ ${slowThreshold}ms)`)}</span>
              </label>
              <span className="mono" style={{ fontSize: 11, color: "var(--text-subtle)" }}>
                {pick(
                  `共 ${summary.total} 次 · 均值 ${summary.avg}ms · LongTasks ${summary.longTaskCount}`,
                  `${summary.total} reqs · avg ${summary.avg}ms · LongTasks ${summary.longTaskCount}`
                )}
              </span>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={() => perfMonitor.clearApiRecords()}
              >
                <Trash2 size={11} />
                <span>{t("common.clear")}</span>
              </button>
            </div>
            <div className="wf-perf-list mono">
              {records.length === 0 ? (
                <div className="wf-perf-empty">{pick("暂无符合条件的接口记录", "No matching API requests")}</div>
              ) : (
                records.map((r) => {
                  const isSlow = r.durationMs >= slowThreshold;
                  return (
                    <div key={r.id} className={`wf-perf-row ${isSlow ? "is-slow" : ""}`}>
                      <span className={`wf-perf-status ${r.ok ? "ok" : "err"}`}>{r.status || "ERR"}</span>
                      <span className="wf-perf-method">{r.method}</span>
                      <span className="wf-perf-path" title={r.path}>{r.path}</span>
                      <span className={`wf-perf-dur ${isSlow ? "err" : ""}`}>{r.durationMs}ms</span>
                    </div>
                  );
                })
              )}
            </div>
          </>
        )}

        {tab === "boot" && (
          <div className="wf-perf-waterfall">
            {backend?.boot_metrics && (
              <div className="wf-perf-section">
                <div className="wf-perf-section-title">{pick("后端引擎启动阶段", "Backend Engine Startup")}</div>
                {[
                  { label: pick("环境 PATH 补齐", "Env PATH Probe"), ms: backend.boot_metrics.env_probe_ms },
                  { label: pick("Axum 引擎装配", "Axum App Assembly"), ms: backend.boot_metrics.create_app_ms },
                  { label: pick("端口就绪总计", "Total Port Ready"), ms: backend.boot_metrics.ready_ms },
                ].map((item) => {
                  const pct = Math.min(100, Math.max(4, Math.round((item.ms / Math.max(backend.boot_metrics.ready_ms, 100)) * 100)));
                  return (
                    <div key={item.label} className="wf-perf-bar-row">
                      <span className="wf-perf-bar-label">{item.label}</span>
                      <div className="wf-perf-bar-track">
                        <div className="wf-perf-bar-fill accent" style={{ width: `${pct}%` }} />
                      </div>
                      <span className="wf-perf-bar-val mono">{item.ms}ms</span>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="wf-perf-section">
              <div className="wf-perf-section-title">{pick("前端首屏渲染时间线", "Frontend First-Paint Timeline")}</div>
              {bootMilestones.map((m) => {
                const maxMs = Math.max(bootMilestones[bootMilestones.length - 1]?.ms || 500, 100);
                const pct = Math.min(100, Math.max(4, Math.round((m.ms / maxMs) * 100)));
                const milestoneLabel = (() => {
                  switch (m.key) {
                    case "html_loaded":
                      return pick("首屏 HTML 加载", "HTML Loaded");
                    case "dom_interactive":
                      return pick("DOM 解析完成", "DOM Interactive");
                    case "app_mount":
                      return pick("React 应用挂载", "React Mounted");
                    case "workbench_ready":
                      return pick("会话与项目就绪", "Workbench Ready");
                    case "overview_ready":
                      return pick("全局总览就绪", "Overview Ready");
                    case "boot_mask_hidden":
                      return pick("首屏遮罩淡出（可交互）", "Boot Mask Hidden (Interactive)");
                    default:
                      return m.label;
                  }
                })();
                return (
                  <div key={m.key} className="wf-perf-bar-row">
                    <span className="wf-perf-bar-label">{milestoneLabel}</span>
                    <div className="wf-perf-bar-track">
                      <div className="wf-perf-bar-fill emerald" style={{ width: `${pct}%` }} />
                    </div>
                    <span className="wf-perf-bar-val mono">{m.ms}ms</span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {tab === "system" && (
          <div className="wf-perf-sys-grid">
            <div className="wf-perf-sys-card">
              <div className="wf-perf-section-title">{pick("运行时状态", "Runtime Status")}</div>
              <div className="wf-perf-kv"><span>{pick("后端 PID", "Backend PID")}</span><code className="mono">{backend?.pid ?? rustStats?.host_pid ?? "--"}</code></div>
              <div className="wf-perf-kv"><span>{pick("物理工作集 / 私有堆", "Working Set / Private")}</span><code className="mono">{`${rustStats?.host_rss_mb ?? backend?.rss_mb ?? "--"}MB / ${rustStats?.host_private_mb ?? backend?.private_mb ?? "--"}MB`}</code></div>
              <div className="wf-perf-kv"><span>{pick("运行时长", "Uptime")}</span><code className="mono">{backend ? `${backend.uptime_sec}s` : "--"}</code></div>
              <div className="wf-perf-kv"><span>{pick("后端线程数", "Backend Threads")}</span><code className="mono">{backend?.threads ?? "--"}</code></div>
              <div className="wf-perf-kv"><span>{pick("活跃 ACP / 连接池 / 副驾", "Active ACP / Pool / Copilot")}</span><code className="mono">{`${backend?.lifecycle?.live_sessions ?? backend?.active_acp_sessions ?? 0} / ${backend?.lifecycle?.pooled_connections ?? 0} / ${backend?.lifecycle?.copilot_sessions ?? 0}`}</code></div>
              <div className="wf-perf-kv"><span>{pick("预热池 / 插件桥接 / Swarm", "Warm Pool / Bridges / Swarm")}</span><code className="mono">{`${backend?.lifecycle?.warm_workers ?? 0} / ${backend?.lifecycle?.plugin_bridges ?? 0} / ${backend?.lifecycle?.swarm_runs ?? 0}`}</code></div>
              <div className="wf-perf-kv"><span>{pick("SSE 活跃订阅", "Active SSE Subscribers")}</span><code className="mono">{backend?.sse_subscribers ?? 0}</code></div>
              <div className="wf-perf-kv"><span>{pick("DOM 节点数", "DOM Nodes")}</span><code className="mono">{domNodes}</code></div>
              <div className="wf-perf-kv">
                <span>{pick("主线程卡顿 (>50ms)", "Main-Thread LongTasks (>50ms)")}</span>
                <code className="mono">
                  {pick(
                    `${summary.longTaskCount} 次（峰值 ${summary.maxLongTaskMs}ms）`,
                    `${summary.longTaskCount} (peak ${summary.maxLongTaskMs}ms)`
                  )}
                </code>
              </div>
            </div>

            <div className="wf-perf-sys-card">
              <div className="wf-perf-section-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <HardDrive size={12} />
                <span>{pick("本地存储占用", "Local Storage Footprint")}</span>
              </div>
              <div className="wf-perf-kv"><span>{pick("运行产物 (runs/)", "Run Artifacts (runs/)")}</span><code className="mono">{fmtBytes(backend?.storage.runs_bytes ?? rustStats?.storage.runs_bytes ?? 0)}</code></div>
              <div className="wf-perf-kv"><span>{pick("轮转日志 (logs/)", "Rotated Logs (logs/)")}</span><code className="mono">{fmtBytes(backend?.storage.logs_bytes ?? rustStats?.storage.logs_bytes ?? 0)}</code></div>
              <div className="wf-perf-kv"><span>{pick("记忆镜像 (memory/)", "Memory Mirror (memory/)")}</span><code className="mono">{fmtBytes(backend?.storage.memory_bytes ?? rustStats?.storage.memory_bytes ?? 0)}</code></div>
              <div className="wf-perf-kv"><strong>{pick("总计", "Total")}</strong><strong className="mono">{fmtBytes(backend?.storage.total_bytes ?? rustStats?.storage.total_bytes ?? 0)}</strong></div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
