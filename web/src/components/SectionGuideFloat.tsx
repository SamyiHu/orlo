import React, { useEffect, useState } from "react";
import {
  Blocks,
  Brain,
  Clock,
  History,
  Inbox,
  Layers,
  MessageSquare,
  Settings,
  Workflow,
  X,
} from "lucide-react";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import { loadUiPrefs, saveUiPrefs, subscribeUiPrefs } from "../utils/uiPrefs";
import { useI18n } from "../i18n";
import {
  getSectionGuide,
  isShortcutCue,
  loadSeenSectionGuides,
  markSectionGuideSeen,
  OPEN_SECTION_GUIDE_EVENT,
  SECTION_GUIDES_CHANGED_EVENT,
  type BuiltinGuideTab,
} from "../features/guide/sectionGuides";

export const SECTION_ICONS: Record<BuiltinGuideTab, React.FC<{ size?: number }>> = {
  threads: MessageSquare,
  inbox: Inbox,
  studio: Workflow,
  programs: Layers,
  history: History,
  bots: Clock,
  plugins: Blocks,
  memory: Brain,
  settings: Settings,
};

/**
 * Quiet, Codex/Antigravity-style contextual first-visit tip card.
 * Shows once per section without visual clutter, and can be reopened anytime from the `?` reference sheet.
 */
export const SectionGuideFloat: React.FC = () => {
  const { locale, pick } = useI18n();
  const activeTab = useGraphStore((s) => s.activeTab);
  const setGuideOpen = useWorkbenchStore((s) => s.setGuideOpen);
  const showToast = useRunStore((s) => s.showToast);

  const [guidesEnabled, setGuidesEnabled] = useState<boolean>(() => loadUiPrefs().sectionGuidesEnabled !== false);
  const [seenTabs, setSeenTabs] = useState<Set<string>>(() => loadSeenSectionGuides());
  const [manualTab, setManualTab] = useState<string | null>(null);
  const [isWideViewport, setIsWideViewport] = useState<boolean>(() =>
    typeof window === "undefined" ? true : window.innerWidth >= 1140
  );

  useEffect(() => {
    const onResize = () => setIsWideViewport(window.innerWidth >= 1140);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    const unsubPrefs = subscribeUiPrefs((next) => {
      setGuidesEnabled(next.sectionGuidesEnabled !== false);
    });
    const onChanged = () => setSeenTabs(loadSeenSectionGuides());
    const onOpenReq = (ev: Event) => {
      const detail = (ev as CustomEvent<{ tab?: string }>).detail;
      const target = detail?.tab || useGraphStore.getState().activeTab;
      setManualTab(target);
    };
    window.addEventListener(SECTION_GUIDES_CHANGED_EVENT, onChanged);
    window.addEventListener(OPEN_SECTION_GUIDE_EVENT, onOpenReq);
    return () => {
      unsubPrefs();
      window.removeEventListener(SECTION_GUIDES_CHANGED_EVENT, onChanged);
      window.removeEventListener(OPEN_SECTION_GUIDE_EVENT, onOpenReq);
    };
  }, []);

  useEffect(() => {
    if (manualTab && manualTab !== activeTab) {
      setManualTab(null);
    }
  }, [activeTab, manualTab]);

  const isManual = manualTab === activeTab;
  const isAutoVisible = guidesEnabled && isWideViewport && !seenTabs.has(activeTab);
  const visible = isManual || isAutoVisible;
  const spec = getSectionGuide(activeTab, locale);

  const handleDismiss = () => {
    setManualTab(null);
    if (!seenTabs.has(activeTab)) {
      setSeenTabs(markSectionGuideSeen(activeTab));
    }
  };

  const handleDisableAuto = () => {
    setManualTab(null);
    setSeenTabs(markSectionGuideSeen(activeTab));
    saveUiPrefs({ sectionGuidesEnabled: false });
    showToast(
      pick("已关闭首次页面提示，随时可在左下角「?」打开指南", "First-visit tips muted. Reopen anytime via ? in the sidebar."),
      "info"
    );
  };

  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector("dialog[open], .modal-backdrop, .ade-prog-modal-backdrop, .sp-popover, .model-picker-popover")) return;
        handleDismiss();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!visible || !spec) return null;

  const SectionIcon = SECTION_ICONS[spec.id];

  return (
    <aside
      className={`ade-tour-float${activeTab === "studio" ? " is-studio" : ""}${activeTab === "threads" ? " is-threads" : ""}`}
      role="region"
      aria-label={pick(`${spec.title}提示`, `${spec.title} Tips`)}
      data-testid="section-guide-float"
      data-guide-tab={spec.id}
    >
      <div className="ade-tour-head">
        <div className="ade-tour-title-row">
          <span className="ade-tour-ico" aria-hidden="true">
            <SectionIcon size={13} />
          </span>
          <strong className="ade-tour-title" title={spec.title}>{spec.title}</strong>
        </div>
        <button
          type="button"
          className="ade-tour-close"
          aria-label={pick("关闭提示", "Dismiss tip")}
          data-testid="section-guide-close-btn"
          onClick={handleDismiss}
        >
          <X size={13} />
        </button>
      </div>

      <p className="ade-tour-summary">{spec.summary}</p>

      <div className="ade-tour-cues">
        {spec.cues.map((cue, idx) => (
          <span key={idx} className="ade-tour-cue" title={cue.detail}>
            {isShortcutCue(cue) ? (
              <kbd className="ade-tour-kbd">{cue.key}</kbd>
            ) : (
              <span className="ade-guide-concept-tag is-compact">{cue.key}</span>
            )}
            <span>{cue.label}</span>
          </span>
        ))}
      </div>

      <div className="ade-tour-foot">
        <button
          type="button"
          className="ade-tour-link"
          data-testid="section-guide-mute-btn"
          onClick={handleDisableAuto}
        >
          {pick("不再提示", "Don't show again")}
        </button>
        <div className="ade-tour-foot-actions">
          <button
            type="button"
            className="ade-tour-link"
            onClick={() => {
              handleDismiss();
              setGuideOpen(true);
            }}
          >
            {pick("全部指南", "All Guides")}
          </button>
          <button
            type="button"
            className="ade-tour-ack"
            data-testid="section-guide-ack-btn"
            onClick={handleDismiss}
          >
            {pick("知道了", "Got it")}
          </button>
        </div>
      </div>
    </aside>
  );
};
