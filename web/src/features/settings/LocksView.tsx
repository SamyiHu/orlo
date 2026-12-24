import React, { useEffect, useMemo, useState } from "react";
import {
  Clock,
  ExternalLink,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Unlock,
  X,
} from "lucide-react";
import { api } from "../../api/client";
import { useGraphStore } from "../../stores/graphStore";
import { useRunStore } from "../../stores/runStore";
import { ModalDialog } from "../../components/ModalDialog";
import { SelectPopover } from "../../components/SelectPopover";
import { SlidingIndicatorTrack } from "../../components/SlidingIndicatorTrack";
import { MorphActionButton, type MorphButtonStatus } from "../../components/MorphActionButton";

const LOCK_TTL_OPTIONS = [
  { value: "600", label: "10 分钟", subtitle: "短时调试 / 临时互斥" },
  { value: "1800", label: "30 分钟", subtitle: "常规任务 / 维护窗口（推荐）" },
  { value: "3600", label: "1 小时", subtitle: "较长构建或独占测试" },
  { value: "14400", label: "4 小时", subtitle: "半天环境维护锁" },
  { value: "86400", label: "24 小时", subtitle: "全天隔离锁定" },
];

const LOCK_PRESETS = [
  { label: "环境 env:staging", value: "env:staging", reason: "测试环境维护 / 防并发部署" },
  { label: "分支 repo:main", value: "repo:main", reason: "主干分支发布窗口独占" },
  { label: "端口 port:8080", value: "port:8080", reason: "本地服务调试端口占用" },
  { label: "设备 device:node-01", value: "device:node-01", reason: "外部设备或实验台独占" },
  { label: "配额 quota:external-api", value: "quota:external-api", reason: "外部限流槽位串行控制" },
];

function classifyResourceLock(resource: string): { label: string; cls: string } {
  const lower = String(resource || "").toLowerCase();
  if (lower.includes("env:") || lower.includes("stage") || lower.includes("prod") || lower.includes("deploy")) {
    return { label: "运行环境", cls: "badge-violet" };
  }
  if (lower.includes("repo:") || lower.includes("branch:") || lower.includes("git:") || lower.includes("worktree")) {
    return { label: "仓库/分支", cls: "badge-accent" };
  }
  if (lower.includes("port:") || lower.includes("device:") || lower.includes("usb") || lower.includes("com")) {
    return { label: "端口/设备", cls: "badge-cyan" };
  }
  if (lower.includes("quota:") || lower.includes("api:") || lower.includes("slot:")) {
    return { label: "配额槽位", cls: "badge-teal" };
  }
  if (lower.includes("file:") || lower.includes("dir:") || lower.includes("build:")) {
    return { label: "目录/产物", cls: "badge-emerald" };
  }
  return { label: "独占资源", cls: "" };
}

function formatRemainingSec(sec: number): string {
  if (sec <= 0) return "已到期";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export const LocksView: React.FC<{ embedded?: boolean }> = ({ embedded = false }) => {
  const overview = useRunStore((s) => s.overview);
  const refreshOverview = useRunStore((s) => s.refreshOverview);
  const selectRun = useRunStore((s) => s.selectRun);
  const showToast = useRunStore((s) => s.showToast);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);

  const locks = overview?.locks || [];
  const [search, setSearch] = useState("");
  const [filterTab, setFilterTab] = useState<"all" | "workflow" | "manual" | "expiring">("all");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyResource, setBusyResource] = useState<string | null>(null);
  const [pruning, setPruning] = useState(false);

  // Acquire / Reserve Lock modal
  const [acquireOpen, setAcquireOpen] = useState(false);
  const [newResource, setNewResource] = useState("");
  const [newReason, setNewReason] = useState("维护窗口 / 手动预占");
  const [newTtl, setNewTtl] = useState("1800");
  const [newForce, setNewForce] = useState(false);
  const [acquireStatus, setAcquireStatus] = useState<MorphButtonStatus>("idle");

  useEffect(() => {
    if (locks.length === 0) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [locks.length]);

  const enriched = useMemo(() => {
    return locks.map((lk) => {
      const owner = lk.owner_run_id || lk.run_id || "unknown";
      const isManual = owner === "manual" || owner.startsWith("manual:");
      const acqMs = lk.acquired_at ? Date.parse(lk.acquired_at) : NaN;
      const expMs = lk.expires_at ? Date.parse(lk.expires_at) : NaN;
      const remainingSec = Number.isFinite(expMs) ? Math.max(0, Math.round((expMs - nowMs) / 1000)) : null;
      const totalSec = Number.isFinite(expMs) && Number.isFinite(acqMs) ? Math.max(1, (expMs - acqMs) / 1000) : null;
      const pct = remainingSec !== null && totalSec !== null ? Math.max(0, Math.min(100, (remainingSec / totalSec) * 100)) : 100;
      const isExpiring = remainingSec !== null && remainingSec <= 300;
      const cat = classifyResourceLock(lk.resource);
      return { lk, owner, isManual, remainingSec, pct, isExpiring, cat };
    });
  }, [locks, nowMs]);

  const counts = useMemo(() => {
    let manual = 0;
    let workflow = 0;
    let expiring = 0;
    for (const item of enriched) {
      if (item.isManual) manual += 1;
      else workflow += 1;
      if (item.isExpiring) expiring += 1;
    }
    return { total: enriched.length, manual, workflow, expiring };
  }, [enriched]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enriched.filter((item) => {
      if (filterTab === "manual" && !item.isManual) return false;
      if (filterTab === "workflow" && item.isManual) return false;
      if (filterTab === "expiring" && !item.isExpiring) return false;
      if (!q) return true;
      return (
        item.lk.resource.toLowerCase().includes(q) ||
        item.owner.toLowerCase().includes(q) ||
        (item.lk.step_id || "").toLowerCase().includes(q) ||
        item.cat.label.toLowerCase().includes(q)
      );
    });
  }, [enriched, filterTab, search]);

  const handleRelease = async (resource: string) => {
    setBusyResource(resource);
    try {
      await api.releaseLock(resource);
      showToast(`已释放资源锁 ${resource}`, "ok");
      void refreshOverview();
    } catch (err: any) {
      showToast(err?.message || "释放失败", "error");
    } finally {
      setBusyResource(null);
    }
  };

  const handleRenew = async (resource: string) => {
    setBusyResource(resource);
    try {
      await api.renewLock(resource, 1800);
      showToast(`已为 ${resource} 续期 30 分钟`, "ok");
      void refreshOverview();
    } catch (err: any) {
      showToast(err?.message || "续期失败", "error");
    } finally {
      setBusyResource(null);
    }
  };

  const handlePrune = async () => {
    setPruning(true);
    try {
      const res = await api.pruneLocks();
      showToast(res.pruned > 0 ? `已清理 ${res.pruned} 条过期锁` : "当前无已过期资源锁", res.pruned > 0 ? "ok" : "info");
      void refreshOverview();
    } catch (err: any) {
      showToast(err?.message || "清理过期锁失败", "error");
    } finally {
      setPruning(false);
    }
  };

  const handleAcquireSubmit = async () => {
    const resName = newResource.trim();
    if (!resName) {
      showToast("请输入要锁定的资源标识（例如 env:staging 或 repo:main）", "error");
      return;
    }
    setAcquireStatus("loading");
    try {
      const res = await api.acquireLock({
        resource: resName,
        owner: "manual",
        reason: newReason.trim() || "手动预占 / 维护窗口",
        ttl_seconds: Number(newTtl) || 1800,
        force: newForce,
      });
      if (res.acquired) {
        setAcquireStatus("done");
        showToast(`已锁定资源 ${resName}`, "ok");
        void refreshOverview();
        window.setTimeout(() => {
          setAcquireStatus("idle");
          setAcquireOpen(false);
          setNewResource("");
          setNewForce(false);
        }, 650);
      } else {
        setAcquireStatus("idle");
        showToast(res.error || "资源已被占用，可勾选强制接管", "error");
      }
    } catch (err: any) {
      setAcquireStatus("idle");
      showToast(err?.message || "创建预占锁失败", "error");
    }
  };

  const innerContent = (
    <>
      {embedded ? (
        <div className="ade-settings-card-head">
          <div>
            <h3 style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Lock size={15} style={{ color: "var(--accent)" }} />
              <span>资源锁与并发保护</span>
            </h3>
            <p>防止多个任务同时抢占同一串口、硬件设备、目录或共享环境，支持临时锁定、续期与一键释放。</p>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              disabled={pruning}
              onClick={() => void handlePrune()}
            >
              {pruning ? <Loader2 size={12} className="spin" /> : <Trash2 size={12} />}
              <span>清理过期</span>
            </button>
            <button type="button" className="btn btn-xs btn-secondary" onClick={() => void refreshOverview()}>
              <RefreshCw size={12} />
              <span>刷新</span>
            </button>
            <button
              type="button"
              className="btn btn-xs btn-primary"
              data-testid="locks-acquire-open-btn"
              onClick={() => {
                setAcquireStatus("idle");
                setAcquireOpen(true);
              }}
            >
              <Plus size={12} />
              <span>新建锁定</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="ade-clean-head" style={{ alignItems: "center" }}>
          <div style={{ flex: "1 1 360px", minWidth: 0 }}>
            <h2 className="ade-clean-title">资源锁</h2>
            <p className="ade-clean-subtitle">
              防止多个任务同时抢占同一串口、硬件设备、目录或共享环境，支持临时锁定、续期与一键释放。
            </p>
          </div>
          <div className="ade-clean-actions" style={{ flexShrink: 0 }}>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={pruning}
              onClick={() => void handlePrune()}
            >
              {pruning ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
              <span>清理过期</span>
            </button>
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => void refreshOverview()}>
              <RefreshCw size={13} />
              <span>刷新</span>
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              data-testid="locks-acquire-open-btn"
              onClick={() => {
                setAcquireStatus("idle");
                setAcquireOpen(true);
              }}
            >
              <Plus size={13} />
              <span>新建锁定</span>
            </button>
          </div>
        </div>
      )}

      {/* KPI Overview Strip */}
      <div className="bot-kpi-strip cols-4">
        <div className="bot-kpi-card">
          <span className="bot-kpi-label">活跃资源锁</span>
          <div className="bot-kpi-value mono">
            <span className={`dot ${counts.total > 0 ? "online" : ""}`} />
            <strong>{counts.total}</strong>
            <span className="bot-kpi-sub">项独占受控</span>
          </div>
        </div>
        <div className="bot-kpi-card">
          <span className="bot-kpi-label">工作流持有</span>
          <div className="bot-kpi-value mono">
            <strong>{counts.workflow}</strong>
            <span className="bot-kpi-sub">自动并发互斥</span>
          </div>
        </div>
        <div className="bot-kpi-card">
          <span className="bot-kpi-label">手动预占维护</span>
          <div className="bot-kpi-value mono">
            <strong>{counts.manual}</strong>
            <span className="bot-kpi-sub">人工锁定窗口</span>
          </div>
        </div>
        <div className="bot-kpi-card">
          <span className="bot-kpi-label">即将到期</span>
          <div className="bot-kpi-value mono">
            <strong style={counts.expiring > 0 ? { color: "var(--amber)" } : undefined}>{counts.expiring}</strong>
            <span className="bot-kpi-sub">&lt; 5 分钟内过期</span>
          </div>
        </div>
      </div>

      {/* Filter & Search Bar */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
        <SlidingIndicatorTrack activeKey={filterTab} className="ade-pill-tabs">
          {([
            { id: "all", label: `全部 (${counts.total})` },
            { id: "workflow", label: `工作流 (${counts.workflow})` },
            { id: "manual", label: `手动预占 (${counts.manual})` },
            { id: "expiring", label: `临期 (${counts.expiring})` },
          ] as const).map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`ade-pill-tab ${filterTab === tab.id ? "active" : ""}`}
              onClick={() => setFilterTab(tab.id)}
            >
              <span>{tab.label}</span>
            </button>
          ))}
        </SlidingIndicatorTrack>

        <div style={{ position: "relative", minWidth: 220, flex: "0 1 280px" }}>
          <Search
            size={13}
            style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: "var(--text-subtle)", pointerEvents: "none" }}
          />
          <input
            type="text"
            className="input"
            style={{ paddingLeft: 30, height: 32 }}
            placeholder="搜索资源标识、持有者或原因..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="bot-empty-panel">
          <Unlock size={18} style={{ color: "var(--text-muted)", marginBottom: 4 }} />
          <div className="bot-empty-title">
            {locks.length === 0 ? "当前无活动资源锁" : "无匹配筛选条件的资源锁"}
          </div>
          <div className="bot-empty-desc">
            {locks.length === 0
              ? "当前所有设备、端口与共享环境均空闲可用；如需临时独占维护，点击「新建锁定」。"
              : "请调整筛选标签或搜索关键词。"}
          </div>
        </div>
      ) : (
        <div className="card-grid">
          {filtered.map(({ lk, owner, isManual, remainingSec, pct, isExpiring, cat }) => {
            const isBusy = busyResource === lk.resource;
            return (
              <div key={lk.resource} className="info-card ade-lock-card wf-blur-in" data-testid={`lock-card-${lk.resource}`}>
                <div className="ade-card-top" style={{ gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                    <Lock size={13} style={{ color: isExpiring ? "var(--amber)" : "var(--accent)", flexShrink: 0 }} />
                    <span
                      className="mono"
                      style={{
                        fontWeight: 600,
                        fontSize: 13,
                        minWidth: 0,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                      title={lk.resource}
                    >
                      {lk.resource}
                    </span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
                    <span className={`badge ${cat.cls}`} style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}>
                      {cat.label}
                    </span>
                    <span
                      className={`badge ${isManual ? "badge-amber" : "badge-emerald"}`}
                      style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}
                    >
                      {isManual ? "手动预占" : "工作流"}
                    </span>
                  </div>
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--text-secondary)" }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={owner}>
                      持有者：{owner}
                    </span>
                    {remainingSec !== null && (
                      <span
                        className="mono"
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                          fontSize: 11.5,
                          flexShrink: 0,
                          color: remainingSec <= 0 ? "var(--danger)" : isExpiring ? "var(--amber)" : "var(--text-muted)",
                        }}
                      >
                        <Clock size={11} />
                        <span>{remainingSec <= 0 ? "已到期" : `剩余 ${formatRemainingSec(remainingSec)}`}</span>
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={lk.step_id}>
                    步骤 / 原因：{lk.step_id || "-"}
                  </div>
                </div>

                {remainingSec !== null && (
                  <div className="ade-lock-ttl-bar" aria-hidden="true">
                    <div
                      className={`ade-lock-ttl-fill ${remainingSec <= 0 ? "is-expired" : isExpiring ? "is-warn" : ""}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                )}

                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, marginTop: 2 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    {!isManual && lk.run_id && (
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        onClick={() => {
                          void selectRun(lk.run_id);
                          setActiveTab("history");
                        }}
                      >
                        <ExternalLink size={11} />
                        <span>查看运行</span>
                      </button>
                    )}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <button
                      type="button"
                      className="btn btn-xs btn-secondary"
                      disabled={isBusy}
                      onClick={() => void handleRenew(lk.resource)}
                    >
                      <Clock size={11} />
                      <span>续期 +30m</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs btn-danger-tinted"
                      disabled={isBusy}
                      onClick={() => void handleRelease(lk.resource)}
                    >
                      <Unlock size={11} />
                      <span>强制释放</span>
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Native Top-Layer Acquire / Reserve Lock Modal (renders cleanly above Settings <dialog>) */}
      <ModalDialog
        open={acquireOpen}
        onClose={() => setAcquireOpen(false)}
        ariaLabel="新建独占资源预占锁"
      >
        <div className="ade-prog-modal" style={{ width: 500 }} data-testid="acquire-lock-modal">
          <div className="ade-prog-section-head">
            <strong style={{ fontSize: 15 }}>新建独占资源预占锁</strong>
            <button type="button" className="btn btn-xs btn-ghost" onClick={() => setAcquireOpen(false)}>
              <X size={14} />
            </button>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>快速填入常见资源模板：</span>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {LOCK_PRESETS.map((p) => (
                <button
                  key={p.value}
                  type="button"
                  className="btn btn-xs btn-secondary"
                  onClick={() => {
                    setNewResource(p.value);
                    setNewReason(p.reason);
                  }}
                >
                  <span className="mono">{p.label}</span>
                </button>
              ))}
            </div>
          </div>

          <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
            <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>资源标识（全局唯一键）</span>
            <input
              className="input mono"
              data-testid="acquire-lock-resource-input"
              placeholder="例如：env:staging / repo:main / port:8080 / quota:build"
              value={newResource}
              onChange={(e) => setNewResource(e.target.value)}
            />
          </label>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 160px", gap: 10 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
              <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>锁定用途 / 备注</span>
              <input
                className="input"
                placeholder="说明为何锁定该资源..."
                value={newReason}
                onChange={(e) => setNewReason(e.target.value)}
              />
            </label>
            <div style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
              <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>自动过期租约</span>
              <SelectPopover
                value={newTtl}
                options={LOCK_TTL_OPTIONS}
                onChange={(val) => setNewTtl(val)}
                size="md"
                minMenuWidth={200}
                ariaLabel="自动过期租约"
                testId="acquire-lock-ttl-select"
              />
            </div>
          </div>

          <label className="ade-prog-proj-check">
            <input
              type="checkbox"
              checked={newForce}
              onChange={(e) => setNewForce(e.target.checked)}
            />
            <span>若该资源已被其他任务占用，强制接管锁所有权</span>
          </label>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => setAcquireOpen(false)}>
              取消
            </button>
            <MorphActionButton
              status={acquireStatus}
              idleLabel="立即锁定"
              loadingLabel="锁定中…"
              doneLabel="已锁定"
              idleIcon={<Lock size={13} />}
              className="btn btn-sm btn-primary"
              disabled={!newResource.trim()}
              testId="acquire-lock-submit-btn"
              onClick={() => void handleAcquireSubmit()}
            />
          </div>
        </div>
      </ModalDialog>
    </>
  );

  if (embedded) {
    return (
      <section className="info-card ade-settings-card" data-testid="settings-locks-card">
        {innerContent}
      </section>
    );
  }

  return (
    <div className="secondary-view">
      <div className="ade-page-container">{innerContent}</div>
    </div>
  );
};
