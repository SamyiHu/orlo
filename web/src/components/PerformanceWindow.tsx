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

type PerfTab = "api" | "boot" | "system";

function fmtBytes(bytes: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const PerformanceWindow: React.FC = () => {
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
        const reapNote = reapedTotal > 0 ? `，回收 ${reapedTotal} 个空闲资源` : "";
        showToast(
          `已压缩物理内存：Rust ${apiRep.host_before_mb}→${apiRep.host_after_mb}MB${reapNote}`,
          "ok"
        );
        void fetchBackend();
        return;
      }
      const rep = await invokeRustTrimMemory();
      if (!rep) {
        showToast("内存工作集压缩仅在桌面端（Tauri）可用", "info");
        return;
      }
      showToast(`已压缩物理内存：Rust ${rep.host_before_mb}→${rep.host_after_mb}MB`, "ok");
      void fetchBackend();
    } finally {
      setTrimming(false);
    }
  }, [fetchBackend, showToast]);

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
      showToast("已复制性能诊断快照（JSON）", "ok");
    } catch {
      showToast("复制失败，请检查剪贴板权限", "error");
    }
  };

  return (
    <div className="wf-perf-hud">
      {/* Top KPI Strip */}
      <div className="wf-perf-kpis">
        <div className="wf-perf-kpi">
          <span className="wf-perf-kpi-label">帧率 (FPS)</span>
          <strong className={`wf-perf-kpi-val mono ${fps < 45 ? "warn" : "ok"}`}>{fps}</strong>
        </div>
        <div className="wf-perf-kpi">
          <span className="wf-perf-kpi-label">接口 P95</span>
          <strong className={`wf-perf-kpi-val mono ${summary.p95 >= slowThreshold ? "err" : ""}`}>
            {summary.p95}ms
          </strong>
        </div>
        <div
          className="wf-perf-kpi"
          title={
            typeof (rustStats?.host_private_mb ?? backend?.private_mb) === "number"
              ? `工作集 (含 OS 共享 DLL): ${rustStats?.host_rss_mb ?? backend?.rss_mb ?? "--"}MB · 实际私有堆: ${rustStats?.host_private_mb ?? backend?.private_mb}MB`
              : undefined
          }
        >
          <span className="wf-perf-kpi-label">
            {rustStats ? "Rust / JS 内存" : "后端 / 前端内存"}
          </span>
          <strong className="wf-perf-kpi-val mono">
            {rustStats
              ? `${rustStats.host_rss_mb}M / ${jsHeapMb !== null ? `${jsHeapMb}M` : "--"}`
              : `${backend ? `${backend.rss_mb}M` : "--"} / ${jsHeapMb !== null ? `${jsHeapMb}M` : "--"}`}
          </strong>
        </div>
        <div className="wf-perf-kpi">
          <span className="wf-perf-kpi-label">事件循环延迟</span>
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
            <span>接口追踪 ({summary.slowCount} 慢)</span>
          </button>
          <button
            type="button"
            className={`ag-seg-opt ${tab === "boot" ? "active" : ""}`}
            onClick={() => setTab("boot")}
          >
            <Gauge size={12} />
            <span>启动瀑布流</span>
          </button>
          <button
            type="button"
            className={`ag-seg-opt ${tab === "system" ? "active" : ""}`}
            onClick={() => setTab("system")}
          >
            <Cpu size={12} />
            <span>进程与存储</span>
          </button>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            title="回收空闲 ACP/桥接/预热资源并裁剪 Rust 进程物理内存工作集"
            disabled={trimming}
            onClick={() => void handleTrimMemory()}
          >
            <Minimize2 size={12} />
            <span>{trimming ? "压缩中" : "压缩内存"}</span>
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="刷新后端指标"
            onClick={() => void fetchBackend()}
          >
            <RefreshCw size={12} className={loading ? "spin" : ""} />
          </button>
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            title="复制 JSON 性能报告"
            onClick={() => void copySnapshot()}
          >
            <Copy size={12} />
            <span>复制快照</span>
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
                <span>仅看慢请求 (≥ {slowThreshold}ms)</span>
              </label>
              <span className="mono" style={{ fontSize: 11, color: "var(--text-subtle)" }}>
                共 {summary.total} 次 · 均值 {summary.avg}ms · LongTasks {summary.longTaskCount}
              </span>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={() => perfMonitor.clearApiRecords()}
              >
                <Trash2 size={11} />
                <span>清空</span>
              </button>
            </div>
            <div className="wf-perf-list mono">
              {records.length === 0 ? (
                <div className="wf-perf-empty">暂无符合条件的接口记录</div>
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
                <div className="wf-perf-section-title">后端引擎启动阶段</div>
                {[
                  { label: "环境 PATH 补齐", ms: backend.boot_metrics.env_probe_ms },
                  { label: "Axum 引擎装配", ms: backend.boot_metrics.create_app_ms },
                  { label: "端口就绪总计", ms: backend.boot_metrics.ready_ms },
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
              <div className="wf-perf-section-title">前端首屏渲染时间线</div>
              {bootMilestones.map((m) => {
                const maxMs = Math.max(bootMilestones[bootMilestones.length - 1]?.ms || 500, 100);
                const pct = Math.min(100, Math.max(4, Math.round((m.ms / maxMs) * 100)));
                return (
                  <div key={m.key} className="wf-perf-bar-row">
                    <span className="wf-perf-bar-label">{m.label}</span>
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
              <div className="wf-perf-section-title">运行时状态</div>
              <div className="wf-perf-kv"><span>后端 PID</span><code className="mono">{backend?.pid ?? rustStats?.host_pid ?? "--"}</code></div>
              <div className="wf-perf-kv"><span>物理工作集 / 私有堆</span><code className="mono">{`${rustStats?.host_rss_mb ?? backend?.rss_mb ?? "--"}MB / ${rustStats?.host_private_mb ?? backend?.private_mb ?? "--"}MB`}</code></div>
              <div className="wf-perf-kv"><span>运行时长</span><code className="mono">{backend ? `${backend.uptime_sec}s` : "--"}</code></div>
              <div className="wf-perf-kv"><span>后端线程数</span><code className="mono">{backend?.threads ?? "--"}</code></div>
              <div className="wf-perf-kv"><span>活跃 ACP / 连接池 / 副驾</span><code className="mono">{`${backend?.lifecycle?.live_sessions ?? backend?.active_acp_sessions ?? 0} / ${backend?.lifecycle?.pooled_connections ?? 0} / ${backend?.lifecycle?.copilot_sessions ?? 0}`}</code></div>
              <div className="wf-perf-kv"><span>预热池 / 插件桥接 / Swarm</span><code className="mono">{`${backend?.lifecycle?.warm_workers ?? 0} / ${backend?.lifecycle?.plugin_bridges ?? 0} / ${backend?.lifecycle?.swarm_runs ?? 0}`}</code></div>
              <div className="wf-perf-kv"><span>SSE 活跃订阅</span><code className="mono">{backend?.sse_subscribers ?? 0}</code></div>
              <div className="wf-perf-kv"><span>DOM 节点数</span><code className="mono">{domNodes}</code></div>
              <div className="wf-perf-kv"><span>主线程卡顿 (&gt;50ms)</span><code className="mono">{summary.longTaskCount} 次（峰值 {summary.maxLongTaskMs}ms）</code></div>
            </div>

            <div className="wf-perf-sys-card">
              <div className="wf-perf-section-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <HardDrive size={12} />
                <span>本地存储占用</span>
              </div>
              <div className="wf-perf-kv"><span>运行产物 (runs/)</span><code className="mono">{fmtBytes(backend?.storage.runs_bytes ?? rustStats?.storage.runs_bytes ?? 0)}</code></div>
              <div className="wf-perf-kv"><span>轮转日志 (logs/)</span><code className="mono">{fmtBytes(backend?.storage.logs_bytes ?? rustStats?.storage.logs_bytes ?? 0)}</code></div>
              <div className="wf-perf-kv"><span>记忆镜像 (memory/)</span><code className="mono">{fmtBytes(backend?.storage.memory_bytes ?? rustStats?.storage.memory_bytes ?? 0)}</code></div>
              <div className="wf-perf-kv"><strong>总计</strong><strong className="mono">{fmtBytes(backend?.storage.total_bytes ?? rustStats?.storage.total_bytes ?? 0)}</strong></div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
