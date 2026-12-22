import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, RotateCcw, X } from "lucide-react";
import { useGraphStore, type StudioTab } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import { loadUiPrefs, saveUiPrefs, subscribeUiPrefs } from "../utils/uiPrefs";
import { SlidingIndicatorTrack } from "./SlidingIndicatorTrack";
import { SECTION_ICONS } from "./SectionGuideFloat";
import {
  loadSeenSectionGuides,
  openSectionGuide,
  resetAllSectionGuides,
  SECTION_GUIDE_MAP,
  SECTION_GUIDES,
  SECTION_GUIDES_CHANGED_EVENT,
} from "../features/guide/sectionGuides";

export const QuickGuideModal: React.FC = () => {
  const open = useWorkbenchStore((s) => s.guideOpen);
  const setOpen = useWorkbenchStore((s) => s.setGuideOpen);
  const startNewThreadDraft = useWorkbenchStore((s) => s.startNewThreadDraft);
  const activeTab = useGraphStore((s) => s.activeTab);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const showToast = useRunStore((s) => s.showToast);

  const [view, setView] = useState<"current" | "all">("current");
  const [guidesEnabled, setGuidesEnabled] = useState<boolean>(() => loadUiPrefs().sectionGuidesEnabled !== false);
  const [seenTabs, setSeenTabs] = useState<Set<StudioTab>>(() => loadSeenSectionGuides());

  useEffect(() => {
    const unsub = subscribeUiPrefs((next) => setGuidesEnabled(next.sectionGuidesEnabled !== false));
    const onChanged = () => setSeenTabs(loadSeenSectionGuides());
    window.addEventListener(SECTION_GUIDES_CHANGED_EVENT, onChanged);
    return () => {
      unsub();
      window.removeEventListener(SECTION_GUIDES_CHANGED_EVENT, onChanged);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setSeenTabs(loadSeenSectionGuides());
    setView("current");
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  if (!open) return null;

  const currentSpec = SECTION_GUIDE_MAP[activeTab] || SECTION_GUIDES[0];
  const CurrentIcon = SECTION_ICONS[currentSpec.id];

  const jumpWithTour = (tab: StudioTab) => {
    setActiveTab(tab);
    if (tab === "threads") startNewThreadDraft();
    setOpen(false);
    window.setTimeout(() => openSectionGuide(tab), 60);
  };

  return createPortal(
    <div className="modal-backdrop" onClick={() => setOpen(false)}>
      <div
        className="modal-card ade-guide-modal"
        role="dialog"
        aria-modal="true"
        aria-label="使用指南"
        data-testid="quick-guide-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div className="modal-title" style={{ gap: 8 }}>
            <span>使用指南</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <SlidingIndicatorTrack activeKey={view} className="ade-pill-tabs">
              <button
                type="button"
                className={`ade-pill-tab ${view === "current" ? "active" : ""}`}
                onClick={() => setView("current")}
              >
                <span>当前页面</span>
              </button>
              <button
                type="button"
                className={`ade-pill-tab ${view === "all" ? "active" : ""}`}
                data-testid="quick-guide-all-tab"
                onClick={() => setView("all")}
              >
                <span>全部功能</span>
              </button>
            </SlidingIndicatorTrack>
            <button type="button" className="btn btn-xs btn-ghost" aria-label="关闭" onClick={() => setOpen(false)}>
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="modal-body">
          {view === "current" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div className="ade-guide-current-head">
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                    <span className="ade-tour-ico" aria-hidden="true">
                      <CurrentIcon size={14} />
                    </span>
                    <strong style={{ fontSize: 14, color: "var(--text)" }}>{currentSpec.title}</strong>
                  </div>
                  <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
                    {currentSpec.summary}
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-xs btn-secondary"
                  style={{ flexShrink: 0 }}
                  data-testid="quick-guide-float-current-btn"
                  onClick={() => jumpWithTour(currentSpec.id)}
                >
                  <span>浮窗查看</span>
                  <ArrowUpRight size={12} />
                </button>
              </div>

              <div className="ade-guide-ref-list">
                {currentSpec.cues.map((cue, idx) => (
                  <div key={idx} className="ade-guide-ref-row">
                    <kbd className="ade-tour-kbd is-lg">{cue.key}</kbd>
                    <div className="ade-guide-ref-body">
                      <strong className="ade-guide-ref-label">{cue.label}</strong>
                      <span className="ade-guide-ref-detail">{cue.detail}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="ade-guide-map-grid">
              {SECTION_GUIDES.map((g) => {
                const isSeen = seenTabs.has(g.id);
                const isCur = g.id === activeTab;
                const Icon = SECTION_ICONS[g.id];
                return (
                  <button
                    key={g.id}
                    type="button"
                    className={`ade-guide-map-card ${isCur ? "is-current" : ""}`}
                    onClick={() => jumpWithTour(g.id)}
                  >
                    <div className="ade-guide-map-head">
                      <span className="ade-guide-map-title-wrap">
                        <span className="ade-tour-ico" aria-hidden="true">
                          <Icon size={13} />
                        </span>
                        <strong className="ade-guide-map-title" title={g.title}>
                          {g.title}
                        </strong>
                      </span>
                      <span className={`ade-guide-map-state ${isCur ? "is-cur" : isSeen ? "is-seen" : ""}`}>
                        {isCur ? "当前" : isSeen ? "已看" : "未看"}
                      </span>
                    </div>
                    <span className="ade-guide-map-desc">{g.summary}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="modal-footer" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12, color: "var(--text-secondary)", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={guidesEnabled}
                onChange={(e) => {
                  saveUiPrefs({ sectionGuidesEnabled: e.target.checked });
                  showToast(
                    e.target.checked ? "已开启首次进入页面提示" : "已关闭首次进入页面提示",
                    "info"
                  );
                }}
              />
              <span>首次进入页面时提示一次</span>
            </label>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => {
                resetAllSectionGuides();
                saveUiPrefs({ sectionGuidesEnabled: true });
                setSeenTabs(new Set());
                showToast("已重置全部页面提示状态", "ok");
              }}
            >
              <RotateCcw size={11} />
              <span>重置</span>
            </button>
          </div>
          <button type="button" className="btn btn-sm btn-secondary" onClick={() => setOpen(false)}>
            关闭
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
