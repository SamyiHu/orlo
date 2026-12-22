export interface ApiPerfRecord {
  id: number;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  ts: number;
  ok: boolean;
}

export interface BootMilestone {
  key: string;
  label: string;
  ms: number;
}

const MAX_RECORDS = 80;
let seq = 1;
const apiRecords: ApiPerfRecord[] = [];
const bootMarks = new Map<string, BootMilestone>();
let longTaskCount = 0;
let maxLongTaskMs = 0;
const listeners = new Set<() => void>();
let notifyTimer: ReturnType<typeof setTimeout> | null = null;

function flushNotify(): void {
  notifyTimer = null;
  listeners.forEach((fn) => {
    try {
      fn();
    } catch {
      // ignore listener errors
    }
  });
}

function notify(immediate = false): void {
  if (immediate) {
    if (notifyTimer !== null) {
      clearTimeout(notifyTimer);
      notifyTimer = null;
    }
    flushNotify();
    return;
  }
  if (notifyTimer === null) {
    notifyTimer = setTimeout(flushNotify, 250);
  }
}

// Observe main-thread long tasks (>50ms) when supported by WebView2/Chromium
if (typeof window !== "undefined" && typeof PerformanceObserver !== "undefined") {
  try {
    const obs = new PerformanceObserver((list) => {
      let changed = false;
      for (const entry of list.getEntries()) {
        if (entry.duration >= 50) {
          longTaskCount += 1;
          if (entry.duration > maxLongTaskMs) {
            maxLongTaskMs = Math.round(entry.duration);
          }
          changed = true;
        }
      }
      if (changed) notify();
    });
    obs.observe({ entryTypes: ["longtask"] });
  } catch {
    // unsupported browser
  }
}

export const perfMonitor = {
  markBoot(key: string, label: string, explicitMs?: number): void {
    const ms =
      typeof explicitMs === "number"
        ? Math.max(0, Math.round(explicitMs))
        : typeof performance !== "undefined"
        ? Math.round(performance.now())
        : 0;
    bootMarks.set(key, { key, label, ms });
    notify();
  },

  getBootMilestones(): BootMilestone[] {
    const list: BootMilestone[] = [];
    if (typeof performance !== "undefined") {
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      if (nav) {
        if (nav.responseEnd > 0) {
          list.push({ key: "html_loaded", label: "首屏 HTML 加载", ms: Math.round(nav.responseEnd) });
        }
        if (nav.domInteractive > 0) {
          list.push({ key: "dom_interactive", label: "DOM 解析完成", ms: Math.round(nav.domInteractive) });
        }
      }
    }
    for (const m of bootMarks.values()) {
      list.push(m);
    }
    return list.sort((a, b) => a.ms - b.ms);
  },

  recordApi(method: string, url: string, status: number, durationMs: number, ok: boolean): void {
    const cleanPath = url.replace(/[?&]token=[^&]+/, "");
    // Skip noisy log/perf polling endpoints from polluting slow-API stats
    if (cleanPath.startsWith("/api/logs") || cleanPath.startsWith("/api/diagnostics/perf")) {
      return;
    }
    apiRecords.unshift({
      id: seq++,
      method: method.toUpperCase(),
      path: cleanPath,
      status,
      durationMs: Math.round(durationMs),
      ts: Date.now(),
      ok,
    });
    if (apiRecords.length > MAX_RECORDS) {
      apiRecords.length = MAX_RECORDS;
    }
    notify();
  },

  getApiRecords(): ApiPerfRecord[] {
    return apiRecords.slice();
  },

  clearApiRecords(): void {
    apiRecords.length = 0;
    notify(true);
  },

  getSummary(slowThresholdMs = 200): {
    total: number;
    slowCount: number;
    p50: number;
    p95: number;
    avg: number;
    longTaskCount: number;
    maxLongTaskMs: number;
  } {
    const durations = apiRecords.map((r) => r.durationMs).sort((a, b) => a - b);
    const total = durations.length;
    const slowCount = apiRecords.filter((r) => r.durationMs >= slowThresholdMs).length;
    const p50 = total ? durations[Math.floor(total * 0.5)] : 0;
    const p95 = total ? durations[Math.min(total - 1, Math.floor(total * 0.95))] : 0;
    const avg = total ? Math.round(durations.reduce((s, v) => s + v, 0) / total) : 0;
    return { total, slowCount, p50, p95, avg, longTaskCount, maxLongTaskMs };
  },

  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};
