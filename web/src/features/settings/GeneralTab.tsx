import React from "react";
import {
  ArrowUpRight,
  Blocks,
  Check,
  Focus,
  LayoutGrid,
  RefreshCw,
  Save,
} from "lucide-react";
import type { AppSettingsPayload } from "../../api/client";
import type { OverviewData } from "../../types";
import {
  DEFAULT_FOOTER_BAR_VISIBILITY,
  type FooterBarVisibilityPrefs,
  type UiPrefs,
} from "../../utils/uiPrefs";
import type { StudioTab } from "../../stores/graphStore";
import { SelectPopover, type SelectOption } from "../../components/SelectPopover";
import { SlidingIndicatorTrack } from "../../components/SlidingIndicatorTrack";
import { MorphActionButton, type MorphButtonStatus } from "../../components/MorphActionButton";
import { openSectionGuide, resetAllSectionGuides, SECTION_GUIDES } from "../guide/sectionGuides";
import { setUiLocale, useI18n, type UiLocaleChoice } from "../../i18n";
import { getPermissionOptions, type SettingsSubTab } from "./constants";
import { HarnessGovernanceSection } from "./HarnessGovernanceSection";
import { SoftwareUpdateSection } from "./SoftwareUpdateSection";

export interface GeneralTabProps {
  section: "general" | "agent";
  tabPanelAnimClass: string;
  settings: AppSettingsPayload | null;
  overview: OverviewData | null;
  viewMode: "local" | "ai";
  setViewMode: (m: "local" | "ai") => void;
  uiPrefs: UiPrefs;
  patchUiPrefs: (patch: Partial<UiPrefs>) => void;
  switchSubTab: (next: SettingsSubTab) => void;
  setActiveTab: (tab: StudioTab) => void;
  saving: boolean;
  saveGeneralStatus: MorphButtonStatus;
  defaultProviderId: string;
  setDefaultProviderId: (v: string) => void;
  providerOptions: SelectOption[];
  defaultPermissionPolicy: "auto_safe_all" | "auto_wf_read" | "ask_all";
  setDefaultPermissionPolicy: (v: "auto_safe_all" | "auto_wf_read" | "ask_all") => void;
  defaultUseWorktree: boolean;
  setDefaultUseWorktree: (v: boolean) => void;
  multiAgentApproval: boolean;
  togglingMultiAgent: boolean;
  handleToggleMultiAgentApproval: (next: boolean) => Promise<void>;
  handleSaveGeneral: () => Promise<void>;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

export const GeneralTab: React.FC<GeneralTabProps> = React.memo(({
  section,
  tabPanelAnimClass,
  viewMode,
  setViewMode,
  uiPrefs,
  patchUiPrefs,
  setActiveTab,
  saving,
  saveGeneralStatus,
  defaultProviderId,
  setDefaultProviderId,
  providerOptions,
  defaultPermissionPolicy,
  setDefaultPermissionPolicy,
  defaultUseWorktree,
  setDefaultUseWorktree,
  multiAgentApproval,
  togglingMultiAgent,
  handleToggleMultiAgentApproval,
  handleSaveGeneral,
  showToast,
}) => {
  const { locale, localeChoice, t } = useI18n();
  const sidebarMode = uiPrefs.sidebarMode || "focus";
  const permOptions = getPermissionOptions(locale);

  if (section === "agent") {
    return (
      <div key="panel-agent" className={`ade-settings-grid ${tabPanelAnimClass}`.trim()}>
        <section className="info-card ade-env-link-bar" data-testid="settings-env-auth-redirect">
          <div className="ade-env-link-bar-left">
            <Blocks size={15} style={{ color: "var(--accent)", flexShrink: 0 }} />
            <strong>{t("agent.engineBannerTitle")}</strong>
            <span className="ade-env-link-bar-desc">{t("agent.engineBannerDesc")}</span>
          </div>
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            data-testid="settings-goto-plugins-btn"
            style={{ flexShrink: 0 }}
            onClick={() => setActiveTab("plugins")}
          >
            <span>{t("agent.gotoPlugins")}</span>
            <ArrowUpRight size={12} />
          </button>
        </section>

        <div className="ade-settings-section">
          <div className="ade-settings-section-bar">
            <h3>{t("agent.defaultsSection")}</h3>
            <MorphActionButton
              status={saveGeneralStatus}
              idleLabel={t("agent.savePrefs")}
              loadingLabel={t("common.saving")}
              doneLabel={t("common.saved")}
              idleIcon={<Save size={12.5} />}
              className="btn btn-xs btn-primary"
              disabled={saving}
              onClick={() => void handleSaveGeneral()}
            />
          </div>
          <section className="info-card ade-settings-card is-grouped">
            <div className="ade-settings-row">
              <div className="ade-settings-label">
                <strong>{t("agent.defaultProvider")}</strong>
                <span>{t("agent.defaultProviderDesc")}</span>
              </div>
              <div style={{ width: 230, flexShrink: 0 }}>
                <SelectPopover
                  value={defaultProviderId}
                  options={providerOptions}
                  onChange={(val) => setDefaultProviderId(val)}
                  size="md"
                />
              </div>
            </div>

            <div className="ade-settings-row">
              <div className="ade-settings-label">
                <strong>{t("agent.defaultPerm")}</strong>
                <span>{t("agent.defaultPermDesc")}</span>
              </div>
              <div style={{ width: 230, flexShrink: 0 }}>
                <SelectPopover
                  value={defaultPermissionPolicy}
                  options={permOptions}
                  onChange={(val) => setDefaultPermissionPolicy(val as any)}
                  size="md"
                />
              </div>
            </div>
          </section>
        </div>

        <div className="ade-settings-section">
          <div className="ade-settings-section-bar">
            <h3>{t("agent.collabSection")}</h3>
          </div>
          <section className="info-card ade-settings-card is-grouped">
            <div className="ade-settings-row">
              <div className="ade-settings-label">
                <strong>{t("agent.defaultWorktree")}</strong>
                <span>{t("agent.defaultWorktreeDesc")}</span>
              </div>
              <label className="ade-switch">
                <input
                  type="checkbox"
                  checked={defaultUseWorktree}
                  onChange={(e) => setDefaultUseWorktree(e.target.checked)}
                />
                <span>{defaultUseWorktree ? t("common.enabled") : t("common.disabled")}</span>
              </label>
            </div>

            <div className="ade-settings-row" data-testid="multi-agent-approval-row">
              <div className="ade-settings-label">
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <strong>{t("agent.multiAgent")}</strong>
                  <span className="ade-beta-badge" data-testid="multi-agent-beta-badge">Beta</span>
                </div>
                <span>{t("agent.multiAgentDesc")}</span>
              </div>
              <label className="ade-switch">
                <input
                  type="checkbox"
                  checked={multiAgentApproval}
                  disabled={togglingMultiAgent}
                  data-testid="multi-agent-approval-toggle"
                  onChange={(e) => void handleToggleMultiAgentApproval(e.target.checked)}
                />
                <span>{multiAgentApproval ? t("common.enabled") : t("common.disabled")}</span>
              </label>
            </div>
          </section>
        </div>

        <HarnessGovernanceSection showToast={showToast} />
      </div>
    );
  }

  return (
  <div key="panel-general" className={`ade-settings-grid ${tabPanelAnimClass}`.trim()}>
    <div className="ade-settings-section" data-testid="settings-language-section">
      <div className="ade-settings-section-bar">
        <h3>{t("general.languageSection")}</h3>
      </div>
      <section className="info-card ade-settings-card is-grouped">
        <div className="ade-settings-row" data-testid="settings-language-row">
          <div className="ade-settings-label">
            <strong>{t("general.languageLabel")}</strong>
            <span>{t("general.languageDesc")}</span>
          </div>
          <SlidingIndicatorTrack
            activeKey={localeChoice}
            className="ag-seg-pill"
            role="radiogroup"
            ariaLabel={t("general.languageLabel")}
            testId="settings-language-selector"
          >
            {([
              { id: "auto" as UiLocaleChoice, label: t("general.languageAuto") },
              { id: "zh-CN" as UiLocaleChoice, label: "简体中文" },
              { id: "en-US" as UiLocaleChoice, label: "English" },
            ]).map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`ag-seg-opt ${localeChoice === opt.id ? "active" : ""}`}
                onClick={() => {
                  const nextLoc = setUiLocale(opt.id);
                  showToast(
                    nextLoc === "en-US" ? "Switched display language to English" : "已切换界面语言为简体中文",
                    "ok"
                  );
                }}
              >
                <span>{opt.label}</span>
              </button>
            ))}
          </SlidingIndicatorTrack>
        </div>
      </section>
    </div>

    <div className="ade-settings-section" data-testid="settings-sidebar-mode-row">
      <div className="ade-settings-section-bar">
        <h3>{t("general.layoutSection")}</h3>
      </div>
      <div
        className="ade-layout-mode-grid"
        role="radiogroup"
        aria-label={t("general.layoutSection")}
        data-testid="settings-sidebar-mode-selector"
      >
        <button
          type="button"
          role="radio"
          aria-checked={sidebarMode === "focus"}
          className={`ade-layout-mode-card ${sidebarMode === "focus" ? "active" : ""}`}
          onClick={() => patchUiPrefs({ sidebarMode: "focus" })}
        >
          <div className="ade-layout-mode-top">
            <span className="ade-layout-mode-ico" aria-hidden="true">
              <Focus size={15} />
            </span>
            {sidebarMode === "focus" && (
              <span className="ade-layout-mode-check" aria-hidden="true">
                <Check size={10.5} strokeWidth={2.7} />
              </span>
            )}
          </div>
          <strong>{t("general.layoutFocus")}</strong>
          <span>{t("general.layoutFocusDesc")}</span>
        </button>

        <button
          type="button"
          role="radio"
          aria-checked={sidebarMode === "full"}
          className={`ade-layout-mode-card ${sidebarMode === "full" ? "active" : ""}`}
          onClick={() => patchUiPrefs({ sidebarMode: "full" })}
        >
          <div className="ade-layout-mode-top">
            <span className="ade-layout-mode-ico" aria-hidden="true">
              <LayoutGrid size={15} />
            </span>
            {sidebarMode === "full" && (
              <span className="ade-layout-mode-check" aria-hidden="true">
                <Check size={10.5} strokeWidth={2.7} />
              </span>
            )}
          </div>
          <strong>{t("general.layoutFull")}</strong>
          <span>{t("general.layoutFullDesc")}</span>
        </button>
      </div>
    </div>

    <div className="ade-settings-section">
      <div className="ade-settings-section-bar">
        <h3>{t("general.inputDisplaySection")}</h3>
      </div>
      <section className="info-card ade-settings-card is-grouped">
        <div className="ade-settings-row">
          <div className="ade-settings-label">
            <strong>{t("general.sendShortcut")}</strong>
            <span>{t("general.sendShortcutDesc")}</span>
          </div>
          <SlidingIndicatorTrack activeKey={uiPrefs.sendShortcut} className="ag-seg-pill" role="radiogroup" ariaLabel={t("general.sendShortcut")}>
            <button
              type="button"
              className={`ag-seg-opt ${uiPrefs.sendShortcut === "enter" ? "active" : ""}`}
              onClick={() => patchUiPrefs({ sendShortcut: "enter" })}
            >
              <span>{t("general.sendEnter")}</span>
            </button>
            <button
              type="button"
              className={`ag-seg-opt ${uiPrefs.sendShortcut === "ctrl_enter" ? "active" : ""}`}
              onClick={() => patchUiPrefs({ sendShortcut: "ctrl_enter" })}
            >
              <span>{t("general.sendCtrlEnter")}</span>
            </button>
          </SlidingIndicatorTrack>
        </div>

        <div className="ade-settings-row" data-testid="settings-usage-metric-row">
          <div className="ade-settings-label">
            <strong>{t("general.usageMetric")}</strong>
            <span>{t("general.usageMetricDesc")}</span>
          </div>
          <SlidingIndicatorTrack
            activeKey={uiPrefs.usageMetricMode || "speed"}
            className="ag-seg-pill"
            role="radiogroup"
            ariaLabel={t("general.usageMetric")}
            testId="settings-usage-metric-selector"
          >
            <button
              type="button"
              className={`ag-seg-opt ${(uiPrefs.usageMetricMode || "speed") === "speed" ? "active" : ""}`}
              onClick={() => patchUiPrefs({ usageMetricMode: "speed" })}
            >
              <span>{t("general.usageSpeed")}</span>
            </button>
            <button
              type="button"
              className={`ag-seg-opt ${(uiPrefs.usageMetricMode || "speed") === "total_tokens" ? "active" : ""}`}
              onClick={() => patchUiPrefs({ usageMetricMode: "total_tokens" })}
            >
              <span>{t("general.usageTotal")}</span>
            </button>
          </SlidingIndicatorTrack>
        </div>

        <div className="ade-settings-row" data-testid="settings-footer-bar-visible-row">
          <div className="ade-settings-label">
            <strong>{t("general.footerBarVisible")}</strong>
            <span>{t("general.footerBarVisibleDesc")}</span>
          </div>
          <label className="ade-switch">
            <input
              type="checkbox"
              checked={(uiPrefs.footerBar ?? DEFAULT_FOOTER_BAR_VISIBILITY).visible !== false}
              data-testid="settings-footer-bar-visible-toggle"
              onChange={(e) => {
                const cur: FooterBarVisibilityPrefs = {
                  ...DEFAULT_FOOTER_BAR_VISIBILITY,
                  ...(uiPrefs.footerBar || {}),
                };
                patchUiPrefs({ footerBar: { ...cur, visible: e.target.checked } });
              }}
            />
            <span>
              {(uiPrefs.footerBar ?? DEFAULT_FOOTER_BAR_VISIBILITY).visible !== false
                ? t("common.enabled")
                : t("common.disabled")}
            </span>
          </label>
        </div>

        {(uiPrefs.footerBar ?? DEFAULT_FOOTER_BAR_VISIBILITY).visible !== false && (
          <div className="ade-settings-row" data-testid="settings-footer-bar-items-row">
            <div className="ade-settings-label">
              <strong>{t("general.footerBarItems")}</strong>
              <span>{t("general.footerBarItemsDesc")}</span>
            </div>
            <div className="ade-footer-vis-chips" role="group" aria-label={t("general.footerBarItems")}>
              {(
                [
                  { key: "speed", label: t("general.footerBarSpeed") },
                  { key: "cache", label: t("general.footerBarCache") },
                  { key: "pluginDock", label: t("general.footerBarPluginDock") },
                  { key: "quota", label: t("general.footerBarQuota") },
                  { key: "context", label: t("general.footerBarContext") },
                ] as const
              ).map((item) => {
                const cur: FooterBarVisibilityPrefs = {
                  ...DEFAULT_FOOTER_BAR_VISIBILITY,
                  ...(uiPrefs.footerBar || {}),
                };
                const active = cur[item.key] !== false;
                return (
                  <button
                    key={item.key}
                    type="button"
                    aria-pressed={active}
                    data-testid={`settings-footer-item-${item.key}`}
                    className={`ade-footer-vis-chip ${active ? "is-active" : ""}`}
                    onClick={() =>
                      patchUiPrefs({ footerBar: { ...cur, [item.key]: !active } })
                    }
                  >
                    {active && <Check size={11} strokeWidth={2.4} />}
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="ade-settings-row" data-testid="settings-canvas-edge-style-row">
          <div className="ade-settings-label">
            <strong>{t("general.edgeStyle")}</strong>
            <span>{t("general.edgeStyleDesc")}</span>
          </div>
          <SlidingIndicatorTrack activeKey={uiPrefs.canvasEdgeStyle || "ortho"} className="ag-seg-pill">
            <button
              type="button"
              className={`ag-seg-opt ${(uiPrefs.canvasEdgeStyle || "ortho") === "ortho" ? "active" : ""}`}
              onClick={() => patchUiPrefs({ canvasEdgeStyle: "ortho" })}
            >
              <span>{t("general.edgeOrtho")}</span>
            </button>
            <button
              type="button"
              className={`ag-seg-opt ${uiPrefs.canvasEdgeStyle === "bezier" ? "active" : ""}`}
              onClick={() => patchUiPrefs({ canvasEdgeStyle: "bezier" })}
            >
              <span>{t("general.edgeBezier")}</span>
            </button>
          </SlidingIndicatorTrack>
        </div>
      </section>
    </div>

    <div className="ade-settings-section">
      <div className="ade-settings-section-bar">
        <h3>{t("general.appStartupSection")}</h3>
      </div>
      <section className="info-card ade-settings-card is-grouped">
        <div className="ade-settings-row">
          <div className="ade-settings-label">
            <strong>{t("general.defaultTab")}</strong>
            <span>{t("general.defaultTabDesc")}</span>
          </div>
          <SlidingIndicatorTrack activeKey={uiPrefs.defaultTab} className="ag-seg-pill" role="radiogroup" ariaLabel={t("general.defaultTab")}>
            {( [
              { id: "daily", label: t("nav.newChat") },
              { id: "inbox", label: t("nav.inbox") },
              { id: "studio", label: t("nav.studio") },
              { id: "bots", label: t("nav.bots") },
            ] as const ).map((item) => (
              <button
                key={item.id}
                type="button"
                className={`ag-seg-opt ${uiPrefs.defaultTab === item.id ? "active" : ""}`}
                onClick={() => patchUiPrefs({ defaultTab: item.id })}
              >
                <span>{item.label}</span>
              </button>
            ))}
          </SlidingIndicatorTrack>
        </div>

        <div className="ade-settings-row">
          <div className="ade-settings-label">
            <strong>{t("general.viewMode")}</strong>
            <span>{t("general.viewModeDesc")}</span>
          </div>
          <SlidingIndicatorTrack activeKey={viewMode} className="ag-seg-pill" role="radiogroup" ariaLabel={t("general.viewMode")}>
            <button
              type="button"
              className={`ag-seg-opt ${viewMode === "local" ? "active" : ""}`}
              onClick={() => setViewMode("local")}
            >
              <span>{t("general.viewLocal")}</span>
            </button>
            <button
              type="button"
              className={`ag-seg-opt ${viewMode === "ai" ? "active" : ""}`}
              onClick={() => setViewMode("ai")}
            >
              <span>{t("general.viewAi")}</span>
            </button>
          </SlidingIndicatorTrack>
        </div>

        <div className="ade-settings-row" data-testid="settings-section-guides-row">
          <div className="ade-settings-label">
            <strong>{t("general.sectionGuides")}</strong>
            <span>{t("general.sectionGuidesDesc")}</span>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              data-testid="reset-section-guides-btn"
              onClick={() => {
                resetAllSectionGuides();
                patchUiPrefs({ sectionGuidesEnabled: true });
                openSectionGuide("settings");
                showToast(t("general.resetGuidesToast", { n: SECTION_GUIDES.length }), "ok");
              }}
            >
              <RefreshCw size={11} />
              <span>{t("general.resetGuides")}</span>
            </button>
            <label className="ade-switch">
              <input
                type="checkbox"
                checked={uiPrefs.sectionGuidesEnabled !== false}
                data-testid="section-guides-toggle"
                onChange={(e) => {
                  patchUiPrefs({ sectionGuidesEnabled: e.target.checked });
                  showToast(
                    e.target.checked ? t("general.guidesOnToast") : t("general.guidesOffToast"),
                    "info"
                  );
                }}
              />
              <span>{uiPrefs.sectionGuidesEnabled !== false ? t("common.enabled") : t("common.disabled")}</span>
            </label>
          </div>
        </div>
      </section>
    </div>

    <SoftwareUpdateSection showToast={showToast} />
  </div>
  );
});
