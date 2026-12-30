import React from "react";
import {
  Check,
  ImagePlus,
  Loader2,
  Moon,
  Palette,
  RefreshCw,
  Save,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { api, appendAuthToken } from "../../api/client";
import {
  applyActiveThemeFromBackend,
  DEFAULT_CUSTOM_COLORS,
  DEFAULT_THEME_WALLPAPER,
  getHomeLayoutOptions,
  getUserBubbleStyleOptions,
  HOLIDAY_THEME_OPTIONS,
  isHolidayPreviewAllowed,
  type ChatWidthPreset,
  type HolidayEffectsMode,
  type HolidayThemeChoice,
  type HomeLayoutPreset,
  type ThemeColorPalette,
  type TraceDisplayMode,
  type UiPrefs,
  type UserBubbleStyle,
} from "../../utils/uiPrefs";
import { useI18n } from "../../i18n";
import type {
  CustomThemeDefinition,
  ThemeWallpaperAsset,
  ThemeWallpaperConfig,
  ThemeWallpaperFit,
  ThemeWallpaperScope,
} from "../../types";
import { SelectPopover } from "../../components/SelectPopover";
import { SlidingIndicatorTrack } from "../../components/SlidingIndicatorTrack";
import { MorphActionButton, type MorphButtonStatus } from "../../components/MorphActionButton";

export interface ThemeTabProps {
  section: "appearance" | "theme";
  tabPanelAnimClass: string;
  theme: "dark" | "light";
  onToggleTheme: () => void;
  uiPrefs: UiPrefs;
  patchUiPrefs: (patch: Partial<UiPrefs>) => void;
  customFontMode: boolean;
  setCustomFontMode: (v: boolean) => void;
  savedThemes: CustomThemeDefinition[];
  activeCustomThemeId: string | null;
  setActiveCustomThemeId: (v: string | null) => void;
  wallpaper: ThemeWallpaperConfig;
  setWallpaper: React.Dispatch<React.SetStateAction<ThemeWallpaperConfig>>;
  wallpaperAssets: ThemeWallpaperAsset[];
  newThemeName: string;
  setNewThemeName: (v: string) => void;
  newThemeDesc: string;
  setNewThemeDesc: (v: string) => void;
  savingTheme: boolean;
  saveThemeStatus: MorphButtonStatus;
  uploadingWallpaper: boolean;
  wallpaperInputRef: React.RefObject<HTMLInputElement | null>;
  updateWallpaperLive: (patch: Partial<ThemeWallpaperConfig>, immediate?: boolean) => void;
  handleUploadWallpaperFile: (file: File) => Promise<void>;
  handleSaveCurrentTheme: () => Promise<void>;
  handleApplySavedTheme: (t: CustomThemeDefinition) => Promise<void>;
  handleDeleteSavedTheme: (t: CustomThemeDefinition) => Promise<void>;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

function renderHomeLayoutWireframeSvg(id: HomeLayoutPreset) {
  const renderAppShell = () => (
    <>
      {/* Miniature ADE Sidebar Rail */}
      <rect x="0" y="0" width="34" height="120" fill="var(--wf-wire-rail)" />
      <line x1="34" y1="0" x2="34" y2="120" stroke="var(--wf-wire-divider)" strokeWidth="1" />
      <rect x="7" y="7" width="8" height="8" rx="2.5" fill="var(--wf-wire-bar)" />
      <rect x="18" y="9.5" width="10" height="3" rx="1.5" fill="var(--wf-wire-muted)" />
      <rect x="6" y="21" width="22" height="6" rx="3" fill="var(--wf-wire-surface)" stroke="var(--wf-wire-stroke)" strokeWidth="0.8" />
      <rect x="6" y="33" width="18" height="3" rx="1.5" fill="var(--wf-wire-muted)" />
      <rect x="6" y="40" width="21" height="3" rx="1.5" fill="var(--wf-wire-muted)" />
      <rect x="6" y="47" width="15" height="3" rx="1.5" fill="var(--wf-wire-muted)" />
      <rect x="6" y="59" width="20" height="2.6" rx="1.3" fill="var(--wf-wire-divider)" />
      <rect x="6" y="65" width="17" height="2.6" rx="1.3" fill="var(--wf-wire-divider)" />
      <rect x="6" y="108" width="12" height="4" rx="2" fill="var(--wf-wire-divider)" />
      <circle cx="25.5" cy="110" r="2" fill="var(--wf-wire-muted)" />
      {/* Miniature Workspace Top Bar */}
      <line x1="34" y1="14" x2="192" y2="14" stroke="var(--wf-wire-divider)" strokeWidth="0.8" />
      <rect x="42" y="5.5" width="24" height="3.5" rx="1.75" fill="var(--wf-wire-muted)" />
      <rect x="166" y="5" width="9" height="4.5" rx="2" fill="var(--wf-wire-divider)" />
      <rect x="178" y="5" width="7" height="4.5" rx="2" fill="var(--wf-wire-divider)" />
    </>
  );

  const renderComposer = (x: number, y: number, w: number, h = 27) => (
    <g>
      <rect
        x={x}
        y={y}
        width={w}
        height={h}
        rx="6"
        fill="var(--wf-wire-surface)"
        stroke="var(--wf-wire-composer-stroke)"
        strokeWidth="1.15"
      />
      <rect x={x + 7} y={y + 6} width={Math.min(44, w * 0.36)} height="3" rx="1.5" fill="var(--wf-wire-muted)" />
      <rect x={x + 7} y={y + h - 8.5} width="14" height="4" rx="2" fill="var(--wf-wire-shell)" />
      <rect x={x + 24} y={y + h - 8.5} width="18" height="4" rx="2" fill="var(--wf-wire-shell)" />
      <circle cx={x + w - 8.5} cy={y + h - 6.5} r="4.2" fill="var(--wf-wire-bar)" />
    </g>
  );

  if (id === "classic") {
    return (
      <svg className="ade-layout-svg" viewBox="0 0 192 120" fill="none" aria-hidden="true">
        {renderAppShell()}
        {/* Centered brand greeting */}
        <circle cx="113" cy="24.5" r="4" fill="var(--wf-wire-shell)" />
        <circle cx="113" cy="24.5" r="2" fill="var(--wf-wire-bar)" />
        <rect x="85" y="32" width="56" height="4.5" rx="2.25" fill="var(--wf-wire-bar)" />
        {/* Centered unified composer */}
        {renderComposer(50, 42, 126, 26)}
        {/* 2x2 starter cards */}
        <rect x="50" y="74" width="60" height="15" rx="4" fill="var(--wf-wire-surface)" stroke="var(--wf-wire-stroke)" strokeWidth="0.9" />
        <circle cx="57" cy="79.5" r="2" fill="var(--wf-wire-bar)" />
        <rect x="62" y="78" width="32" height="2.8" rx="1.4" fill="var(--wf-wire-bar)" />
        <rect x="55" y="83.5" width="42" height="2.2" rx="1.1" fill="var(--wf-wire-muted)" />

        <rect x="116" y="74" width="60" height="15" rx="4" fill="var(--wf-wire-surface)" stroke="var(--wf-wire-stroke)" strokeWidth="0.9" />
        <circle cx="123" cy="79.5" r="2" fill="var(--wf-wire-muted)" />
        <rect x="128" y="78" width="30" height="2.8" rx="1.4" fill="var(--wf-wire-bar)" />
        <rect x="121" y="83.5" width="38" height="2.2" rx="1.1" fill="var(--wf-wire-muted)" />

        <rect x="50" y="93" width="60" height="15" rx="4" fill="var(--wf-wire-surface)" stroke="var(--wf-wire-stroke)" strokeWidth="0.9" />
        <circle cx="57" cy="98.5" r="2" fill="var(--wf-wire-muted)" />
        <rect x="62" y="97" width="35" height="2.8" rx="1.4" fill="var(--wf-wire-bar)" />
        <rect x="55" y="102.5" width="40" height="2.2" rx="1.1" fill="var(--wf-wire-muted)" />

        <rect x="116" y="93" width="60" height="15" rx="4" fill="var(--wf-wire-surface)" stroke="var(--wf-wire-stroke)" strokeWidth="0.9" />
        <circle cx="123" cy="98.5" r="2" fill="var(--wf-wire-bar)" />
        <rect x="128" y="97" width="28" height="2.8" rx="1.4" fill="var(--wf-wire-bar)" />
        <rect x="121" y="102.5" width="41" height="2.2" rx="1.1" fill="var(--wf-wire-muted)" />
      </svg>
    );
  }
  if (id === "antigravity") {
    return (
      <svg className="ade-layout-svg" viewBox="0 0 192 120" fill="none" aria-hidden="true">
        {renderAppShell()}
        {/* Centered minimal greeting */}
        <circle cx="113" cy="28" r="5.5" fill="var(--wf-wire-shell)" />
        <circle cx="113" cy="28" r="2.6" fill="var(--wf-wire-bar)" />
        <rect x="86" y="38" width="54" height="4.5" rx="2.25" fill="var(--wf-wire-bar)" />
        {/* Borderless quick-action rows */}
        <circle cx="62" cy="52" r="2" fill="var(--wf-wire-bar)" />
        <rect x="69" y="50.5" width="56" height="3" rx="1.5" fill="var(--wf-wire-muted)" />
        <circle cx="62" cy="60.5" r="2" fill="var(--wf-wire-muted)" />
        <rect x="69" y="59" width="70" height="3" rx="1.5" fill="var(--wf-wire-muted)" />
        <circle cx="62" cy="69" r="2" fill="var(--wf-wire-bar)" />
        <rect x="69" y="67.5" width="62" height="3" rx="1.5" fill="var(--wf-wire-muted)" />
        {/* Bottom docked composer */}
        {renderComposer(46, 84, 134, 27)}
      </svg>
    );
  }
  if (id === "codex") {
    return (
      <svg className="ade-layout-svg" viewBox="0 0 192 120" fill="none" aria-hidden="true">
        {renderAppShell()}
        {/* Left-aligned board header + right action pill */}
        <rect x="44" y="21" width="28" height="2.5" rx="1.25" fill="var(--wf-wire-muted)" />
        <rect x="44" y="26.5" width="50" height="4.5" rx="2.25" fill="var(--wf-wire-bar)" />
        <rect x="152" y="23.5" width="30" height="7" rx="3.5" fill="var(--wf-wire-shell)" stroke="var(--wf-wire-stroke)" strokeWidth="0.8" />
        {/* Two-column task & thread ledger cards */}
        <rect x="44" y="38" width="66" height="39" rx="5" fill="var(--wf-wire-surface)" stroke="var(--wf-wire-stroke)" strokeWidth="0.95" />
        <rect x="50" y="44" width="32" height="3" rx="1.5" fill="var(--wf-wire-bar)" />
        <line x1="50" y1="51" x2="104" y2="51" stroke="var(--wf-wire-divider)" strokeWidth="0.8" />
        <rect x="50" y="55" width="48" height="2.6" rx="1.3" fill="var(--wf-wire-muted)" />
        <rect x="50" y="61.5" width="42" height="2.6" rx="1.3" fill="var(--wf-wire-muted)" />
        <rect x="50" y="68" width="34" height="2.6" rx="1.3" fill="var(--wf-wire-muted)" />

        <rect x="116" y="38" width="66" height="39" rx="5" fill="var(--wf-wire-surface)" stroke="var(--wf-wire-stroke)" strokeWidth="0.95" />
        <rect x="122" y="44" width="30" height="3" rx="1.5" fill="var(--wf-wire-bar)" />
        <line x1="122" y1="51" x2="176" y2="51" stroke="var(--wf-wire-divider)" strokeWidth="0.8" />
        <rect x="122" y="55" width="46" height="2.6" rx="1.3" fill="var(--wf-wire-muted)" />
        <rect x="122" y="61.5" width="40" height="2.6" rx="1.3" fill="var(--wf-wire-muted)" />
        <rect x="122" y="68" width="32" height="2.6" rx="1.3" fill="var(--wf-wire-muted)" />
        {/* Bottom docked composer */}
        {renderComposer(44, 84, 138, 27)}
      </svg>
    );
  }
  return (
    <svg className="ade-layout-svg" viewBox="0 0 192 120" fill="none" aria-hidden="true">
      {renderAppShell()}
      {/* Pure serene whitespace + minimal centered status */}
      <circle cx="113" cy="40" r="6" fill="var(--wf-wire-shell)" />
      <circle cx="113" cy="40" r="2.8" fill="var(--wf-wire-bar)" />
      <rect x="87" y="51" width="52" height="5" rx="2.5" fill="var(--wf-wire-bar)" />
      <rect x="76" y="60" width="74" height="2.6" rx="1.3" fill="var(--wf-wire-muted)" />
      {/* Bottom docked composer */}
      {renderComposer(48, 84, 130, 27)}
    </svg>
  );
}

export const ThemeTab: React.FC<ThemeTabProps> = React.memo(({
  section,
  tabPanelAnimClass,
  theme,
  onToggleTheme,
  uiPrefs,
  patchUiPrefs,
  customFontMode,
  setCustomFontMode,
  savedThemes,
  activeCustomThemeId,
  setActiveCustomThemeId,
  wallpaper,
  setWallpaper,
  wallpaperAssets,
  newThemeName,
  setNewThemeName,
  newThemeDesc,
  setNewThemeDesc,
  savingTheme,
  saveThemeStatus,
  uploadingWallpaper,
  wallpaperInputRef,
  updateWallpaperLive,
  handleUploadWallpaperFile,
  handleSaveCurrentTheme,
  handleApplySavedTheme,
  handleDeleteSavedTheme,
  showToast,
}) => {
  const { locale, t, pick } = useI18n();
  const homeLayoutOptions = getHomeLayoutOptions(locale);
  const userBubbleOptions = getUserBubbleStyleOptions(locale);

  // Optimistic pill states so clicking Light/Dark, Visual Style, or UI Density starts
  // the GPU-composited .wf-sliding-thumb glide on Frame 0 before the heavy root restyle runs.
  const [optimisticTheme, setOptimisticTheme] = React.useState<"dark" | "light">(theme);
  const [optimisticStyle, setOptimisticStyle] = React.useState<UiPrefs["uiStyle"]>(
    uiPrefs.uiStyle || "apple"
  );
  const [optimisticDensity, setOptimisticDensity] = React.useState<UiPrefs["uiDensity"]>(
    uiPrefs.uiDensity
  );
  const deferredCommitRafRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    setOptimisticTheme(theme);
  }, [theme]);
  React.useEffect(() => {
    setOptimisticStyle(uiPrefs.uiStyle || "apple");
  }, [uiPrefs.uiStyle]);
  React.useEffect(() => {
    setOptimisticDensity(uiPrefs.uiDensity);
  }, [uiPrefs.uiDensity]);
  React.useEffect(
    () => () => {
      if (deferredCommitRafRef.current !== null) {
        window.cancelAnimationFrame(deferredCommitRafRef.current);
      }
    },
    []
  );

  const scheduleAfterPillGlideStarts = (commitFn: () => void) => {
    if (deferredCommitRafRef.current !== null) {
      window.cancelAnimationFrame(deferredCommitRafRef.current);
    }
    // Wait one paint frame so the browser starts the GPU transform transition on .wf-sliding-thumb
    // immediately on click with 0ms freeze, then commit the root attribute change on the next frame.
    deferredCommitRafRef.current = window.requestAnimationFrame(() => {
      deferredCommitRafRef.current = window.requestAnimationFrame(() => {
        deferredCommitRafRef.current = null;
        commitFn();
      });
    });
  };

  if (section === "appearance") {
    return (
      <div key="panel-appearance" className={`ade-settings-grid ${tabPanelAnimClass}`.trim()} data-testid="settings-appearance-section">
        <div className="ade-settings-section">
          <div className="ade-settings-section-bar">
            <h3>{t("appearance.sectionLook")}</h3>
          </div>
          <section className="info-card ade-settings-card is-grouped" data-testid="theme-appearance-card">
            <div className="ade-settings-row">
              <div className="ade-settings-label">
                <strong>{t("appearance.themeMode")}</strong>
                <span>{t("appearance.themeModeDesc")}</span>
              </div>
              <SlidingIndicatorTrack activeKey={optimisticTheme} className="ag-seg-pill" role="radiogroup" ariaLabel={t("appearance.themeMode")}>
                <button
                  type="button"
                  className={`ag-seg-opt ${optimisticTheme === "light" ? "active" : ""}`}
                  title={t("appearance.light")}
                  onClick={() => {
                    if (optimisticTheme === "light") return;
                    setOptimisticTheme("light");
                    scheduleAfterPillGlideStarts(() => {
                      if (theme !== "light") onToggleTheme();
                    });
                  }}
                >
                  <Sun size={14} />
                  <span>{t("appearance.light")}</span>
                </button>
                <button
                  type="button"
                  className={`ag-seg-opt ${optimisticTheme === "dark" ? "active" : ""}`}
                  title={t("appearance.dark")}
                  onClick={() => {
                    if (optimisticTheme === "dark") return;
                    setOptimisticTheme("dark");
                    scheduleAfterPillGlideStarts(() => {
                      if (theme !== "dark") onToggleTheme();
                    });
                  }}
                >
                  <Moon size={14} />
                  <span>{t("appearance.dark")}</span>
                </button>
              </SlidingIndicatorTrack>
            </div>

            <div className="ade-settings-row">
              <div className="ade-settings-label">
                <strong>{t("appearance.uiStyle")}</strong>
                <span>
                  {optimisticStyle === "google"
                    ? pick("Google M3 · 胶囊按钮、蓝调色调填充与开阔排版", "Google M3 · Pill controls, tonal blue accents, and airy spacing")
                    : optimisticStyle === "soft"
                      ? pick("暖灰柔光 · 大圆角同心曲线与暖米灰底色", "Warm Soft · Generous concentric radii with warm stone surfaces")
                      : optimisticStyle === "graphite"
                        ? pick("极简工程师 · 紧凑利落方角与高对比细描边", "Graphite Engineer · Crisp compact radii and high-contrast hairlines")
                        : pick("Apple HIG · macOS 同心圆角、纯净分层与克制控件", "Apple HIG · Concentric macOS radii, clean layering, and restrained chrome")}
                </span>
              </div>
              <SlidingIndicatorTrack activeKey={optimisticStyle || "apple"} className="ag-seg-pill" role="radiogroup" ariaLabel={t("appearance.uiStyle")}>
                {([
                  { id: "apple", label: "Apple HIG" },
                  { id: "google", label: "Google M3" },
                  { id: "soft", label: pick("暖灰柔光", "Warm Soft") },
                  { id: "graphite", label: pick("极简工程师", "Graphite") },
                ] as const).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`ag-seg-opt ${(optimisticStyle || "apple") === item.id ? "active" : ""}`}
                    onClick={() => {
                      if ((optimisticStyle || "apple") === item.id) return;
                      setOptimisticStyle(item.id);
                      scheduleAfterPillGlideStarts(() => patchUiPrefs({ uiStyle: item.id }));
                    }}
                  >
                    <span>{item.label}</span>
                  </button>
                ))}
              </SlidingIndicatorTrack>
            </div>

            <div className="ade-settings-col ade-home-layout-section" data-testid="settings-home-layout-row">
              <div className="ade-settings-label">
                <strong>{t("appearance.homeLayout")}</strong>
                <span>{t("appearance.homeLayoutDesc")}</span>
              </div>
              <div className="ade-home-layout-picker-wrap">
                <div
                  className="ade-home-layout-picker"
                  role="radiogroup"
                  aria-label={t("appearance.homeLayout")}
                  data-testid="settings-home-layout-picker"
                >
                  {homeLayoutOptions.map((opt) => {
                    const active = (uiPrefs.homeLayout || "classic") === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        data-testid={`home-layout-opt-${opt.id}`}
                        className={`ade-home-layout-card ${active ? "active" : ""}`}
                        onClick={() => {
                          patchUiPrefs({ homeLayout: opt.id as HomeLayoutPreset });
                          showToast(pick(`已切换新会话首页布局：${opt.label}`, `Home layout switched to ${opt.label}`), "ok");
                        }}
                      >
                        <div className={`ade-home-layout-wireframe is-${opt.id}`} aria-hidden="true">
                          {renderHomeLayoutWireframeSvg(opt.id)}
                        </div>
                        <div className="ade-home-layout-meta">
                          <div className="ade-home-layout-head">
                            <span className="ade-home-layout-name">{opt.label}</span>
                            {active && (
                              <span className="ade-home-layout-check" aria-hidden="true">
                                <Check size={10.5} strokeWidth={2.7} />
                              </span>
                            )}
                          </div>
                          <span className="ade-home-layout-desc">{opt.subtitle}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="ade-settings-col ade-bubble-style-section" data-testid="settings-bubble-style-row">
              <div className="ade-settings-label">
                <strong>{t("appearance.userBubbleStyle")}</strong>
                <span>{t("appearance.userBubbleStyleDesc")}</span>
              </div>
              <div className="ade-bubble-style-picker-wrap">
                <div
                  className="ade-bubble-style-picker"
                  role="radiogroup"
                  aria-label={t("appearance.userBubbleStyle")}
                  data-testid="settings-bubble-style-picker"
                >
                  {userBubbleOptions.map((opt) => {
                    const active = (uiPrefs.userBubbleStyle || "soft_cloud") === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        data-testid={`settings-bubble-style-${opt.id}`}
                        className={`ade-home-layout-card ade-bubble-style-card ${active ? "active" : ""}`}
                        onClick={() => {
                          patchUiPrefs({ userBubbleStyle: opt.id as UserBubbleStyle });
                          showToast(
                            pick(`已切换用户消息气泡：${opt.label}`, `User bubble style switched to ${opt.label}`),
                            "ok"
                          );
                        }}
                      >
                        <div className="ade-bubble-style-stage" aria-hidden="true">
                          <div className="ade-bubble-preview-user-row">
                            <span className={`ade-bubble-preview-pill is-${opt.id}`}>
                              {pick("并行审计本次 PR 变更", "Audit this PR in parallel")}
                            </span>
                          </div>
                          <div className="ade-bubble-preview-ai">
                            <span className="ade-bubble-preview-ai-dot" />
                            <div className="ade-bubble-preview-ai-lines">
                              <span className="ade-bubble-preview-ai-line is-wide" />
                              <span className="ade-bubble-preview-ai-line is-short" />
                            </div>
                          </div>
                        </div>
                        <div className="ade-home-layout-meta">
                          <div className="ade-home-layout-head">
                            <span className="ade-home-layout-name">{opt.label}</span>
                            {active && (
                              <span className="ade-home-layout-check" aria-hidden="true">
                                <Check size={10.5} strokeWidth={2.7} />
                              </span>
                            )}
                          </div>
                          <span className="ade-home-layout-desc">{opt.subtitle}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </section>
        </div>

        <div className="ade-settings-section">
          <div className="ade-settings-section-bar">
            <h3>{t("appearance.sectionTypography")}</h3>
          </div>
          <section className="info-card ade-settings-card is-grouped">
            <div className="ade-settings-row">
              <div className="ade-settings-label">
                <strong>{t("appearance.chatWidth")}</strong>
                <span>{t("appearance.chatWidthDesc")}</span>
              </div>
              <SlidingIndicatorTrack activeKey={uiPrefs.chatWidth || "standard"} className="ag-seg-pill" role="radiogroup" ariaLabel={t("appearance.chatWidth")} testId="settings-chat-width-selector">
                {([
                  { id: "narrow" as ChatWidthPreset, label: t("appearance.widthNarrow") },
                  { id: "standard" as ChatWidthPreset, label: t("appearance.widthStandard") },
                  { id: "wide" as ChatWidthPreset, label: t("appearance.widthWide") },
                ]).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`ag-seg-opt ${(uiPrefs.chatWidth || "standard") === item.id ? "active" : ""}`}
                    onClick={() => patchUiPrefs({ chatWidth: item.id })}
                  >
                    <span>{item.label}</span>
                  </button>
                ))}
              </SlidingIndicatorTrack>
            </div>

            <div className="ade-settings-row" data-testid="settings-trace-mode-row">
              <div className="ade-settings-label">
                <strong>{t("appearance.traceMode")}</strong>
                <span>
                  {(uiPrefs.traceDisplayMode || "segmented") === "unified"
                    ? t("appearance.traceUnifiedDesc")
                    : t("appearance.traceSegmentedDesc")}
                </span>
              </div>
              <SlidingIndicatorTrack
                activeKey={uiPrefs.traceDisplayMode || "segmented"}
                className="ag-seg-pill"
                role="radiogroup"
                ariaLabel={t("appearance.traceMode")}
                testId="settings-trace-mode-selector"
              >
                {([
                  { id: "segmented" as TraceDisplayMode, label: t("appearance.traceSegmented") },
                  { id: "unified" as TraceDisplayMode, label: t("appearance.traceUnified") },
                ]).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`settings-trace-mode-${item.id}`}
                    className={`ag-seg-opt ${(uiPrefs.traceDisplayMode || "segmented") === item.id ? "active" : ""}`}
                    onClick={() => patchUiPrefs({ traceDisplayMode: item.id })}
                  >
                    <span>{item.label}</span>
                  </button>
                ))}
              </SlidingIndicatorTrack>
            </div>

            <div className="ade-settings-row">
              <div className="ade-settings-label">
                <strong>{t("appearance.density")}</strong>
                <span>{t("appearance.densityDesc")}</span>
              </div>
              <SlidingIndicatorTrack activeKey={optimisticDensity} className="ag-seg-pill" role="radiogroup" ariaLabel={t("appearance.density")}>
                {([
                  { id: "compact", label: t("appearance.densityCompact") },
                  { id: "default", label: t("appearance.densityDefault") },
                  { id: "comfortable", label: t("appearance.densityComfortable") },
                ] as const).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`ag-seg-opt ${optimisticDensity === item.id ? "active" : ""}`}
                    onClick={() => {
                      if (optimisticDensity === item.id) return;
                      setOptimisticDensity(item.id);
                      scheduleAfterPillGlideStarts(() => patchUiPrefs({ uiDensity: item.id }));
                    }}
                  >
                    <span>{item.label}</span>
                  </button>
                ))}
              </SlidingIndicatorTrack>
            </div>

            <div className="ade-settings-row">
              <div className="ade-settings-label">
                <strong>{t("appearance.font")}</strong>
                <span>{t("appearance.fontDesc")}</span>
              </div>
              <div className="ade-font-controls">
                <SelectPopover
                  value={customFontMode || uiPrefs.customFont ? "custom" : uiPrefs.uiFont}
                  options={[
                    { value: "theme", label: pick("跟随主题", "Follow Theme"), subtitle: pick("使用当前视觉预设默认字体", "Default font stack for active preset") },
                    { value: "inter", label: pick("苹方 · Inter", "Inter / SF Pro"), subtitle: pick("现代无衬线，中英混排均衡", "Balanced modern sans-serif") },
                    { value: "noto", label: pick("思源 · 雅黑", "Noto Sans"), subtitle: pick("Windows 清晰屏显字体", "Crisp screen sans-serif") },
                    { value: "harmony", label: pick("鸿蒙 · MiSans", "HarmonyOS Sans"), subtitle: pick("柔和轻量中文阅读体验", "Clean lightweight reading font") },
                    { value: "serif", label: pick("衬线体", "Serif"), subtitle: pick("适合长文与报告精读", "Editorial serif for long reading") },
                    { value: "mono", label: pick("等宽极客", "Monospace"), subtitle: pick("代码与日志对齐风格", "Code & log aligned monospace") },
                    { value: "custom", label: pick("自定义本机字体…", "Custom System Font…"), subtitle: pick("手动输入本机已安装字体名", "Enter any installed local font name") },
                  ]}
                  onChange={(val) => {
                    if (val === "custom") {
                      setCustomFontMode(true);
                    } else {
                      setCustomFontMode(false);
                      patchUiPrefs({ uiFont: val as UiPrefs["uiFont"], customFont: "" });
                    }
                  }}
                  size="sm"
                  minMenuWidth={220}
                  style={{ minWidth: 196 }}
                  testId="theme-font-select"
                />
                {(customFontMode || Boolean(uiPrefs.customFont)) && (
                  <div className="ade-font-custom-row">
                    <input
                      className="input"
                      autoFocus
                      value={uiPrefs.customFont || ""}
                      onChange={(e) => patchUiPrefs({ customFont: e.target.value })}
                      placeholder={pick("输入本机字体名，如 LXGW WenKai", "Enter local font name, e.g. Inter")}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={() => {
                        setCustomFontMode(false);
                        patchUiPrefs({ customFont: "" });
                      }}
                    >
                      {t("common.clear")}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </section>
        </div>

        <div className="ade-settings-section">
          <div className="ade-settings-section-bar">
            <h3>{t("appearance.sectionMotion")}</h3>
          </div>
          <section className="info-card ade-settings-card is-grouped">
            <div className="ade-settings-row">
              <div className="ade-settings-label">
                <strong>{t("appearance.chatEffects")}</strong>
                <span>
                  {t("appearance.chatEffectsDesc")}
                  {uiPrefs.reduceMotion ? pick("（轻量性能模式下暂停）", " (paused in Lite mode)") : ""}
                </span>
              </div>
              <label className="ade-switch">
                <input
                  type="checkbox"
                  checked={uiPrefs.chatEffects}
                  onChange={(e) => {
                    patchUiPrefs({ chatEffects: e.target.checked });
                    showToast(
                      e.target.checked
                        ? pick("已开启对话精致微动效", "Micro-animations enabled")
                        : pick("已关闭对话微动效", "Micro-animations disabled"),
                      "info"
                    );
                  }}
                />
                <span>{uiPrefs.chatEffects ? (uiPrefs.reduceMotion ? pick("已暂停", "Paused") : t("common.enabled")) : t("common.disabled")}</span>
              </label>
            </div>

            <div className="ade-settings-row">
              <div className="ade-settings-label">
                <strong>{t("appearance.holidayEffects")}</strong>
                <span>
                  {t("appearance.holidayEffectsDesc")}
                  {uiPrefs.reduceMotion ? pick("（轻量性能模式下暂停）", " (paused in Lite mode)") : ""}
                </span>
              </div>
              <SlidingIndicatorTrack
                activeKey={(uiPrefs.holidayEffects || "auto") === "off" ? "off" : "auto"}
                className="ag-seg-pill"
                role="radiogroup"
                ariaLabel={t("appearance.holidayEffects")}
                testId="settings-holiday-effects-seg"
              >
                {(
                  [
                    { id: "auto", label: t("common.on") },
                    { id: "off", label: t("common.off") },
                  ] as Array<{ id: HolidayEffectsMode; label: string }>
                ).map((opt) => {
                  const isActive =
                    opt.id === "off"
                      ? (uiPrefs.holidayEffects || "auto") === "off"
                      : (uiPrefs.holidayEffects || "auto") !== "off";
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`ag-seg-opt ${isActive ? "active" : ""}`}
                      data-testid={`settings-holiday-${opt.id}`}
                      onClick={() => {
                        patchUiPrefs({ holidayEffects: opt.id });
                        showToast(
                          opt.id === "off"
                            ? pick("已关闭节日特效", "Seasonal effects disabled")
                            : pick("已开启节日特效（节日期间自动生效）", "Seasonal effects enabled (active on holiday dates)"),
                          "info"
                        );
                      }}
                    >
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </SlidingIndicatorTrack>
            </div>

            {isHolidayPreviewAllowed() && (uiPrefs.holidayEffects || "auto") !== "off" && (
              <div className="ade-settings-row ade-holiday-theme-row" data-testid="settings-holiday-theme-row">
                <div className="ade-settings-label">
                  <strong>
                    {pick("节日预览", "Holiday Preview")} <span className="ade-holiday-dev-tag">{pick("仅测试模式", "Test Mode Only")}</span>
                  </strong>
                  <span>{pick("外发版不提供手动选择，仅在测试模式下便于预览各节日视觉方案", "Preview seasonal themes locally in test mode")}</span>
                </div>
                <SlidingIndicatorTrack
                  activeKey={uiPrefs.holidayTheme || "auto"}
                  className="ag-seg-pill"
                  role="radiogroup"
                  ariaLabel={pick("节日测试预览", "Holiday preview")}
                  testId="settings-holiday-theme-seg"
                >
                  {HOLIDAY_THEME_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      className={`ag-seg-opt ${(uiPrefs.holidayTheme || "auto") === opt.id ? "active" : ""}`}
                      data-testid={`settings-holiday-theme-${opt.id}`}
                      onClick={() => {
                        patchUiPrefs({ holidayTheme: opt.id as HolidayThemeChoice });
                        showToast(
                          opt.id === "auto"
                            ? pick("已恢复按日期自动匹配", "Restored automatic date detection")
                            : pick(`测试预览：${opt.label}`, `Previewing: ${opt.labelEn}`),
                          "info"
                        );
                      }}
                    >
                      <span>{pick(opt.label, opt.labelEn)}</span>
                    </button>
                  ))}
                </SlidingIndicatorTrack>
              </div>
            )}

            <div className="ade-settings-row">
              <div className="ade-settings-label">
                <strong>{t("appearance.reduceMotion")}</strong>
                <span>{t("appearance.reduceMotionDesc")}</span>
              </div>
              <label className="ade-switch">
                <input
                  type="checkbox"
                  checked={uiPrefs.reduceMotion}
                  onChange={(e) => {
                    patchUiPrefs({ reduceMotion: e.target.checked });
                    showToast(
                      e.target.checked ? pick("已开启轻量性能模式", "Lite performance mode enabled") : pick("已恢复完整动效", "Full animations restored"),
                      "info"
                    );
                  }}
                />
                <span>{uiPrefs.reduceMotion ? t("common.enabled") : t("common.disabled")}</span>
              </label>
            </div>
          </section>
        </div>
      </div>
    );
  }

  return (
  <div key="panel-theme" className={`ade-settings-grid ${tabPanelAnimClass}`.trim()} data-testid="settings-theme-section">
    {/* R5: My Saved Custom Themes Library */}
    <div className="ade-settings-section">
      <div className="ade-settings-section-bar">
        <h3>
          <Palette size={13.5} />
          <span>{pick("我的主题库", "My Saved Themes")}</span>
        </h3>
        <button
          type="button"
          className="btn btn-xs btn-secondary"
          onClick={async () => {
            try {
              const res = await api.resetTheme();
              if (res?.active) applyActiveThemeFromBackend(res.active);
              setWallpaper({ ...DEFAULT_THEME_WALLPAPER });
              setActiveCustomThemeId(null);
              showToast(pick("已恢复系统默认主题（Dark · Apple HIG）", "Reset to default theme (Dark · Apple HIG)"), "ok");
            } catch (err: any) {
              showToast(err?.message || pick("重置主题失败", "Failed to reset theme"), "error");
            }
          }}
        >
          <RefreshCw size={11} />
          <span>{pick("恢复默认", "Reset Default")}</span>
        </button>
      </div>
      <section className="info-card ade-settings-card is-padded" data-testid="my-themes-card">

      <div className="ade-theme-save-bar">
        <input
          className="input"
          style={{ flex: "1 1 180px", minWidth: 160 }}
          placeholder={pick("输入新主题名称（如：深夜蓝壁纸、护眼暖阳）", "Theme name (e.g. Midnight Blue, Warm Paper)")}
          data-testid="save-theme-name-input"
          value={newThemeName}
          onChange={(e) => setNewThemeName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void handleSaveCurrentTheme();
            }
          }}
        />
        <input
          className="input"
          style={{ flex: "1 1 200px", minWidth: 160 }}
          placeholder={pick("备注说明（可选）", "Description (optional)")}
          value={newThemeDesc}
          onChange={(e) => setNewThemeDesc(e.target.value)}
        />
        <MorphActionButton
          status={saveThemeStatus}
          idleLabel={pick("保存当前为主题", "Save Theme")}
          loadingLabel={t("common.saving")}
          doneLabel={pick("已入主题库", "Saved")}
          idleIcon={<Save size={13} />}
          className="btn btn-sm btn-primary"
          disabled={savingTheme || (!newThemeName.trim() && saveThemeStatus !== "done")}
          testId="save-current-theme-btn"
          onClick={() => void handleSaveCurrentTheme()}
        />
      </div>

      {savedThemes.length === 0 ? (
        <div className="ade-empty-hint" style={{ padding: "12px 4px" }}>
          {pick(
            "暂未保存自定义主题。调整下方配色或背景图后输入名称点击保存即可。",
            "No saved themes yet. Customize colors or wallpaper below, enter a name, and click Save."
          )}
        </div>
      ) : (
        <div className="ade-theme-lib-grid">
          {savedThemes.map((item) => {
            const isActive = activeCustomThemeId === item.id;
            const modePal = item.custom_colors?.[item.mode === "light" ? "light" : "dark"];
            const bgHex =
              item.tokens?.["--bg"] ||
              modePal?.background ||
              (item.mode === "light" ? "#f7f8fa" : "#12151e");
            const accHex =
              item.tokens?.["--accent"] ||
              modePal?.accent ||
              "#4c8bf5";
            const fgHex =
              item.tokens?.["--text"] ||
              modePal?.foreground ||
              (item.mode === "light" ? "#1d1d1f" : "#eff2f7");
            const hasWp = Boolean(item.wallpaper?.image_url);
            return (
              <div
                key={item.id}
                className={`ade-theme-lib-card ${isActive ? "is-active" : ""}`}
                data-testid={`saved-theme-card-${item.id}`}
              >
                <div
                  className="ade-theme-swatch-preview"
                  style={{
                    backgroundColor: bgHex,
                    backgroundImage: hasWp
                      ? `linear-gradient(180deg, rgba(0,0,0,0.08), rgba(0,0,0,0.45)), url("${appendAuthToken(item.wallpaper!.image_url)}")`
                      : `linear-gradient(135deg, ${bgHex}, color-mix(in srgb, ${accHex} 22%, ${bgHex}))`,
                  }}
                >
                  <div className="ade-theme-swatch-dots">
                    <span className="ade-theme-swatch-dot" style={{ background: bgHex }} title={pick("背景色", "Background")} />
                    <span className="ade-theme-swatch-dot" style={{ background: fgHex }} title={pick("文字色", "Foreground")} />
                    <span className="ade-theme-swatch-dot" style={{ background: accHex }} title={pick("强调色", "Accent")} />
                  </div>
                  {hasWp && (
                    <span
                      className="badge"
                      style={{
                        position: "relative",
                        zIndex: 1,
                        background: "rgba(0,0,0,0.52)",
                        color: "#fff",
                        borderColor: "rgba(255,255,255,0.22)",
                      }}
                    >
                      {pick("背景图", "Wallpaper")}
                    </span>
                  )}
                </div>

                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                  <strong
                    style={{
                      fontSize: 13,
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={item.name}
                  >
                    {item.name}
                  </strong>
                  <span className="badge mono" style={{ flexShrink: 0 }}>
                    {item.mode === "light" ? t("appearance.light") : t("appearance.dark")} · {item.base_style}
                  </span>
                </div>

                {item.description && (
                  <span
                    className="wf-muted"
                    style={{
                      fontSize: 11.5,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={item.description}
                  >
                    {item.description}
                  </span>
                )}

                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, marginTop: 2 }}>
                  <span className="wf-muted" style={{ fontSize: 11 }}>
                    {item.source === "agent" ? pick("Agent 定制", "Agent Theme") : pick("我的主题", "Custom")}
                  </span>
                  <div style={{ display: "flex", gap: 5 }}>
                    <button
                      type="button"
                      className={`btn btn-xs ${isActive ? "btn-tinted" : "btn-primary"}`}
                      data-testid={`apply-theme-btn-${item.id}`}
                      onClick={() => void handleApplySavedTheme(item)}
                    >
                      {isActive ? <Check size={11} /> : null}
                      <span>{isActive ? pick("使用中", "Active") : pick("应用", "Apply")}</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      style={{ color: "var(--danger)" }}
                      title={t("common.delete")}
                      data-testid={`delete-theme-btn-${item.id}`}
                      onClick={() => void handleDeleteSavedTheme(item)}
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
      </section>
    </div>

    <div className="ade-settings-section">
      <div className="ade-settings-section-bar">
        <h3>{pick("自定义主题配色", "Custom Color Palettes")}</h3>
        <button
          type="button"
          className="btn btn-xs btn-secondary"
          onClick={() => {
            patchUiPrefs({
              customColors: {
                light: { ...DEFAULT_CUSTOM_COLORS.light },
                dark: { ...DEFAULT_CUSTOM_COLORS.dark },
              },
            });
            void api.resetTheme().catch(() => {});
            showToast(pick("已恢复预设默认配色", "Restored default colors"), "ok");
          }}
        >
          <RefreshCw size={11.5} />
          <span>{pick("恢复默认", "Reset")}</span>
        </button>
      </div>
      <section className="info-card ade-settings-card is-padded" data-testid="theme-colors-card">

      <div className="ade-theme-palette-grid">
      {([
        {
          mode: "light" as const,
          title: pick("浅色主题", "Light Palette"),
          defaults: { background: "#FFFFFF", foreground: "#1D1D1F", accent: "#2F75C3" },
        },
        {
          mode: "dark" as const,
          title: pick("深色主题", "Dark Palette"),
          defaults: { background: "#1E1E22", foreground: "#F5F5F7", accent: "#4C8DE0" },
        },
      ]).map((group) => {
        const pal = uiPrefs.customColors?.[group.mode] || DEFAULT_CUSTOM_COLORS[group.mode];
        const updateColor = (field: keyof ThemeColorPalette, rawVal: string) => {
          const cleaned = rawVal.trim();
          patchUiPrefs({
            customColors: {
              ...uiPrefs.customColors,
              [group.mode]: {
                ...pal,
                [field]: cleaned,
              },
            },
          });
        };
        return (
          <div key={group.mode} className="ade-theme-palette-group">
            <div className="ade-theme-palette-title">
              <span>{group.title}</span>
              {theme === group.mode && <span className="badge badge-accent">{pick("当前生效", "Active")}</span>}
            </div>
            <div className="ade-theme-palette-card">
              {([
                { key: "background" as const, label: pick("背景色", "Background"), fallback: group.defaults.background },
                { key: "foreground" as const, label: pick("前景色", "Foreground"), fallback: group.defaults.foreground },
                { key: "accent" as const, label: pick("强调色", "Accent"), fallback: group.defaults.accent },
              ]).map((row) => {
                const val = pal[row.key] || "";
                const swatchHex = /^#[0-9a-fA-F]{6}$/.test(val) ? val : row.fallback;
                return (
                  <div key={row.key} className="ade-theme-palette-row">
                    <span className="ade-theme-palette-label">{row.label}</span>
                    <label className="ade-color-pill">
                      <input
                        type="color"
                        className="ade-color-swatch-input"
                        value={swatchHex}
                        onChange={(e) => updateColor(row.key, e.target.value.toUpperCase())}
                      />
                      <span className="ade-color-swatch" style={{ background: swatchHex }} />
                      <input
                        type="text"
                        className="ade-color-hex mono"
                        maxLength={7}
                        placeholder={row.fallback}
                        value={val ? val.toUpperCase() : row.fallback}
                        onChange={(e) => {
                          const next = e.target.value.startsWith("#") ? e.target.value : `#${e.target.value}`;
                          updateColor(row.key, next);
                        }}
                      />
                    </label>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
      </div>
      </section>
    </div>

    {/* R5: Theme Background Image (Wallpaper) Card */}
    <div className="ade-settings-section">
      <div className="ade-settings-section-bar">
        <h3>{pick("背景图", "Wallpaper")}</h3>
        <div style={{ display: "flex", gap: 6 }}>
          <input
            ref={wallpaperInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            style={{ display: "none" }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleUploadWallpaperFile(file);
              e.target.value = "";
            }}
          />
          {wallpaper.image_url && (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              data-testid="clear-wallpaper-btn"
              onClick={() => updateWallpaperLive({ image_url: "" }, true)}
            >
              <X size={12} />
              <span>{pick("清除背景图", "Clear Wallpaper")}</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-xs btn-primary"
            disabled={uploadingWallpaper}
            data-testid="upload-wallpaper-btn"
            onClick={() => wallpaperInputRef.current?.click()}
          >
            {uploadingWallpaper ? <Loader2 size={12} className="spin" /> : <ImagePlus size={12} />}
            <span>{uploadingWallpaper ? pick("上传中…", "Uploading…") : pick("上传背景图", "Upload Image")}</span>
          </button>
        </div>
      </div>
      <section className="info-card ade-settings-card is-padded" data-testid="theme-wallpaper-card">

      <div className="ade-wp-preview-row">
        <div
          className="ade-wp-preview-box"
          style={
            wallpaper.image_url
              ? { backgroundImage: `url("${appendAuthToken(wallpaper.image_url)}")` }
              : undefined
          }
        >
          {!wallpaper.image_url && <span>{pick("尚未设置背景图", "No wallpaper set")}</span>}
        </div>
        <div style={{ flex: 1, minWidth: 220, display: "flex", flexDirection: "column", gap: 10 }}>
          <div className="ade-settings-row" style={{ padding: 0, border: "none" }}>
            <div className="ade-settings-label">
              <strong>{pick("显示范围", "Scope")}</strong>
              <span>{pick("全工作台沉浸背景或仅作用于主对话阅读区", "Cover entire workspace or chat area only")}</span>
            </div>
            <SlidingIndicatorTrack activeKey={wallpaper.scope} className="ag-seg-pill" role="radiogroup" ariaLabel={pick("背景图显示范围", "Wallpaper scope")}>
              {([
                { id: "all" as ThemeWallpaperScope, label: pick("全工作台", "Workspace") },
                { id: "chat" as ThemeWallpaperScope, label: pick("仅对话区", "Chat Only") },
              ]).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`ag-seg-opt ${wallpaper.scope === opt.id ? "active" : ""}`}
                  onClick={() => updateWallpaperLive({ scope: opt.id }, true)}
                >
                  <span>{opt.label}</span>
                </button>
              ))}
            </SlidingIndicatorTrack>
          </div>

          <div className="ade-settings-row" style={{ padding: 0, border: "none" }}>
            <div className="ade-settings-label">
              <strong>{pick("填充方式", "Image Fit")}</strong>
              <span>{pick("控制图片缩放与铺满策略", "Controls scaling and tiling behavior")}</span>
            </div>
            <SlidingIndicatorTrack activeKey={wallpaper.fit} className="ag-seg-pill" role="radiogroup" ariaLabel={pick("背景图填充方式", "Wallpaper fit")}>
              {([
                { id: "cover" as ThemeWallpaperFit, label: pick("裁切铺满", "Cover") },
                { id: "contain" as ThemeWallpaperFit, label: pick("完整适应", "Contain") },
                { id: "tile" as ThemeWallpaperFit, label: pick("平铺", "Tile") },
              ]).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`ag-seg-opt ${wallpaper.fit === opt.id ? "active" : ""}`}
                  onClick={() => updateWallpaperLive({ fit: opt.id }, true)}
                >
                  <span>{opt.label}</span>
                </button>
              ))}
            </SlidingIndicatorTrack>
          </div>
        </div>
      </div>

      <div className="ade-wp-sliders">
        <div className="ade-wp-slider-item">
          <div className="ade-wp-slider-head">
            <span>{pick("背景可见度", "Opacity")}</span>
            <span className="mono">{Math.round((wallpaper.opacity ?? 0.24) * 100)}%</span>
          </div>
          <input
            type="range"
            min={5}
            max={100}
            step={1}
            value={Math.round((wallpaper.opacity ?? 0.24) * 100)}
            onChange={(e) => updateWallpaperLive({ opacity: Number(e.target.value) / 100 })}
          />
        </div>
        <div className="ade-wp-slider-item">
          <div className="ade-wp-slider-head">
            <span>{pick("模糊柔和度", "Blur")}</span>
            <span className="mono">{Math.round(wallpaper.blur_px ?? 0)} px</span>
          </div>
          <input
            type="range"
            min={0}
            max={24}
            step={1}
            value={Math.round(wallpaper.blur_px ?? 0)}
            onChange={(e) => updateWallpaperLive({ blur_px: Number(e.target.value) })}
          />
        </div>
        <div className="ade-wp-slider-item">
          <div className="ade-wp-slider-head">
            <span>{pick("护眼文字遮罩", "Readability Scrim")}</span>
            <span className="mono">{Math.round((wallpaper.scrim ?? 0.35) * 100)}%</span>
          </div>
          <input
            type="range"
            min={0}
            max={85}
            step={1}
            value={Math.round((wallpaper.scrim ?? 0.35) * 100)}
            onChange={(e) => updateWallpaperLive({ scrim: Number(e.target.value) / 100 })}
          />
        </div>
      </div>

      {wallpaperAssets.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <span className="wf-muted" style={{ fontSize: 11.5 }}>{pick("已上传的本地背景图（点击快速切换）", "Uploaded local wallpapers (click to switch)")}</span>
          <div className="ade-wp-thumbs">
            {wallpaperAssets.map((asset) => (
              <button
                key={asset.filename}
                type="button"
                className={`ade-wp-thumb-btn ${wallpaper.image_url === asset.url ? "active" : ""}`}
                title={asset.filename}
                style={{ backgroundImage: `url("${appendAuthToken(asset.url)}")` }}
                onClick={() => updateWallpaperLive({ image_url: asset.url }, true)}
              />
            ))}
          </div>
        </div>
      )}
      </section>
    </div>
  </div>
  );
});
