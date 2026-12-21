import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Play,
  Plus,
  Search,
  Sparkles,
  Terminal,
  Workflow,
  X,
} from "lucide-react";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import type { RunStatus, RunSummary, WorkflowMeta } from "../types";

type WorkflowCategory = "all" | "deterministic" | "ai" | "swarm";
type ConcreteCategory = Exclude<WorkflowCategory, "all">;

interface CategoryMeta {
  label: string;
  tone: string;
  Icon: React.FC<{ size?: number; style?: React.CSSProperties; className?: string }>;
}

const CATEGORY_META: Record<ConcreteCategory, CategoryMeta> = {
  deterministic: { label: "零 LLM", tone: "tone-emerald", Icon: Terminal },
  ai: { label: "AI 混合", tone: "tone-violet", Icon: Sparkles },
  swarm: { label: "Swarm", tone: "tone-amber", Icon: Bot },
};

const CATEGORY_ORDER: ConcreteCategory[] = ["deterministic", "ai", "swarm"];

function classifyWorkflow(wf: Pick<WorkflowMeta, "tags" | "has_ai_nodes" | "steps">): ConcreteCategory {
  const tags = wf.tags || [];
  const steps = wf.steps || [];
  if (
    tags.some((t) => /swarm|bot|multi.?agent/i.test(t)) ||
    steps.some((s) => s.kind === "bot_unit")
  ) {
    return "swarm";
  }
  if (
    Boolean(wf.has_ai_nodes) ||
    steps.some((s) => s.kind === "agent_skill" || s.kind === "agent_router")
  ) {
    return "ai";
  }
  return "deterministic";
}

function hasL2Gate(wf: Pick<WorkflowMeta, "steps">): boolean {
  return (wf.steps || []).some((s) => s.risk === "L2" || s.kind === "gate");
}

function formatRelativeTime(iso?: string | null): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}-${dd}`;
}

function formatRunStatus(status: RunStatus): { label: string; tone: string } {
  switch (status) {
    case "SUCCEEDED":
      return { label: "成功", tone: "emerald" };
    case "RUNNING":
    case "PENDING":
      return { label: "运行中", tone: "accent" };
    case "WAITING_HUMAN":
      return { label: "待审批", tone: "amber" };
    case "WAITING_AI":
      return { label: "待 AI", tone: "violet" };
    case "FAILED":
    case "REJECTED":
      return { label: "失败", tone: "danger" };
    case "CANCELLED":
    default:
      return { label: "已取消", tone: "muted" };
  }
}

export const WorkflowSwitcher: React.FC = () => {
  const activeGraph = useGraphStore((s) => s.activeGraph);
  const isDirty = useGraphStore((s) => s.isDirty);
  const loadGraph = useGraphStore((s) => s.loadGraph);
  const createBlankGraph = useGraphStore((s) => s.createBlankGraph);

  const overview = useRunStore((s) => s.overview);
  const runs = useRunStore((s) => s.runs);
  const openLaunchModal = useRunStore((s) => s.openLaunchModal);
  const setSkillImportOpen = useRunStore((s) => s.setSkillImportOpen);
  const showToast = useRunStore((s) => s.showToast);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<WorkflowCategory>("all");
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number; width: number; maxHeight: number }>({
    top: 0,
    left: 0,
    width: 640,
    maxHeight: 460,
  });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const workflows = overview?.workflows || [];

  const runStats = useMemo(() => {
    const map = new Map<string, { count: number; lastRun?: RunSummary; lastTs: number }>();
    for (const run of runs) {
      const wfId = run.workflow_id;
      if (!wfId) continue;
      const ts = Date.parse(run.created_at || "") || 0;
      const prev = map.get(wfId);
      if (!prev) {
        map.set(wfId, { count: 1, lastRun: run, lastTs: ts });
      } else {
        prev.count += 1;
        if (ts >= prev.lastTs) {
          prev.lastRun = run;
          prev.lastTs = ts;
        }
      }
    }
    return map;
  }, [runs]);

  const categoryCounts = useMemo(() => {
    const counts: Record<ConcreteCategory, number> = {
      deterministic: 0,
      ai: 0,
      swarm: 0,
    };
    for (const wf of workflows) {
      counts[classifyWorkflow(wf)] += 1;
    }
    return counts;
  }, [workflows]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return workflows.filter((wf) => {
      if (category !== "all" && classifyWorkflow(wf) !== category) return false;
      if (!q) return true;
      const hay = `${wf.name} ${wf.id} ${(wf.tags || []).join(" ")} ${wf.description || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [workflows, query, category]);

  const highlightedWf = useMemo(() => {
    if (filtered.length === 0) return null;
    if (highlightedId) {
      const match = filtered.find((wf) => wf.id === highlightedId);
      if (match) return match;
    }
    if (activeGraph?.id) {
      const activeMatch = filtered.find((wf) => wf.id === activeGraph.id);
      if (activeMatch) return activeMatch;
    }
    return filtered[0];
  }, [filtered, highlightedId, activeGraph?.id]);

  const closePopover = () => {
    setOpen(false);
    setQuery("");
    setCategory("all");
  };

  const selectWorkflow = (wfId: string) => {
    void loadGraph(wfId);
    closePopover();
  };

  const updatePos = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = Math.min(640, Math.max(360, window.innerWidth - 24));
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    const maxHeight = Math.max(360, Math.min(540, window.innerHeight - rect.bottom - 16));
    setPos({ top: rect.bottom + 6, left, width, maxHeight });
  };

  useEffect(() => {
    if (!open) return;
    updatePos();
    const initId =
      activeGraph?.id && workflows.some((wf) => wf.id === activeGraph.id)
        ? activeGraph.id
        : workflows[0]?.id || null;
    setHighlightedId(initId);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      closePopover();
    };
    window.addEventListener("mousedown", onDocDown);
    window.addEventListener("resize", updatePos);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("mousedown", onDocDown);
      window.removeEventListener("resize", updatePos);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closePopover();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (filtered.length === 0) return;
        e.preventDefault();
        const curIdx = highlightedWf ? filtered.findIndex((wf) => wf.id === highlightedWf.id) : -1;
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const nextIdx =
          curIdx === -1
            ? delta > 0
              ? 0
              : filtered.length - 1
            : (curIdx + delta + filtered.length) % filtered.length;
        const nextWf = filtered[nextIdx];
        if (nextWf) {
          setHighlightedId(nextWf.id);
          rowRefs.current.get(nextWf.id)?.scrollIntoView({ block: "nearest" });
        }
        return;
      }
      if (e.key === "Enter" && !e.isComposing) {
        if (!highlightedWf) return;
        // Do not hijack Enter when focus is on a specific action button inside the popover
        const activeEl = document.activeElement;
        if (
          activeEl &&
          activeEl !== inputRef.current &&
          popoverRef.current?.contains(activeEl) &&
          activeEl.tagName === "BUTTON"
        ) {
          return;
        }
        e.preventDefault();
        selectWorkflow(highlightedWf.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, filtered, highlightedWf]);

  const activeCategory: ConcreteCategory | null = useMemo(() => {
    if (!activeGraph) return null;
    const meta = workflows.find((wf) => wf.id === activeGraph.id);
    if (meta) return classifyWorkflow(meta);
    return classifyWorkflow({
      tags: activeGraph.tags,
      has_ai_nodes: (activeGraph.nodes || []).some(
        (n) => n.kind === "agent_skill" || n.kind === "agent_router"
      ),
      steps: (activeGraph.nodes || []).map((n) => ({
        id: n.id,
        name: n.name,
        kind: n.kind,
        risk: n.risk,
      })),
    });
  }, [activeGraph, workflows]);

  const TriggerIcon = activeCategory ? CATEGORY_META[activeCategory].Icon : Workflow;
  const triggerIconColor =
    activeCategory === "ai"
      ? "var(--violet)"
      : activeCategory === "swarm"
      ? "var(--amber)"
      : activeCategory === "deterministic"
      ? "var(--emerald)"
      : "var(--text-subtle)";

  const previewMeta = highlightedWf ? CATEGORY_META[classifyWorkflow(highlightedWf)] : null;
  const previewStat = highlightedWf ? runStats.get(highlightedWf.id) : undefined;
  const previewSteps = highlightedWf?.steps || [];
  const visibleSteps = previewSteps.slice(0, 6);
  const hiddenStepsCount = Math.max(0, previewSteps.length - visibleSteps.length);
  const previewHasL2 = highlightedWf ? hasL2Gate(highlightedWf) : false;
  const previewIsActive = Boolean(highlightedWf && activeGraph?.id === highlightedWf.id);
  const previewStatus = previewStat?.lastRun ? formatRunStatus(previewStat.lastRun.status) : null;
  const previewRelTime = previewStat?.lastRun
    ? formatRelativeTime(previewStat.lastRun.created_at)
    : "";

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`wf-switcher-trigger ${open ? "open" : ""}`}
        title={activeGraph ? `${activeGraph.name} (${activeGraph.id}) — 点击切换工作流` : "选择工作流"}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => (open ? closePopover() : setOpen(true))}
      >
        <TriggerIcon size={13} style={{ color: triggerIconColor, flexShrink: 0 }} />
        <span className="wf-switcher-trigger-name">{activeGraph?.name || "选择工作流"}</span>
        {isDirty && <span className="wf-switcher-dirty-dot" title="当前画布有未保存更改" aria-label="未保存" />}
        <ChevronDown size={13} className="wf-switcher-chev" />
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            className="wf-switcher-popover"
            style={{ top: pos.top, left: pos.left, width: pos.width, maxHeight: pos.maxHeight }}
          >
            {/* Header: Search */}
            <div className="wf-switcher-search">
              <Search size={14} style={{ color: "var(--text-subtle)", flexShrink: 0 }} />
              <input
                ref={inputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={`搜索 ${workflows.length} 个工作流（名称、ID、标签、说明）...`}
              />
              {query && (
                <button
                  type="button"
                  className="wf-switcher-clear-btn"
                  title="清空搜索"
                  onClick={() => {
                    setQuery("");
                    inputRef.current?.focus();
                  }}
                >
                  <X size={12} />
                </button>
              )}
              <kbd className="wf-switcher-kbd">Esc</kbd>
            </div>

            {/* Category Filter Strip */}
            <div className="wf-switcher-filters" role="tablist" aria-label="按类型筛选工作流">
              <button
                type="button"
                role="tab"
                aria-selected={category === "all"}
                className={`wf-switcher-filter-pill ${category === "all" ? "active" : ""}`}
                onClick={() => setCategory("all")}
              >
                <span>全部</span>
                <span className="wf-switcher-filter-count">{workflows.length}</span>
              </button>
              {CATEGORY_ORDER.filter((cat) => categoryCounts[cat] > 0).map((cat) => {
                const meta = CATEGORY_META[cat];
                const isSelected = category === cat;
                return (
                  <button
                    key={cat}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className={`wf-switcher-filter-pill ${isSelected ? "active" : ""}`}
                    onClick={() => setCategory(cat)}
                  >
                    <span>{meta.label}</span>
                    <span className="wf-switcher-filter-count">{categoryCounts[cat]}</span>
                  </button>
                );
              })}
            </div>

            {/* Two-Column Master-Detail Body */}
            <div className="wf-switcher-body">
              <div className="wf-switcher-left" role="listbox" aria-label="工作流列表">
                {filtered.length === 0 ? (
                  <div className="wf-switcher-empty">
                    <div>未找到匹配的工作流</div>
                    {(query || category !== "all") && (
                      <button
                        type="button"
                        className="wf-switcher-reset-btn"
                        onClick={() => {
                          setQuery("");
                          setCategory("all");
                          inputRef.current?.focus();
                        }}
                      >
                        重置筛选
                      </button>
                    )}
                  </div>
                ) : (
                  filtered.map((wf) => {
                    const cat = classifyWorkflow(wf);
                    const meta = CATEGORY_META[cat];
                    const CatIcon = meta.Icon;
                    const isActive = activeGraph?.id === wf.id;
                    const isHighlighted = highlightedWf?.id === wf.id;
                    const stat = runStats.get(wf.id);
                    const l2 = hasL2Gate(wf);
                    return (
                      <button
                        key={wf.id}
                        ref={(node) => {
                          if (node) rowRefs.current.set(wf.id, node);
                          else rowRefs.current.delete(wf.id);
                        }}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        className={`wf-switcher-item ${isActive ? "is-active" : ""} ${
                          isHighlighted ? "is-highlighted" : ""
                        }`}
                        onMouseEnter={() => setHighlightedId(wf.id)}
                        onClick={() => selectWorkflow(wf.id)}
                      >
                        <span className={`wf-switcher-icon-tile ${meta.tone}`} aria-hidden="true">
                          <CatIcon size={13} />
                        </span>
                        <div className="wf-switcher-item-main">
                          <div className="wf-switcher-item-name">{wf.name}</div>
                          <div className="wf-switcher-item-meta">
                            <span>{(wf.steps || []).length} 步</span>
                            {stat && stat.count > 0 && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{stat.count} 次</span>
                              </>
                            )}
                            {l2 && <span className="wf-switcher-l2-badge">L2</span>}
                          </div>
                        </div>
                        {isActive && <Check size={13} className="wf-switcher-active-check" />}
                      </button>
                    );
                  })
                )}
              </div>

              {/* Live Preview Pane */}
              <div className="wf-switcher-preview">
                {highlightedWf && previewMeta ? (
                  <>
                    <div className="wf-switcher-preview-scroll">
                      <div className="wf-switcher-preview-badges">
                        <span className={`wf-switcher-cat-tag ${previewMeta.tone}`}>
                          {previewMeta.label}
                        </span>
                        {previewHasL2 && <span className="wf-switcher-l2-pill">L2 人工门</span>}
                        {highlightedWf.version && (
                          <span className="wf-switcher-ver-tag mono">v{highlightedWf.version}</span>
                        )}
                      </div>

                      <div className="wf-switcher-preview-heading">
                        <h4 className="wf-switcher-preview-title">{highlightedWf.name}</h4>
                        <div className="wf-switcher-preview-id mono">{highlightedWf.id}</div>
                      </div>

                      {highlightedWf.description && (
                        <p className="wf-switcher-preview-desc">{highlightedWf.description}</p>
                      )}

                      <div className="wf-switcher-preview-pipeline">
                        <div className="wf-switcher-pipeline-head">
                          <span>执行流水线 · {previewSteps.length} 步</span>
                          {highlightedWf.has_parallel && (
                            <span className="wf-switcher-parallel-tag">并行 DAG</span>
                          )}
                        </div>
                        {previewSteps.length > 0 ? (
                          <div className="wf-switcher-steps-flow">
                            {visibleSteps.map((step, idx) => {
                              const riskClass =
                                step.risk === "L2" || step.kind === "gate"
                                  ? "risk-l2"
                                  : step.risk === "L1"
                                  ? "risk-l1"
                                  : "risk-l0";
                              return (
                                <React.Fragment key={step.id}>
                                  {idx > 0 && (
                                    <ChevronRight size={10} className="wf-switcher-step-sep" aria-hidden="true" />
                                  )}
                                  <span
                                    className="wf-switcher-step-chip"
                                    title={`${step.name} (${step.risk || "L0"})`}
                                  >
                                    <span className={`wf-switcher-risk-dot ${riskClass}`} />
                                    <span className="wf-switcher-step-name">{step.name}</span>
                                  </span>
                                </React.Fragment>
                              );
                            })}
                            {hiddenStepsCount > 0 && (
                              <span className="wf-switcher-step-more">+{hiddenStepsCount}</span>
                            )}
                          </div>
                        ) : (
                          <div className="wf-switcher-pipeline-empty">暂无步骤定义</div>
                        )}
                      </div>
                    </div>

                    <div className="wf-switcher-preview-bottom">
                      <div className="wf-switcher-preview-run">
                        {previewStat?.lastRun && previewStatus ? (
                          <>
                            <span className={`wf-switcher-status-dot tone-${previewStatus.tone}`} />
                            <span className="wf-switcher-run-text">
                              最近运行：{previewStatus.label}
                              {previewRelTime ? ` · ${previewRelTime}` : ""}
                            </span>
                            <span className="wf-switcher-run-count">累计 {previewStat.count} 次</span>
                          </>
                        ) : (
                          <span className="wf-switcher-run-text is-muted">尚未运行 · 可直接发起一次执行</span>
                        )}
                      </div>

                      <div className="wf-switcher-preview-actions">
                        <button
                          type="button"
                          className="wf-switcher-btn-primary"
                          onClick={() => selectWorkflow(highlightedWf.id)}
                        >
                          {previewIsActive ? "当前画布" : "打开画布"}
                        </button>
                        <button
                          type="button"
                          className="wf-switcher-btn-secondary"
                          onClick={() => {
                            const targetId = highlightedWf.id;
                            closePopover();
                            openLaunchModal(targetId);
                          }}
                        >
                          <Play size={12} />
                          <span>直接运行</span>
                        </button>
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="wf-switcher-preview-empty">选择左侧工作流以预览步骤与运行状态</div>
                )}
              </div>
            </div>

            {/* Sticky Footer */}
            <div className="wf-switcher-footer">
              <div className="wf-switcher-footer-left">
                <button
                  type="button"
                  className="wf-switcher-footer-btn"
                  onClick={() => {
                    createBlankGraph();
                    closePopover();
                    showToast("已新建空白工作流画布", "ok");
                  }}
                >
                  <Plus size={12} />
                  <span>新建工作流</span>
                </button>
                <button
                  type="button"
                  className="wf-switcher-footer-btn"
                  onClick={() => {
                    closePopover();
                    setSkillImportOpen(true);
                  }}
                >
                  <FileCode2 size={12} />
                  <span>从 Skill 导入</span>
                </button>
              </div>
              <span className="wf-switcher-hints">↑↓ 切换 · ↵ 打开</span>
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
