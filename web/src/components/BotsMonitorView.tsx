import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  Bell,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  Edit3,
  Filter,
  FlaskConical,
  GitBranch,
  Inbox,
  MessageSquare,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Workflow,
  X,
  XCircle,
} from "lucide-react";
import { api } from "../api/client";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import type { BotDryRunResult, BotInfo, BotRunInfo, BotTemplateInfo } from "../types";
import { SelectPopover } from "./SelectPopover";
import { SlidingIndicatorTrack } from "./SlidingIndicatorTrack";

import {
  DELIVERY_LABELS,
  RUNTIME_STATUS_META,
  RUN_STATUS_META,
  TRIGGER_LABELS,
  defaultBotDraft,
  fmtDuration,
  fmtTime,
} from "../features/bots/constants";
import { BotDryRunModal } from "../features/bots/BotDryRunModal";

function matchCronFieldLocal(expr: string, value: number, minVal: number): boolean {
  for (const raw of expr.split(",")) {
    const part = raw.trim();
    if (!part) continue;
    const slashIdx = part.indexOf("/");
    const base = slashIdx >= 0 ? part.slice(0, slashIdx).trim() : part;
    const step = slashIdx >= 0 ? Math.max(1, parseInt(part.slice(slashIdx + 1).trim(), 10) || 1) : 1;
    if (base === "*") {
      if (value >= minVal && (value - minVal) % step === 0) return true;
      continue;
    }
    const dashIdx = base.indexOf("-");
    if (dashIdx >= 0) {
      const lo = parseInt(base.slice(0, dashIdx).trim(), 10);
      const hi = parseInt(base.slice(dashIdx + 1).trim(), 10);
      if (!Number.isNaN(lo) && !Number.isNaN(hi) && value >= lo && value <= hi && (value - lo) % step === 0) {
        return true;
      }
      continue;
    }
    const exact = parseInt(base, 10);
    if (!Number.isNaN(exact) && exact === value) return true;
  }
  return false;
}

function describeNextCronLocal(expr?: string | null): string | null {
  const clean = (expr || "").trim();
  if (!clean) return null;
  const fields = clean.split(/\s+/);
  if (fields.length !== 5) return null;
  const [minF, hourF, domF, monF, dowF] = fields;

  const now = new Date();
  const cursor = new Date(now.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  const maxMinutes = 8 * 24 * 60;
  for (let i = 0; i < maxMinutes; i += 1) {
    const min = cursor.getMinutes();
    const hour = cursor.getHours();
    const dom = cursor.getDate();
    const mon = cursor.getMonth() + 1;
    const dow = cursor.getDay();
    const dowOk = matchCronFieldLocal(dowF, dow, 0) || (dow === 0 && matchCronFieldLocal(dowF, 7, 0));
    if (
      matchCronFieldLocal(minF, min, 0) &&
      matchCronFieldLocal(hourF, hour, 0) &&
      matchCronFieldLocal(domF, dom, 1) &&
      matchCronFieldLocal(monF, mon, 1) &&
      dowOk
    ) {
      const hh = String(hour).padStart(2, "0");
      const mm = String(min).padStart(2, "0");
      const dayStartNow = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const dayStartHit = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate()).getTime();
      const dayDiff = Math.round((dayStartHit - dayStartNow) / 86_400_000);
      if (dayDiff === 0) return `今天 ${hh}:${mm}`;
      if (dayDiff === 1) return `明天 ${hh}:${mm}`;
      return `${String(mon).padStart(2, "0")}-${String(dom).padStart(2, "0")} ${hh}:${mm}`;
    }
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return null;
}

function formatFriendlyCron(expr?: string | null): string {
  const clean = (expr || "").trim();
  if (!clean) return "定时计划";
  const parts = clean.split(/\s+/);
  if (parts.length !== 5) return `定时 · ${clean}`;
  const [min, hour, dom, mon, dow] = parts;
  const pad2 = (s: string) => s.padStart(2, "0");
  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === "*" && mon === "*") {
    const hm = `${pad2(hour)}:${pad2(min)}`;
    if (dow === "*") return `每天 ${hm}`;
    if (dow === "1-5") return `工作日 ${hm}`;
    if (dow === "0,6" || dow === "6,0") return `周末 ${hm}`;
  }
  if (min.startsWith("*/") && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    return `每 ${min.slice(2)} 分钟`;
  }
  if (min === "0" && hour.startsWith("*/") && dom === "*" && mon === "*" && dow === "*") {
    return `每 ${hour.slice(2)} 小时`;
  }
  return `定时 · ${clean}`;
}

export const BotsMonitorView: React.FC = () => {
  const showToast = useRunStore((s) => s.showToast);
  const refreshOverview = useRunStore((s) => s.refreshOverview);
  const overview = useRunStore((s) => s.overview);
  const storeBots = useRunStore((s) => s.bots);
  const refreshBots = useRunStore((s) => s.refreshBots);
  const focusedBotId = useRunStore((s) => s.focusedBotId);
  const focusBot = useRunStore((s) => s.focusBot);
  const selectRun = useRunStore((s) => s.selectRun);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const setMode = useGraphStore((s) => s.setMode);
  const loadGraph = useGraphStore((s) => s.loadGraph);
  const selectThread = useWorkbenchStore((s) => s.selectThread);

  const [bots, setBots] = useState<BotInfo[]>([]);
  const [feed, setFeed] = useState<BotRunInfo[]>([]);
  const [templates, setTemplates] = useState<BotTemplateInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [triggeringBotId, setTriggeringBotId] = useState<string | null>(null);

  // Section tabs (Sentinel Management vs. Trigger Feed)
  const [activeSection, setActiveSection] = useState<"bots" | "feed">("bots");

  // Feed filters
  const [feedBotFilter, setFeedBotFilter] = useState<string>("");
  const [feedStatusFilter, setFeedStatusFilter] = useState<string>("");

  // Dry-run modal state
  const [dryRunTarget, setDryRunTarget] = useState<BotInfo | null>(null);
  const [drySampleFile, setDrySampleFile] = useState("");
  const [drySampleText, setDrySampleText] = useState("");
  const [dryExecuteTarget, setDryExecuteTarget] = useState(false);
  const [dryRunning, setDryRunning] = useState(false);
  const [dryResult, setDryResult] = useState<BotDryRunResult | null>(null);

  // Create / Edit modal state
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingBotId, setEditingBotId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<string, any>>(defaultBotDraft());
  const [nlPrompt, setNlPrompt] = useState("");
  const [generatingDraft, setGeneratingDraft] = useState(false);
  const [showAdvancedJson, setShowAdvancedJson] = useState(false);
  const [jsonText, setJsonText] = useState("");
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [savingBot, setSavingBot] = useState(false);

  const loadAll = async () => {
    setLoading(true);
    try {
      const [bRes, fRes, tRes] = await Promise.all([
        api.listBots(),
        api.listBotFeed({
          botId: feedBotFilter || undefined,
          status: feedStatusFilter || undefined,
          limit: 60,
        }),
        templates.length === 0 ? api.listBotTemplates() : Promise.resolve({ templates }),
      ]);
      setBots(bRes.bots || []);
      setFeed(fRes.feed || []);
      if (tRes.templates) setTemplates(tRes.templates);
      void refreshOverview();
    } catch (err: any) {
      showToast(err?.message || "加载哨兵监控失败", "error");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, [feedBotFilter, feedStatusFilter]);

  useEffect(() => {
    if (storeBots.length > 0) {
      setBots(storeBots);
    }
  }, [storeBots]);

  useEffect(() => {
    if (!editorOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector(".sp-popover, .model-picker-popover")) return;
        setEditorOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editorOpen]);

  useEffect(() => {
    if (!focusedBotId) return;
    setActiveSection("bots");
    const timer = window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(`[data-bot-id="${CSS.escape(focusedBotId)}"]`);
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [focusedBotId, bots.length]);

  const activeCount = useMemo(
    () => bots.filter((b) => b.effective_enabled).length,
    [bots]
  );

  const todayTotalHits = useMemo(
    () => bots.reduce((acc, b) => acc + (b.today_hits || 0), 0),
    [bots]
  );

  const handleToggle = async (botId: string, enabled: boolean) => {
    try {
      await api.toggleBot(botId, enabled);
      showToast(`哨兵 ${botId} 已${enabled ? "启用监听" : "暂停"}`, "ok");
      await Promise.all([loadAll(), refreshBots()]);
    } catch (err: any) {
      showToast(err?.message || "切换失败", "error");
    }
  };

  const handleTrigger = async (botId: string) => {
    setTriggeringBotId(botId);
    try {
      const rec = await api.triggerBot(botId);
      showToast(
        `哨兵 ${botId} 已触发 → ${RUN_STATUS_META[rec.status]?.label || rec.status}`,
        rec.status === "FAILED" ? "error" : "ok"
      );
      await Promise.all([loadAll(), refreshBots()]);
    } catch (err: any) {
      showToast(err?.message || "触发失败", "error");
    } finally {
      setTriggeringBotId(null);
    }
  };

  const handleDelete = async (botId: string) => {
    try {
      await api.deleteBot(botId);
      showToast(`已移除哨兵 ${botId}`, "ok");
      await Promise.all([loadAll(), refreshBots()]);
    } catch (err: any) {
      showToast(err?.message || "删除失败", "error");
    }
  };

  const handleTestNotify = async () => {
    try {
      await api.testNotification();
      showToast("已发送测试通知", "ok");
    } catch (err: any) {
      showToast(err?.message || "通知测试失败", "error");
    }
  };

  const openDryRun = (b: BotInfo) => {
    setDryRunTarget(b);
    setDrySampleFile("");
    setDrySampleText("");
    setDryExecuteTarget(false);
    setDryResult(null);
  };

  const runDryTest = async () => {
    if (!dryRunTarget) return;
    setDryRunning(true);
    try {
      const res = await api.dryRunBot(dryRunTarget.id, {
        sample_file: drySampleFile.trim() || undefined,
        sample_text: drySampleText.trim() || undefined,
        execute_target: dryExecuteTarget,
      });
      setDryResult(res);
      await Promise.all([loadAll(), refreshBots()]);
    } catch (err: any) {
      showToast(err?.message || "演练失败", "error");
    } finally {
      setDryRunning(false);
    }
  };

  const openCreateModal = (tplConfig?: Record<string, any>) => {
    const base = tplConfig ? JSON.parse(JSON.stringify(tplConfig)) : defaultBotDraft();
    setEditingBotId(null);
    setDraft(base);
    setJsonText(JSON.stringify(base, null, 2));
    setJsonError(null);
    setShowAdvancedJson(false);
    setNlPrompt("");
    setEditorOpen(true);
  };

  const openEditModal = (b: BotInfo) => {
    const clean = {
      id: b.id,
      name: b.name,
      description: b.description || "",
      enabled: b.effective_enabled,
      trigger: { ...b.trigger },
      prefilter: b.prefilter || {
        enabled: false,
        filename_glob: "",
        keywords: [],
        regex: "",
        min_matches: 1,
      },
      target: { ...b.target },
      delivery: b.delivery || { mode: "gate_review", notify_desktop: true },
      policy: { ...b.policy },
      notify_on: b.notify_on || ["waiting_human", "failed"],
    };
    setEditingBotId(b.id);
    setDraft(clean);
    setJsonText(JSON.stringify(clean, null, 2));
    setJsonError(null);
    setShowAdvancedJson(false);
    setNlPrompt("");
    setEditorOpen(true);
  };

  const updateDraft = (updater: (prev: Record<string, any>) => Record<string, any>) => {
    setDraft((prev) => {
      const next = updater(prev);
      setJsonText(JSON.stringify(next, null, 2));
      setJsonError(null);
      return next;
    });
  };

  const handleGenerateFromPrompt = async () => {
    if (!nlPrompt.trim()) return;
    setGeneratingDraft(true);
    try {
      const res = await api.generateBotDraft(nlPrompt.trim());
      setDraft(res.draft);
      setJsonText(JSON.stringify(res.draft, null, 2));
      setJsonError(null);
      showToast("已根据你的描述生成自动化任务草案，可按需微调", "ok");
    } catch (err: any) {
      showToast(err?.message || "生成草案失败", "error");
    } finally {
      setGeneratingDraft(false);
    }
  };

  const handleSaveBot = async () => {
    setSavingBot(true);
    try {
      let payload = draft;
      if (showAdvancedJson) {
        try {
          payload = JSON.parse(jsonText);
        } catch (e: any) {
          setJsonError(e?.message || "JSON 语法错误");
          setSavingBot(false);
          return;
        }
      }
      if (editingBotId) {
        await api.updateBot(editingBotId, payload);
        showToast(`已更新哨兵 ${editingBotId}`, "ok");
      } else {
        await api.createBot(payload);
        showToast(`已创建哨兵 ${payload.id}`, "ok");
      }
      setEditorOpen(false);
      await Promise.all([loadAll(), refreshBots()]);
    } catch (err: any) {
      showToast(err?.message || "保存哨兵失败", "error");
    } finally {
      setSavingBot(false);
    }
  };

  const jumpToRun = async (runId: string) => {
    const rec = await selectRun(runId);
    if (rec?.workflow_id) {
      await loadGraph(rec.workflow_id);
    }
    setMode("run");
    setActiveTab("studio");
  };

  const jumpToThread = (sessionId: string) => {
    selectThread(sessionId);
    setActiveTab("threads");
  };

  const jumpToInbox = () => {
    setActiveTab("inbox");
  };

  const botFilterOptions = useMemo(
    () => [
      { value: "", label: "全部哨兵" },
      ...bots.map((b) => ({ value: b.id, label: b.name, subtitle: b.id })),
    ],
    [bots]
  );

  const statusFilterOptions = [
    { value: "", label: "全部状态" },
    { value: "SUCCEEDED", label: "成功" },
    { value: "WAITING_HUMAN", label: "待人工审批" },
    { value: "FILTERED", label: "预过滤拦截" },
    { value: "FAILED", label: "失败" },
    { value: "SKIPPED", label: "冷却跳过" },
  ];

  return (
    <div className="secondary-view bot-monitor-view">
      <div className="bot-monitor-shell">
        {/* Page Header */}
        <div className="bot-monitor-header">
          <div className="bot-monitor-title-block">
            <div className="bot-monitor-title-row">
              <span className="bot-monitor-icon-badge">
                <Bot size={16} />
              </span>
              <h2>自动化任务</h2>
            </div>
            <p className="bot-monitor-subtitle">
              按定时计划、文件变动或外部消息自动运行任务，命中条件才启动 AI，省心又省额度。
            </p>
          </div>
          <div className="bot-monitor-actions">
            <button type="button" className="btn btn-sm btn-secondary" disabled={loading} onClick={() => void loadAll()}>
              <RefreshCw size={13} className={loading ? "spin" : ""} />
              <span>刷新</span>
            </button>
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => void handleTestNotify()}>
              <Bell size={13} />
              <span>测试通知</span>
            </button>
            <button type="button" className="btn btn-sm btn-primary" onClick={() => openCreateModal()}>
              <Plus size={13} />
              <span>新建任务</span>
            </button>
          </div>
        </div>

        {/* Compact Telemetry KPI Strip */}
        <div className="bot-kpi-strip">
          <div className="bot-kpi-card" onClick={() => setActiveSection("bots")}>
            <span className="bot-kpi-label">运行中任务</span>
            <div className="bot-kpi-value mono">
              <span className={`dot ${activeCount > 0 ? "online" : ""}`} />
              <strong>{activeCount}</strong>
              <span className="bot-kpi-sub">/ {bots.length} 个已配置</span>
            </div>
          </div>
          <div className="bot-kpi-card" onClick={() => setActiveSection("feed")}>
            <span className="bot-kpi-label">今日触发次数</span>
            <div className="bot-kpi-value mono">
              <strong>{todayTotalHits}</strong>
              <span className="bot-kpi-sub">次命中</span>
            </div>
          </div>
          <div className="bot-kpi-card" onClick={() => setActiveSection("feed")}>
            <span className="bot-kpi-label">执行记录</span>
            <div className="bot-kpi-value mono">
              <strong>{feed.length}</strong>
              <span className="bot-kpi-sub">条记录</span>
            </div>
          </div>
        </div>

        {/* Clean Section Switcher (matches Plugins & Settings tabs) */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <SlidingIndicatorTrack activeKey={activeSection} className="ade-pill-tabs" role="tablist" ariaLabel="自动化任务视图">
            <button
              type="button"
              role="tab"
              aria-selected={activeSection === "bots"}
              className={`ade-pill-tab ${activeSection === "bots" ? "active" : ""}`}
              onClick={() => setActiveSection("bots")}
            >
              <Bot size={13} />
              <span>自动任务</span>
              <span className="badge mono" style={{ height: 17, padding: "0 5px", fontSize: 10.5 }}>{bots.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeSection === "feed"}
              className={`ade-pill-tab ${activeSection === "feed" ? "active" : ""}`}
              onClick={() => setActiveSection("feed")}
            >
              <Activity size={13} />
              <span>触发记录</span>
              <span className="badge mono" style={{ height: 17, padding: "0 5px", fontSize: 10.5 }}>{feed.length}</span>
            </button>
          </SlidingIndicatorTrack>
          {activeSection === "feed" && (
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <SelectPopover
                value={feedBotFilter}
                options={botFilterOptions}
                onChange={setFeedBotFilter}
                size="sm"
                placeholder="筛选任务"
              />
              <SelectPopover
                value={feedStatusFilter}
                options={statusFilterOptions}
                onChange={setFeedStatusFilter}
                size="sm"
                placeholder="筛选状态"
              />
            </div>
          )}
        </div>

        {/* Tab 1: Sentinel Status Cards */}
        {activeSection === "bots" && (
        <div className="bot-section-block">
          {bots.length === 0 ? (
            <div className="info-card bot-empty-panel">
              <span className="bot-empty-icon">
                <Bot size={18} />
              </span>
              <div className="bot-empty-title">还没有配置自动化任务</div>
              <div className="bot-empty-desc">
                点击「新建任务」，直接选用预设模板或用一句话描述想自动完成的事情。
              </div>
              <button type="button" className="btn btn-sm btn-primary" onClick={() => openCreateModal()}>
                <Plus size={13} />
                <span>新建第一个任务</span>
              </button>
            </div>
          ) : (
            <div className="bot-sentinel-grid">
          {bots.map((b) => {
            const rt = RUNTIME_STATUS_META[b.runtime_status || (b.effective_enabled ? "watching" : "paused")] ||
              RUNTIME_STATUS_META.paused;
            const pf = b.prefilter;
            const pfActive = Boolean(
              pf && (pf.enabled || pf.filename_glob || (pf.keywords && pf.keywords.length > 0) || pf.regex)
            );
            const deliveryMode = b.delivery?.mode || "gate_review";
            const lastRun = b.recent_runs?.[0];

            return (
              <div
                key={b.id}
                data-bot-id={b.id}
                className={`info-card bot-sentinel-card ${focusedBotId === b.id ? "is-focused" : ""}`}
                onClick={() => focusBot(b.id)}
              >
                <div className="ade-card-top">
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    <span className={`dot ${rt.dotClass}`} />
                    <span style={{ fontWeight: 600, fontSize: 14, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {b.name}
                    </span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                    <span className={`badge ${rt.badgeClass}`}>{rt.label}</span>
                    <button
                      type="button"
                      className={`btn btn-xs ${b.effective_enabled ? "btn-secondary" : "btn-tinted"}`}
                      title={b.effective_enabled ? "暂停监听" : "开启监听"}
                      onClick={() => void handleToggle(b.id, !b.effective_enabled)}
                    >
                      {b.effective_enabled ? <Pause size={11} /> : <Play size={11} />}
                      <span>{b.effective_enabled ? "暂停" : "启用"}</span>
                    </button>
                  </div>
                </div>

                <div style={{ fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.5 }}>
                  {b.description || b.id}
                </div>

                {/* 4-Stage Pipeline Capsule */}
                <div className="bot-pipeline-strip mono">
                  <span
                    className="bot-pipe-pill"
                    title={b.trigger.kind === "cron" && b.trigger.cron ? `本地时间定时：${b.trigger.cron}` : undefined}
                  >
                    <Clock size={10} />
                    <span>
                      {b.trigger.kind === "cron" && b.trigger.cron
                        ? formatFriendlyCron(b.trigger.cron)
                        : TRIGGER_LABELS[b.trigger.kind] || b.trigger.kind}
                    </span>
                  </span>
                  <ArrowRight size={10} className="bot-pipe-arrow" />
                  <span
                    className={`bot-pipe-pill ${pfActive ? "is-active" : ""}`}
                    title={
                      pfActive
                        ? pf?.keywords?.length
                          ? `关键词过滤：${pf.keywords.join(" / ")}`
                          : pf?.regex
                            ? `正则过滤：${pf.regex}`
                            : `文件名过滤：${pf?.filename_glob}`
                        : "直接放行"
                    }
                  >
                    <Filter size={10} />
                    <span>
                      {pfActive
                        ? pf?.keywords?.length
                          ? `过滤:${pf.keywords.slice(0, 2).join("/")}`
                          : pf?.regex
                            ? "正则过滤"
                            : `Glob:${pf?.filename_glob}`
                        : "直接放行"}
                    </span>
                  </span>
                  <ArrowRight size={10} className="bot-pipe-arrow" />
                  <span
                    className="bot-pipe-pill is-accent"
                    title={b.target.kind === "workflow" ? b.target.workflow_id || "workflow" : b.target.provider_id || "agent"}
                  >
                    <Cpu size={10} />
                    <span>
                      {b.target.kind === "workflow"
                        ? overview?.workflows?.find((w) => w.id === b.target.workflow_id)?.name ||
                          b.target.workflow_id ||
                          "workflow"
                        : b.target.provider_id || "agent"}
                    </span>
                  </span>
                  <ArrowRight size={10} className="bot-pipe-arrow" />
                  <span className="bot-pipe-pill">
                    <Inbox size={10} />
                    <span>{DELIVERY_LABELS[deliveryMode] || deliveryMode}</span>
                  </span>
                </div>

                {/* Runtime Telemetry Row */}
                <div className="bot-telemetry-row mono" style={{ flexWrap: "wrap", rowGap: 4 }}>
                  <span>今日命中: <strong>{b.today_hits ?? 0}</strong></span>
                  {b.trigger.kind === "cron" && b.trigger.cron && (
                    <span>下次触发: <strong>{describeNextCronLocal(b.trigger.cron) || b.trigger.cron}</strong></span>
                  )}
                  <span>冷却: {b.policy.cooldown_sec}s</span>
                  <span>心跳: {b.last_heartbeat_at ? fmtTime(b.last_heartbeat_at).slice(11) : "待机"}</span>
                </div>

                {b.last_error && (
                  <div className="bot-error-banner">
                    <ShieldAlert size={12} />
                    <span>{b.last_error}</span>
                  </div>
                )}

                {lastRun && (
                  <div className="bot-last-run mono">
                    <span className={`badge ${RUN_STATUS_META[lastRun.status]?.badgeClass || ""}`}>
                      {RUN_STATUS_META[lastRun.status]?.label || lastRun.status}
                    </span>
                    <span className="bot-last-run-text" style={{ flex: 1, minWidth: 0 }}>{lastRun.summary}</span>
                    {lastRun.run_id && (
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        style={{ flexShrink: 0 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          void (async () => {
                            const rec = await selectRun(lastRun.run_id!);
                            const wfId = rec?.workflow_id || b.target.workflow_id;
                            if (wfId) await loadGraph(wfId);
                            setMode("run");
                            setActiveTab("studio");
                          })();
                        }}
                      >
                        <span>查看监控</span>
                      </button>
                    )}
                  </div>
                )}

                {/* Card Actions */}
                <div className="bot-card-footer">
                  <div className="bot-card-footer-left">
                    <button
                      type="button"
                      className="btn btn-xs btn-tinted"
                      title="模拟执行一次，检查触发与过滤条件，不会产生实际改动"
                      onClick={() => openDryRun(b)}
                    >
                      <FlaskConical size={11} />
                      <span>试运行</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs btn-secondary"
                      disabled={triggeringBotId === b.id}
                      onClick={() => void handleTrigger(b.id)}
                    >
                      {triggeringBotId === b.id ? <RefreshCw size={11} className="spin" /> : <Play size={11} />}
                      <span>{triggeringBotId === b.id ? "触发中" : "立即触发"}</span>
                    </button>
                  </div>
                  <div className="bot-card-footer-right">
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      onClick={() => openEditModal(b)}
                    >
                      <Edit3 size={11} />
                      <span>编辑</span>
                    </button>
                    {b.target.workflow_id && (
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        onClick={() => {
                          void loadGraph(b.target.workflow_id!);
                          setActiveTab("studio");
                        }}
                      >
                        <Workflow size={11} />
                        <span>工作流</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost bot-del-btn"
                      title="删除哨兵"
                      onClick={() => void handleDelete(b.id)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
        </div>
        )}

        {/* Tab 2: Unified Trigger Feed */}
        {activeSection === "feed" && (
        <div className="bot-feed-section">

          {feed.length === 0 ? (
            <div className="info-card bot-empty-panel">
              <span className="bot-empty-icon">
                <Activity size={17} />
              </span>
              <div className="bot-empty-title">暂无触发记录</div>
              <div className="bot-empty-desc">
                点击任意任务卡片上的「试运行」，即可在不影响正式数据的情况下先验证运行效果。
              </div>
            </div>
          ) : (
          <div className="bot-feed-list">
            {feed.map((item) => {
              const stMeta = RUN_STATUS_META[item.status] || { label: item.status, badgeClass: "" };
              const pfPassed = item.prefilter_matched !== false;
              const runId = item.run_id || (item.target_kind === "workflow" ? item.target_ref_id : null);
              const sessionId = item.session_id || (item.target_kind === "agent_thread" ? item.target_ref_id : null);

              return (
                <div key={item.bot_run_id} className="bot-feed-row">
                  <div className="bot-feed-row-top">
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <span className={`badge ${stMeta.badgeClass}`}>{stMeta.label}</span>
                      {item.is_dry_run && <span className="badge badge-violet">演练</span>}
                      <span className={`badge ${pfPassed ? "badge-emerald" : ""}`}>
                        {pfPassed ? "预过滤 PASS" : "预过滤 BLOCKED"}
                      </span>
                      <strong style={{ fontSize: 12.5 }}>{item.bot_name || item.bot_id}</strong>
                      <span className="mono" style={{ fontSize: 11, color: "var(--text-subtle)" }}>
                        {TRIGGER_LABELS[item.trigger_kind] || item.trigger_kind}
                        {item.trigger_detail ? ` · ${item.trigger_detail}` : ""}
                      </span>
                    </div>
                    <div className="mono" style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 11, color: "var(--text-subtle)", flexShrink: 0 }}>
                      <span>{fmtDuration(item.duration_ms)}</span>
                      <span>{fmtTime(item.created_at)}</span>
                    </div>
                  </div>

                  <div className="bot-feed-summary">
                    <span>{item.summary}</span>
                    {item.prefilter_detail && (
                      <span className="mono" style={{ fontSize: 11, color: "var(--text-subtle)", marginLeft: 8 }}>
                        ({item.prefilter_detail})
                      </span>
                    )}
                  </div>

                  {(sessionId || runId || item.status === "WAITING_HUMAN") && (
                    <div className="bot-feed-actions">
                      {sessionId && (
                        <button
                          type="button"
                          className="btn btn-xs btn-tinted"
                          onClick={() => jumpToThread(sessionId)}
                        >
                          <MessageSquare size={11} />
                          <span>进入关联会话</span>
                        </button>
                      )}
                      {item.status === "WAITING_HUMAN" && (
                        <button
                          type="button"
                          className="btn btn-xs btn-amber"
                          onClick={jumpToInbox}
                        >
                          <Inbox size={11} />
                          <span>前往审批</span>
                        </button>
                      )}
                      {runId && (
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          onClick={() => void jumpToRun(runId)}
                        >
                          <ArrowUpRight size={11} />
                          <span>查看运行详情</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        </div>
        )}
      </div>

      {/* Dry-Run Modal */}
      {dryRunTarget && (
        <BotDryRunModal
          target={dryRunTarget}
          sampleFile={drySampleFile}
          sampleText={drySampleText}
          executeTarget={dryExecuteTarget}
          running={dryRunning}
          result={dryResult}
          onChangeSampleFile={setDrySampleFile}
          onChangeSampleText={setDrySampleText}
          onChangeExecuteTarget={setDryExecuteTarget}
          onRun={() => void runDryTest()}
          onClose={() => setDryRunTarget(null)}
        />
      )}

      {/* Create / Edit Sentinel Modal */}
      {editorOpen && createPortal(
        <div className="modal-backdrop" onClick={() => setEditorOpen(false)}>
          <div className="modal-card" role="dialog" aria-modal="true" aria-label={editingBotId ? `编辑哨兵：${editingBotId}` : "新建后台哨兵"} style={{ width: 680, maxWidth: "95vw", maxHeight: "90vh" }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div className="modal-title">
                <Bot size={16} style={{ color: "var(--emerald)", flexShrink: 0 }} />
                <span>{editingBotId ? `编辑哨兵：${editingBotId}` : "新建后台哨兵"}</span>
              </div>
              <button type="button" className="btn btn-xs btn-ghost" aria-label="关闭" onClick={() => setEditorOpen(false)}>
                <X size={15} />
              </button>
            </div>

            <div className="modal-body" style={{ overflowY: "auto", display: "flex", flexDirection: "column", gap: 14 }}>
              {/* Templates & Natural Language Quick Builder (Create mode only) */}
              {!editingBotId && (
                <>
                  <div>
                    <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-subtle)", marginBottom: 6 }}>
                      快速从模板开始
                    </div>
                    <div className="bot-template-grid">
                      {templates.map((tpl) => (
                        <button
                          key={tpl.template_id}
                          type="button"
                          className="bot-template-card"
                          onClick={() => {
                            const cloned = JSON.parse(JSON.stringify(tpl.config));
                            setDraft(cloned);
                            setJsonText(JSON.stringify(cloned, null, 2));
                            setJsonError(null);
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                            <span style={{ fontWeight: 600, fontSize: 12.5 }}>{tpl.name}</span>
                            <span className="badge">{tpl.category}</span>
                          </div>
                          <div style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.45, textAlign: "left" }}>
                            {tpl.summary}
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="bot-nl-box">
                    <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600 }}>
                      <Sparkles size={13} style={{ color: "var(--accent)" }} />
                      <span>一句话生成自动化任务</span>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <input
                        className="input"
                        value={nlPrompt}
                        onChange={(e) => setNlPrompt(e.target.value)}
                        placeholder="例如：监听 logs 目录的 *.log 文件，出现 ERROR 或 TIMEOUT 时走审批流"
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void handleGenerateFromPrompt();
                        }}
                      />
                      <button
                        type="button"
                        className="btn btn-sm btn-tinted"
                        disabled={generatingDraft || !nlPrompt.trim()}
                        onClick={() => void handleGenerateFromPrompt()}
                      >
                        {generatingDraft ? "生成中..." : "生成草案"}
                      </button>
                    </div>
                  </div>
                </>
              )}

              {/* Guided 4-Stage Form */}
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <div className="form-field">
                  <label>哨兵 ID（唯一英文标识）</label>
                  <input
                    className="input mono"
                    value={draft.id || ""}
                    disabled={Boolean(editingBotId)}
                    onChange={(e) => updateDraft((p) => ({ ...p, id: e.target.value }))}
                  />
                </div>
                <div className="form-field">
                  <label>显示名称</label>
                  <input
                    className="input"
                    value={draft.name || ""}
                    onChange={(e) => updateDraft((p) => ({ ...p, name: e.target.value }))}
                  />
                </div>
              </div>

              <div className="form-field">
                <label>用途描述</label>
                <input
                  className="input"
                  value={draft.description || ""}
                  onChange={(e) => updateDraft((p) => ({ ...p, description: e.target.value }))}
                />
              </div>

              {/* Stage 1: Trigger */}
              <div className="bot-stage-box">
                <div className="bot-stage-title">1. 触发源 (Trigger)</div>
                <div style={{ display: "grid", gridTemplateColumns: "180px 1fr", gap: 10, alignItems: "end" }}>
                  <div className="form-field">
                    <label>触发类型</label>
                    <SelectPopover
                      value={draft.trigger?.kind || "file_watch"}
                      options={[
                        { value: "file_watch", label: "文件目录监听", subtitle: "file_watch" },
                        { value: "cron", label: "Cron 定时计划", subtitle: "cron" },
                        { value: "git_watch", label: "Git 提交监听", subtitle: "git_watch" },
                        { value: "webhook", label: "HTTP Webhook", subtitle: "webhook" },
                        { value: "manual", label: "仅手动触发", subtitle: "manual" },
                      ]}
                      onChange={(v) => updateDraft((p) => ({ ...p, trigger: { ...p.trigger, kind: v } }))}
                    />
                  </div>

                  {draft.trigger?.kind === "file_watch" && (
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 120px", gap: 8 }}>
                      <div className="form-field">
                        <label>监听目录</label>
                        <input
                          className="input mono"
                          value={draft.trigger?.watch_dir || ""}
                          onChange={(e) =>
                            updateDraft((p) => ({ ...p, trigger: { ...p.trigger, watch_dir: e.target.value } }))
                          }
                        />
                      </div>
                      <div className="form-field">
                        <label>文件 Glob</label>
                        <input
                          className="input mono"
                          value={draft.trigger?.glob || "*"}
                          onChange={(e) =>
                            updateDraft((p) => ({ ...p, trigger: { ...p.trigger, glob: e.target.value } }))
                          }
                        />
                      </div>
                    </div>
                  )}

                  {draft.trigger?.kind === "cron" && (
                    <div className="form-field">
                      <label>5 段式 Cron 表达式（分 时 日 月 周）</label>
                      <input
                        className="input mono"
                        value={draft.trigger?.cron || "0 9 * * 1-5"}
                        onChange={(e) =>
                          updateDraft((p) => ({ ...p, trigger: { ...p.trigger, cron: e.target.value } }))
                        }
                      />
                    </div>
                  )}

                  {draft.trigger?.kind === "git_watch" && (
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 120px", gap: 8 }}>
                      <div className="form-field">
                        <label>Git 仓库目录</label>
                        <input
                          className="input mono"
                          value={draft.trigger?.git_repo_dir || "${ORLO_ROOT}"}
                          onChange={(e) =>
                            updateDraft((p) => ({ ...p, trigger: { ...p.trigger, git_repo_dir: e.target.value } }))
                          }
                        />
                      </div>
                      <div className="form-field">
                        <label>分支</label>
                        <input
                          className="input mono"
                          value={draft.trigger?.git_branch || "main"}
                          onChange={(e) =>
                            updateDraft((p) => ({ ...p, trigger: { ...p.trigger, git_branch: e.target.value } }))
                          }
                        />
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Stage 2: Prefilter */}
              <div className="bot-stage-box">
                <div className="bot-stage-title" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span>2. 零成本预过滤 (Prefilter)</span>
                  <label style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 400, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={Boolean(draft.prefilter?.enabled)}
                      onChange={(e) =>
                        updateDraft((p) => ({ ...p, prefilter: { ...p.prefilter, enabled: e.target.checked } }))
                      }
                    />
                    <span>启用预过滤（未命中不唤醒 Agent）</span>
                  </label>
                </div>
                {draft.prefilter?.enabled && (
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 90px", gap: 8 }}>
                    <div className="form-field">
                      <label>关键词（逗号分隔）</label>
                      <input
                        className="input mono"
                        value={(draft.prefilter?.keywords || []).join(", ")}
                        onChange={(e) =>
                          updateDraft((p) => ({
                            ...p,
                            prefilter: {
                              ...p.prefilter,
                              keywords: e.target.value
                                .split(",")
                                .map((s) => s.trim())
                                .filter(Boolean),
                            },
                          }))
                        }
                        placeholder="FAIL, ERROR, TIMEOUT"
                      />
                    </div>
                    <div className="form-field">
                      <label>正则表达式（可选）</label>
                      <input
                        className="input mono"
                        value={draft.prefilter?.regex || ""}
                        onChange={(e) =>
                          updateDraft((p) => ({ ...p, prefilter: { ...p.prefilter, regex: e.target.value } }))
                        }
                        placeholder="err_code=[1-9]\d+"
                      />
                    </div>
                    <div className="form-field">
                      <label>最小命中数</label>
                      <input
                        className="input mono"
                        type="number"
                        min={1}
                        value={draft.prefilter?.min_matches ?? 1}
                        onChange={(e) =>
                          updateDraft((p) => ({
                            ...p,
                            prefilter: { ...p.prefilter, min_matches: Math.max(1, Number(e.target.value) || 1) },
                          }))
                        }
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Stage 3 & 4: Runner + Delivery */}
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <div className="bot-stage-box">
                  <div className="bot-stage-title">3. 执行器 (Runner)</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <SelectPopover
                      value={draft.target?.kind || "workflow"}
                      options={[
                        { value: "workflow", label: "工作流图谱 (Workflow)" },
                        { value: "agent_thread", label: "ACP Agent 对话会话" },
                      ]}
                      onChange={(v) => updateDraft((p) => ({ ...p, target: { ...p.target, kind: v } }))}
                    />
                    {draft.target?.kind === "workflow" ? (
                      <input
                        className="input mono"
                        value={draft.target?.workflow_id || ""}
                        onChange={(e) =>
                          updateDraft((p) => ({ ...p, target: { ...p.target, workflow_id: e.target.value } }))
                        }
                        placeholder="工作流 ID，如 pr_code_audit"
                      />
                    ) : (
                      <input
                        className="input mono"
                        value={draft.target?.provider_id || "dsh-acp"}
                        onChange={(e) =>
                          updateDraft((p) => ({ ...p, target: { ...p.target, provider_id: e.target.value } }))
                        }
                        placeholder="ACP 引擎 ID，如 dsh-acp"
                      />
                    )}
                  </div>
                </div>

                <div className="bot-stage-box">
                  <div className="bot-stage-title">4. 交付动作 (Delivery) & 冷却</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <SelectPopover
                      value={draft.delivery?.mode || "gate_review"}
                      options={[
                        { value: "gate_review", label: "送入 L2 审批门", subtitle: "gate_review" },
                        { value: "open_session", label: "自动打开关联会话", subtitle: "open_session" },
                        { value: "silent_log", label: "仅静默记录日志", subtitle: "silent_log" },
                      ]}
                      onChange={(v) => updateDraft((p) => ({ ...p, delivery: { ...p.delivery, mode: v } }))}
                    />
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span style={{ fontSize: 12, color: "var(--text-muted)", flexShrink: 0 }}>冷却秒数</span>
                      <input
                        className="input mono"
                        type="number"
                        min={0}
                        value={draft.policy?.cooldown_sec ?? 60}
                        onChange={(e) =>
                          updateDraft((p) => ({
                            ...p,
                            policy: { ...p.policy, cooldown_sec: Math.max(0, Number(e.target.value) || 0) },
                          }))
                        }
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* Collapsible Advanced JSON */}
              <div>
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  onClick={() => setShowAdvancedJson((v) => !v)}
                >
                  {showAdvancedJson ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <span>高级 JSON 配置</span>
                </button>
                {showAdvancedJson && (
                  <div style={{ marginTop: 6 }}>
                    <textarea
                      className="input mono"
                      rows={10}
                      value={jsonText}
                      onChange={(e) => {
                        setJsonText(e.target.value);
                        setJsonError(null);
                      }}
                    />
                    {jsonError && (
                      <div style={{ color: "var(--danger)", fontSize: 11.5, marginTop: 4 }}>{jsonError}</div>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="modal-footer">
              <button type="button" className="btn btn-sm" onClick={() => setEditorOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={savingBot || !draft.id?.trim() || !draft.name?.trim()}
                onClick={() => void handleSaveBot()}
              >
                <GitBranch size={13} />
                <span>{savingBot ? "保存中..." : editingBotId ? "保存修改" : "创建哨兵"}</span>
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
};
