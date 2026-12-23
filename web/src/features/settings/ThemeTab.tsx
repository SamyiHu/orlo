import React from "react";
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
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
  type ChatWidthPreset,
  type ThemeColorPalette,
  type UiPrefs,
} from "../../utils/uiPrefs";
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
  tabPanelAnimClass: string;
  theme: "dark" | "light";
  onToggleTheme: () => void;
  uiPrefs: UiPrefs;
  patchUiPrefs: (patch: Partial<UiPrefs>) => void;
  customFontMode: boolean;
  setCustomFontMode: (v: boolean) => void;
  fxPreviewOpen: boolean;
  setFxPreviewOpen: React.Dispatch<React.SetStateAction<boolean>>;
  fxReplayKey: number;
  fxInput: string;
  setFxInput: (v: string) => void;
  fxUserText: string;
  fxAiText: string;
  fxTurning: boolean;
  setFxTurning: React.Dispatch<React.SetStateAction<boolean>>;
  fxStreaming: boolean;
  triggerFxPreviewSend: () => void;
  replayFxShowcase: () => void;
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

export const ThemeTab: React.FC<ThemeTabProps> = ({
  tabPanelAnimClass,
  theme,
  onToggleTheme,
  uiPrefs,
  patchUiPrefs,
  customFontMode,
  setCustomFontMode,
  fxPreviewOpen,
  setFxPreviewOpen,
  fxReplayKey,
  fxInput,
  setFxInput,
  fxUserText,
  fxAiText,
  fxTurning,
  setFxTurning,
  fxStreaming,
  triggerFxPreviewSend,
  replayFxShowcase,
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
  return (
  <div key="panel-theme" className={`ade-settings-grid ${tabPanelAnimClass}`.trim()} data-testid="settings-theme-section">
    {/* R5: My Saved Custom Themes Library */}
    <section className="info-card ade-settings-card" data-testid="my-themes-card">
      <div className="ade-settings-card-head">
        <div>
          <h3 style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <Palette size={15} style={{ color: "var(--accent)" }} />
            <span>我的主题库</span>
          </h3>
          <p>将当前明暗模式、配色与背景图保存为自定义主题，方便随时切换</p>
        </div>
        <button
          type="button"
          className="btn btn-xs btn-secondary"
          onClick={async () => {
            try {
              const res = await api.resetTheme();
              if (res?.active) applyActiveThemeFromBackend(res.active);
              setWallpaper({ ...DEFAULT_THEME_WALLPAPER });
              setActiveCustomThemeId(null);
              showToast("已恢复系统默认主题（Dark · Apple HIG）", "ok");
            } catch (err: any) {
              showToast(err?.message || "重置主题失败", "error");
            }
          }}
        >
          <RefreshCw size={11} />
          <span>恢复默认</span>
        </button>
      </div>

      <div className="ade-theme-save-bar">
        <input
          className="input"
          style={{ flex: "1 1 180px", minWidth: 160 }}
          placeholder="输入新主题名称（如：深夜蓝壁纸、护眼暖阳）"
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
          placeholder="备注说明（可选）"
          value={newThemeDesc}
          onChange={(e) => setNewThemeDesc(e.target.value)}
        />
        <MorphActionButton
          status={saveThemeStatus}
          idleLabel="保存当前为主题"
          loadingLabel="正在保存…"
          doneLabel="已入主题库"
          idleIcon={<Save size={13} />}
          className="btn btn-sm btn-primary"
          disabled={savingTheme || (!newThemeName.trim() && saveThemeStatus !== "done")}
          testId="save-current-theme-btn"
          onClick={() => void handleSaveCurrentTheme()}
        />
      </div>

      {savedThemes.length === 0 ? (
        <div className="ade-empty-hint" style={{ padding: "12px 4px" }}>
          暂未保存自定义主题。调整下方配色或背景图后输入名称点击保存即可。
        </div>
      ) : (
        <div className="ade-theme-lib-grid">
          {savedThemes.map((t) => {
            const isActive = activeCustomThemeId === t.id;
            const modePal = t.custom_colors?.[t.mode === "light" ? "light" : "dark"];
            const bgHex =
              t.tokens?.["--bg"] ||
              modePal?.background ||
              (t.mode === "light" ? "#f7f8fa" : "#12151e");
            const accHex =
              t.tokens?.["--accent"] ||
              modePal?.accent ||
              "#4c8bf5";
            const fgHex =
              t.tokens?.["--text"] ||
              modePal?.foreground ||
              (t.mode === "light" ? "#1d1d1f" : "#eff2f7");
            const hasWp = Boolean(t.wallpaper?.image_url);
            return (
              <div
                key={t.id}
                className={`ade-theme-lib-card ${isActive ? "is-active" : ""}`}
                data-testid={`saved-theme-card-${t.id}`}
              >
                <div
                  className="ade-theme-swatch-preview"
                  style={{
                    backgroundColor: bgHex,
                    backgroundImage: hasWp
                      ? `linear-gradient(180deg, rgba(0,0,0,0.08), rgba(0,0,0,0.45)), url("${appendAuthToken(t.wallpaper!.image_url)}")`
                      : `linear-gradient(135deg, ${bgHex}, color-mix(in srgb, ${accHex} 22%, ${bgHex}))`,
                  }}
                >
                  <div className="ade-theme-swatch-dots">
                    <span className="ade-theme-swatch-dot" style={{ background: bgHex }} title="背景色" />
                    <span className="ade-theme-swatch-dot" style={{ background: fgHex }} title="文字色" />
                    <span className="ade-theme-swatch-dot" style={{ background: accHex }} title="强调色" />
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
                      背景图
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
                    title={t.name}
                  >
                    {t.name}
                  </strong>
                  <span className="badge mono" style={{ flexShrink: 0 }}>
                    {t.mode === "light" ? "浅色" : "深色"} · {t.base_style}
                  </span>
                </div>

                {t.description && (
                  <span
                    className="wf-muted"
                    style={{
                      fontSize: 11.5,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={t.description}
                  >
                    {t.description}
                  </span>
                )}

                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, marginTop: 2 }}>
                  <span className="wf-muted" style={{ fontSize: 11 }}>
                    {t.source === "agent" ? "Agent 定制" : "我的主题"}
                  </span>
                  <div style={{ display: "flex", gap: 5 }}>
                    <button
                      type="button"
                      className={`btn btn-xs ${isActive ? "btn-tinted" : "btn-primary"}`}
                      data-testid={`apply-theme-btn-${t.id}`}
                      onClick={() => void handleApplySavedTheme(t)}
                    >
                      {isActive ? <Check size={11} /> : null}
                      <span>{isActive ? "使用中" : "应用"}</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      style={{ color: "var(--danger)" }}
                      title="删除此主题"
                      data-testid={`delete-theme-btn-${t.id}`}
                      onClick={() => void handleDeleteSavedTheme(t)}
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

    <section className="info-card ade-settings-card" data-testid="theme-appearance-card">
      <div className="ade-settings-card-head">
        <div>
          <h3>外观与排版</h3>
          <p>切换明暗模式、视觉风格、对话宽度与字体</p>
        </div>
      </div>

      <div className="ade-settings-row">
        <div className="ade-settings-label">
          <strong>外观主题</strong>
          <span>深色与浅色双主题切换，支持同步持久化至本地主题配置</span>
        </div>
        <SlidingIndicatorTrack activeKey={theme} className="ag-seg-pill" role="radiogroup" ariaLabel="外观主题">
          <button
            type="button"
            className={`ag-seg-opt ${theme === "light" ? "active" : ""}`}
            title="浅色模式"
            onClick={() => theme !== "light" && onToggleTheme()}
          >
            <Sun size={14} />
            <span>浅色</span>
          </button>
          <button
            type="button"
            className={`ag-seg-opt ${theme === "dark" ? "active" : ""}`}
            title="深色模式"
            onClick={() => theme !== "dark" && onToggleTheme()}
          >
            <Moon size={14} />
            <span>深色</span>
          </button>
        </SlidingIndicatorTrack>
      </div>

      <div className="ade-settings-row">
        <div className="ade-settings-label">
          <strong>视觉风格</strong>
          <span>
            {uiPrefs.uiStyle === "google"
              ? "Google M3 · 胶囊按钮、蓝调色调填充、24px 容器与开阔排版"
              : uiPrefs.uiStyle === "soft"
                ? "暖灰柔光 · 大圆角同心曲线、暖米灰底色与弥散阴影"
                : uiPrefs.uiStyle === "graphite"
                  ? "极简工程师 · 紧凑利落方角、高对比细描边与密集信息排版"
                  : "Apple HIG · macOS 同心圆角、纯净分层、系统蓝与克制控件"}
          </span>
        </div>
        <SlidingIndicatorTrack activeKey={uiPrefs.uiStyle || "apple"} className="ag-seg-pill" role="radiogroup" ariaLabel="视觉风格">
          {([
            { id: "apple", label: "Apple HIG" },
            { id: "google", label: "Google M3" },
            { id: "soft", label: "暖灰柔光" },
            { id: "graphite", label: "极简工程师" },
          ] as const).map((item) => (
            <button
              key={item.id}
              type="button"
              className={`ag-seg-opt ${(uiPrefs.uiStyle || "apple") === item.id ? "active" : ""}`}
              onClick={() => patchUiPrefs({ uiStyle: item.id })}
            >
              <span>{item.label}</span>
            </button>
          ))}
        </SlidingIndicatorTrack>
      </div>

      <div className="ade-settings-row">
        <div className="ade-settings-label">
          <strong>对话页面宽度</strong>
          <span>调节 MainChat 对话流、欢迎页与输入框最大宽度，窄屏（660px）更适合长文精读</span>
        </div>
        <SlidingIndicatorTrack activeKey={uiPrefs.chatWidth || "standard"} className="ag-seg-pill" role="radiogroup" ariaLabel="对话页面宽度" testId="settings-chat-width-selector">
          {([
            { id: "narrow" as ChatWidthPreset, label: "窄 (660px)" },
            { id: "standard" as ChatWidthPreset, label: "标准 (840px)" },
            { id: "wide" as ChatWidthPreset, label: "宽屏" },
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

      <div className="ade-settings-row">
        <div className="ade-settings-label">
          <strong>界面字号密度</strong>
          <span>按屏幕尺寸调节整体信息密度</span>
        </div>
        <SlidingIndicatorTrack activeKey={uiPrefs.uiDensity} className="ag-seg-pill" role="radiogroup" ariaLabel="界面字号密度">
          {([
            { id: "compact", label: "紧凑" },
            { id: "default", label: "标准" },
            { id: "comfortable", label: "舒适" },
          ] as const).map((item) => (
            <button
              key={item.id}
              type="button"
              className={`ag-seg-opt ${uiPrefs.uiDensity === item.id ? "active" : ""}`}
              onClick={() => patchUiPrefs({ uiDensity: item.id })}
            >
              <span>{item.label}</span>
            </button>
          ))}
        </SlidingIndicatorTrack>
      </div>

      <div className="ade-settings-row">
        <div className="ade-settings-label">
          <strong>界面字体</strong>
          <span>切换全局正文与标题字体，支持下拉预设或自定义本机已安装字体</span>
        </div>
        <div className="ade-font-controls">
          <SelectPopover
            value={customFontMode || uiPrefs.customFont ? "custom" : uiPrefs.uiFont}
            options={[
              { value: "theme", label: "跟随主题", subtitle: "使用当前视觉预设默认字体" },
              { value: "inter", label: "苹方 · Inter", subtitle: "现代无衬线，中英混排均衡" },
              { value: "noto", label: "思源 · 雅黑", subtitle: "Windows 清晰屏显字体" },
              { value: "harmony", label: "鸿蒙 · MiSans", subtitle: "柔和轻量中文阅读体验" },
              { value: "serif", label: "衬线体", subtitle: "适合长文与报告精读" },
              { value: "mono", label: "等宽极客", subtitle: "代码与日志对齐风格" },
              { value: "custom", label: "自定义本机字体…", subtitle: "手动输入本机已安装字体名" },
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
            style={{ minWidth: 180 }}
            testId="theme-font-select"
          />
          {(customFontMode || Boolean(uiPrefs.customFont)) && (
            <div className="ade-font-custom-row">
              <input
                className="input"
                autoFocus
                value={uiPrefs.customFont || ""}
                onChange={(e) => patchUiPrefs({ customFont: e.target.value })}
                placeholder="输入本机字体名，如 LXGW WenKai"
              />
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={() => {
                  setCustomFontMode(false);
                  patchUiPrefs({ customFont: "" });
                }}
              >
                清除
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="ade-settings-row">
        <div className="ade-settings-label">
          <strong>界面微动效</strong>
          <span>
            消息入场、流式光标与输入边框过渡动画
            {uiPrefs.reduceMotion ? "（轻量性能模式下暂停）" : ""}
          </span>
        </div>
        <label className="ade-switch">
          <input
            type="checkbox"
            checked={uiPrefs.chatEffects}
            onChange={(e) => {
              patchUiPrefs({ chatEffects: e.target.checked });
              showToast(e.target.checked ? "已开启对话精致微动效" : "已关闭对话微动效", "info");
            }}
          />
          <span>{uiPrefs.chatEffects ? (uiPrefs.reduceMotion ? "已暂停" : "已开启") : "已关闭"}</span>
        </label>
      </div>

      {/* Collapsible Interactive Live Chat Effects Preview */}
      <div
        className={`ade-fx-preview ${uiPrefs.chatEffects && !uiPrefs.reduceMotion ? "is-on" : "is-off"} ${fxPreviewOpen ? "is-open" : "is-collapsed"}`}
      >
        <div
          className="ade-fx-preview-head"
          role="button"
          tabIndex={0}
          aria-expanded={fxPreviewOpen}
          onClick={() => setFxPreviewOpen((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setFxPreviewOpen((v) => !v);
            }
          }}
        >
          <span className="ade-fx-preview-title">
            实时特效预览 · {uiPrefs.chatEffects && !uiPrefs.reduceMotion ? "动效运行中" : "已静默关闭"}
          </span>
          <div className="ade-fx-preview-head-actions" onClick={(e) => e.stopPropagation()}>
            {fxPreviewOpen && (
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={replayFxShowcase}
                title="重置为持续演示态并重播入场动画"
              >
                <RefreshCw size={11} />
                <span>重播演示</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={() => setFxPreviewOpen((v) => !v)}
            >
              <span>{fxPreviewOpen ? "收起" : "展开试玩"}</span>
              {fxPreviewOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
          </div>
        </div>

        {fxPreviewOpen && (
          <div className="ade-fx-preview-stage">
            <div className="ade-fx-preview-feed" key={fxReplayKey}>
              <div className="ade-fx-preview-user ade-msg-user">
                <span className="ade-fx-bubble">{fxUserText}</span>
              </div>
              <div className={`trace-group ${fxTurning ? "live" : ""} ade-fx-preview-trace`}>
                <span className="trace-group-title">
                  {fxTurning ? "思考中…" : "已完成思考"}
                </span>
              </div>
              <div className={`ade-msg-ai ${fxStreaming ? "is-streaming" : ""} ade-fx-preview-ai`}>
                <div className="ade-msg-ai-body">
                  <p>{fxAiText || "…"}</p>
                </div>
              </div>
            </div>

            <div className={`composer-card ade-fx-preview-composer ${fxTurning ? "is-turning" : ""}`}>
              <textarea
                className="composer-textarea ade-fx-preview-input"
                rows={1}
                placeholder="输入任意文字按 Enter 发送，试玩入场、流式光标与整圈流光…"
                value={fxInput}
                onChange={(e) => setFxInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    triggerFxPreviewSend();
                  }
                }}
              />
              <div className="ade-fx-preview-composer-foot">
                <button
                  type="button"
                  className={`ade-fx-ring-chip ${fxTurning ? "is-active" : ""}`}
                  onClick={() => setFxTurning((v) => !v)}
                  title="手动切换整圈绕边流光运行态"
                >
                  <span className="ade-fx-ring-dot" />
                  <span>{fxTurning ? "绕边流光：运行中" : "绕边流光：待机"}</span>
                </button>
                <button
                  type="button"
                  className="composer-send-btn ade-fx-preview-send"
                  disabled={!fxInput.trim()}
                  onClick={triggerFxPreviewSend}
                  title="发送测试消息"
                >
                  <ArrowUp size={14} />
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="ade-settings-row">
        <div className="ade-settings-label">
          <strong>轻量性能模式</strong>
          <span>关闭毛玻璃模糊与过渡动画，降低 GPU 合成开销</span>
        </div>
        <label className="ade-switch">
          <input
            type="checkbox"
            checked={uiPrefs.reduceMotion}
            onChange={(e) => {
              patchUiPrefs({ reduceMotion: e.target.checked });
              showToast(e.target.checked ? "已开启轻量性能模式" : "已恢复完整动效", "info");
            }}
          />
          <span>{uiPrefs.reduceMotion ? "已开启" : "已关闭"}</span>
        </label>
      </div>
    </section>

    <section className="info-card ade-settings-card" data-testid="theme-colors-card">
      <div className="ade-settings-card-head">
        <div>
          <h3>自定义主题配色</h3>
          <p>分别微调浅色与深色模式的背景色、前景色与强调色，修改后即时生效</p>
        </div>
        <button
          type="button"
          className="btn btn-sm btn-secondary"
          onClick={() => {
            patchUiPrefs({
              customColors: {
                light: { ...DEFAULT_CUSTOM_COLORS.light },
                dark: { ...DEFAULT_CUSTOM_COLORS.dark },
              },
            });
            void api.resetTheme().catch(() => {});
            showToast("已恢复预设默认配色", "ok");
          }}
        >
          <RefreshCw size={12} />
          <span>恢复默认</span>
        </button>
      </div>

      {([
        {
          mode: "light" as const,
          title: "浅色主题 (Light Theme)",
          defaults: { background: "#FFFFFF", foreground: "#1D1D1F", accent: "#2F75C3" },
        },
        {
          mode: "dark" as const,
          title: "深色主题 (Dark Theme)",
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
              {theme === group.mode && <span className="badge badge-accent">当前生效</span>}
            </div>
            <div className="ade-theme-palette-card">
              {([
                { key: "background" as const, label: "背景色 (Background)", fallback: group.defaults.background },
                { key: "foreground" as const, label: "前景色 (Foreground)", fallback: group.defaults.foreground },
                { key: "accent" as const, label: "强调色 (Accent)", fallback: group.defaults.accent },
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
    </section>

    {/* R5: Theme Background Image (Wallpaper) Card */}
    <section className="info-card ade-settings-card" data-testid="theme-wallpaper-card">
      <div className="ade-settings-card-head">
        <div>
          <h3>背景图</h3>
          <p>为工作台或对话区设置本地背景图，可调节透明度、模糊度与遮罩</p>
        </div>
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
              <span>清除背景图</span>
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
            <span>{uploadingWallpaper ? "上传中…" : "上传背景图"}</span>
          </button>
        </div>
      </div>

      <div className="ade-wp-preview-row">
        <div
          className="ade-wp-preview-box"
          style={
            wallpaper.image_url
              ? { backgroundImage: `url("${appendAuthToken(wallpaper.image_url)}")` }
              : undefined
          }
        >
          {!wallpaper.image_url && <span>尚未设置背景图</span>}
        </div>
        <div style={{ flex: 1, minWidth: 220, display: "flex", flexDirection: "column", gap: 10 }}>
          <div className="ade-settings-row" style={{ padding: 0, border: "none" }}>
            <div className="ade-settings-label">
              <strong>显示范围</strong>
              <span>全工作台沉浸背景或仅作用于主对话阅读区</span>
            </div>
            <SlidingIndicatorTrack activeKey={wallpaper.scope} className="ag-seg-pill" role="radiogroup" ariaLabel="背景图显示范围">
              {([
                { id: "all" as ThemeWallpaperScope, label: "全工作台" },
                { id: "chat" as ThemeWallpaperScope, label: "仅对话区" },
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
              <strong>填充方式</strong>
              <span>控制图片缩放与铺满策略</span>
            </div>
            <SlidingIndicatorTrack activeKey={wallpaper.fit} className="ag-seg-pill" role="radiogroup" ariaLabel="背景图填充方式">
              {([
                { id: "cover" as ThemeWallpaperFit, label: "裁切铺满" },
                { id: "contain" as ThemeWallpaperFit, label: "完整适应" },
                { id: "tile" as ThemeWallpaperFit, label: "平铺" },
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
            <span>背景可见度</span>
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
            <span>模糊柔和度</span>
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
            <span>护眼文字遮罩</span>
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
          <span className="wf-muted" style={{ fontSize: 11.5 }}>已上传的本地背景图（点击快速切换）</span>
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
  );
};
