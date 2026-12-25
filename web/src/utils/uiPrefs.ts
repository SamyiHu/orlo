import { appendAuthToken } from "../api/client";
import { resolveLocale, type ResolvedLocale, type UiLocaleChoice } from "../i18n/types";
import type { ThemeWallpaperConfig } from "../types";
import {
  HOLIDAY_THEME_OPTIONS,
  detectHolidayForDate,
  getNewYearDisplayYear,
  resolveHolidayTheme,
  type HolidayThemeChoice,
  type HolidayThemeId,
} from "./holidayCalendar";

export {
  HOLIDAY_THEME_OPTIONS,
  getNewYearDisplayYear,
  type HolidayThemeChoice,
  type HolidayThemeId,
};

export type DefaultLandingTab = "daily" | "inbox" | "studio" | "bots";
export type UiDensity = "compact" | "default" | "comfortable";
export type UiStylePreset = "apple" | "google" | "soft" | "graphite";
export type UiFontPreset = "theme" | "inter" | "noto" | "harmony" | "serif" | "mono";
export type SendShortcutMode = "enter" | "ctrl_enter";
export type BusySendMode = "queue" | "steer";
export type ChatWidthPreset = "narrow" | "standard" | "wide";
export type HomeLayoutPreset = "classic" | "antigravity" | "codex" | "docked";
export type TraceDisplayMode = "segmented" | "unified";
export type CanvasEdgeStyle = "ortho" | "bezier";
export type SidebarMode = "focus" | "full";
export type HolidayEffectsMode = "auto" | "on" | "off";
export type UsageMetricMode = "speed" | "total_tokens";
export type { ResolvedLocale, UiLocaleChoice };

export interface HomeLayoutOptionMeta {
  id: HomeLayoutPreset;
  label: string;
  shortLabel: string;
  subtitle: string;
}

export const HOME_LAYOUT_OPTIONS: readonly HomeLayoutOptionMeta[] = [
  {
    id: "classic",
    label: "经典居中",
    shortLabel: "经典居中",
    subtitle: "居中品牌问候、一体输入舱与 2×2 快捷卡片",
  },
  {
    id: "antigravity",
    label: "极简底舱",
    shortLabel: "极简底舱",
    subtitle: "居中品牌问候、无边框快捷列表与底部一体输入舱",
  },
  {
    id: "codex",
    label: "任务看板",
    shortLabel: "任务看板",
    subtitle: "上方左对齐快捷任务与会话看板，底部一体输入舱",
  },
  {
    id: "docked",
    label: "纯净沉底",
    shortLabel: "纯净沉底",
    subtitle: "零卡片干扰 · 极简状态留白与底部一体输入舱",
  },
] as const;

export const HOME_LAYOUT_OPTIONS_EN: readonly HomeLayoutOptionMeta[] = [
  {
    id: "classic",
    label: "Classic Centered",
    shortLabel: "Classic",
    subtitle: "Centered greeting, unified composer, and 2×2 quick-start cards",
  },
  {
    id: "antigravity",
    label: "Minimal Dock",
    shortLabel: "Minimal",
    subtitle: "Centered greeting, borderless starter list, and bottom composer",
  },
  {
    id: "codex",
    label: "Task Board",
    shortLabel: "Task Board",
    subtitle: "Left-aligned quick actions & recent sessions above a bottom composer",
  },
  {
    id: "docked",
    label: "Pure Canvas",
    shortLabel: "Pure",
    subtitle: "Zero card clutter — calm negative space with a bottom composer",
  },
] as const;

export function getHomeLayoutOptions(locale: ResolvedLocale): readonly HomeLayoutOptionMeta[] {
  return locale === "en-US" ? HOME_LAYOUT_OPTIONS_EN : HOME_LAYOUT_OPTIONS;
}

export const UI_FONT_STACKS: Record<Exclude<UiFontPreset, "theme">, string> = {
  inter: '"Inter", "SF Pro Text", "PingFang SC", "Segoe UI", "Microsoft YaHei", system-ui, sans-serif',
  noto: '"Noto Sans SC", "Source Han Sans SC", "Microsoft YaHei", "PingFang SC", system-ui, sans-serif',
  harmony: '"HarmonyOS Sans SC", "MiSans", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif',
  serif: '"Noto Serif SC", "Source Han Serif SC", "Songti SC", Georgia, "Times New Roman", serif',
  mono: '"JetBrains Mono", "Cascadia Code", "Fira Code", "PingFang SC", "Microsoft YaHei", monospace',
};

export interface NotifyEventPrefs {
  replyDone: boolean;
  gateWait: boolean;
  runError: boolean;
}

export interface ThemeColorPalette {
  background: string;
  foreground: string;
  accent: string;
}

export interface CustomThemeColors {
  light: ThemeColorPalette;
  dark: ThemeColorPalette;
}

export const UI_PREFS_SCHEMA_VERSION = 1;

export interface UiPrefs {
  schemaVersion: number;
  locale: UiLocaleChoice;
  defaultTab: DefaultLandingTab;
  uiStyle: UiStylePreset;
  uiFont: UiFontPreset;
  customFont: string;
  uiDensity: UiDensity;
  uiScale: number;
  chatWidth: ChatWidthPreset;
  homeLayout: HomeLayoutPreset;
  traceDisplayMode: TraceDisplayMode;
  reduceMotion: boolean;
  chatEffects: boolean;
  holidayEffects: HolidayEffectsMode;
  holidayTheme: HolidayThemeChoice;
  usageMetricMode: UsageMetricMode;
  showSidebarPerfHud: boolean;
  sectionGuidesEnabled: boolean;
  canvasEdgeStyle: CanvasEdgeStyle;
  sidebarMode: SidebarMode;
  sendShortcut: SendShortcutMode;
  busySendMode: BusySendMode;
  slowApiThresholdMs: number;
  notifyOnlyWhenHidden: boolean;
  notifyEvents: NotifyEventPrefs;
  customColors: CustomThemeColors;
  /** Sparse user keyboard shortcut overrides (`shortcutId -> canonical combo` or `""` to disable). */
  keybindings: Record<string, string>;
}

const STORAGE_KEY = "wf_ui_prefs_v1";

export const DEFAULT_CUSTOM_COLORS: CustomThemeColors = {
  light: { background: "", foreground: "", accent: "" },
  dark: { background: "", foreground: "", accent: "" },
};

export const DEFAULT_UI_PREFS: UiPrefs = {
  schemaVersion: UI_PREFS_SCHEMA_VERSION,
  locale: "auto",
  defaultTab: "daily",
  uiStyle: "apple",
  uiFont: "theme",
  customFont: "",
  uiDensity: "default",
  uiScale: 0,
  chatWidth: "standard",
  homeLayout: "classic",
  traceDisplayMode: "segmented",
  reduceMotion: false,
  chatEffects: true,
  holidayEffects: "auto",
  holidayTheme: "auto",
  usageMetricMode: "speed",
  showSidebarPerfHud: false,
  sectionGuidesEnabled: true,
  canvasEdgeStyle: "ortho",
  sidebarMode: "focus",
  sendShortcut: "enter",
  busySendMode: "queue",
  slowApiThresholdMs: 200,
  notifyOnlyWhenHidden: false,
  notifyEvents: {
    replyDone: true,
    gateWait: true,
    runError: true,
  },
  customColors: {
    light: { ...DEFAULT_CUSTOM_COLORS.light },
    dark: { ...DEFAULT_CUSTOM_COLORS.dark },
  },
  keybindings: {},
};

const listeners = new Set<(prefs: UiPrefs) => void>();

const VALID_LOCALES = new Set<UiLocaleChoice>(["auto", "zh-CN", "en-US"]);
const VALID_TABS = new Set<DefaultLandingTab>(["daily", "inbox", "studio", "bots"]);
const VALID_STYLES = new Set<UiStylePreset>(["apple", "google", "soft", "graphite"]);
const VALID_FONTS = new Set<UiFontPreset>(["theme", "inter", "noto", "harmony", "serif", "mono"]);
const VALID_DENSITIES = new Set<UiDensity>(["compact", "default", "comfortable"]);
const VALID_CHAT_WIDTHS = new Set<ChatWidthPreset>(["narrow", "standard", "wide"]);
const VALID_HOME_LAYOUTS = new Set<HomeLayoutPreset>(["classic", "antigravity", "codex", "docked"]);
const VALID_TRACE_DISPLAY_MODES = new Set<TraceDisplayMode>(["segmented", "unified"]);
const VALID_EDGE_STYLES = new Set<CanvasEdgeStyle>(["ortho", "bezier"]);
const VALID_SIDEBAR_MODES = new Set<SidebarMode>(["focus", "full"]);
const VALID_SEND_SHORTCUTS = new Set<SendShortcutMode>(["enter", "ctrl_enter"]);
const VALID_BUSY_SEND_MODES = new Set<BusySendMode>(["queue", "steer"]);
const VALID_HOLIDAY_MODES = new Set<HolidayEffectsMode>(["auto", "on", "off"]);
const VALID_HOLIDAY_THEMES = new Set<HolidayThemeChoice>([
  "auto",
  "christmas",
  "new_year",
  "lunar_eve",
  "spring_festival",
  "lantern_festival",
]);
const VALID_USAGE_METRIC_MODES = new Set<UsageMetricMode>(["speed", "total_tokens"]);

let runtimeHolidayTestMode = false;

export function isHolidayPreviewAllowed(): boolean {
  const isDev = Boolean((import.meta as any)?.env?.DEV);
  return runtimeHolidayTestMode || isDev;
}

export function setHolidayTestMode(enabled: boolean): void {
  const next = Boolean(enabled);
  if (runtimeHolidayTestMode === next) return;
  runtimeHolidayTestMode = next;
  const cur = loadUiPrefs();
  listeners.forEach((fn) => {
    try {
      fn(cur);
    } catch {
      // ignore subscriber errors
    }
  });
}

export function isHolidaySeason(now: Date = new Date()): boolean {
  return detectHolidayForDate(now) !== null;
}

export function resolveActiveHoliday(
  prefs: Pick<UiPrefs, "holidayEffects" | "reduceMotion"> & { holidayTheme?: HolidayThemeChoice },
  now: Date = new Date()
): HolidayThemeId | null {
  return resolveHolidayTheme(
    prefs.holidayEffects || "auto",
    prefs.holidayTheme || "auto",
    Boolean(prefs.reduceMotion),
    now,
    isHolidayPreviewAllowed()
  );
}

export function isHolidayEffectsActive(
  prefs: Pick<UiPrefs, "holidayEffects" | "reduceMotion"> & { holidayTheme?: HolidayThemeChoice },
  now: Date = new Date()
): boolean {
  return resolveActiveHoliday(prefs, now) !== null;
}

/**
 * Forward- and backward-compatible migration hook for persisted user UI preferences.
 * Future releases MUST migrate legacy keys here instead of dropping or resetting user designs.
 */
export function migrateUiPrefs(raw: unknown): UiPrefs {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_UI_PREFS };
  }
  const parsed = raw as Record<string, any>;
  const merged: UiPrefs = {
    ...DEFAULT_UI_PREFS,
    ...parsed,
    schemaVersion: UI_PREFS_SCHEMA_VERSION,
    locale: VALID_LOCALES.has(parsed.locale) ? parsed.locale : DEFAULT_UI_PREFS.locale,
    defaultTab: VALID_TABS.has(parsed.defaultTab) ? parsed.defaultTab : DEFAULT_UI_PREFS.defaultTab,
    uiStyle: VALID_STYLES.has(parsed.uiStyle) ? parsed.uiStyle : DEFAULT_UI_PREFS.uiStyle,
    uiFont: VALID_FONTS.has(parsed.uiFont) ? parsed.uiFont : DEFAULT_UI_PREFS.uiFont,
    uiDensity: VALID_DENSITIES.has(parsed.uiDensity) ? parsed.uiDensity : DEFAULT_UI_PREFS.uiDensity,
    chatWidth: VALID_CHAT_WIDTHS.has(parsed.chatWidth) ? parsed.chatWidth : DEFAULT_UI_PREFS.chatWidth,
    homeLayout: VALID_HOME_LAYOUTS.has(parsed.homeLayout)
      ? parsed.homeLayout
      : DEFAULT_UI_PREFS.homeLayout,
    traceDisplayMode: VALID_TRACE_DISPLAY_MODES.has(parsed.traceDisplayMode)
      ? parsed.traceDisplayMode
      : DEFAULT_UI_PREFS.traceDisplayMode,
    canvasEdgeStyle: VALID_EDGE_STYLES.has(parsed.canvasEdgeStyle)
      ? parsed.canvasEdgeStyle
      : DEFAULT_UI_PREFS.canvasEdgeStyle,
    sidebarMode: VALID_SIDEBAR_MODES.has(parsed.sidebarMode)
      ? parsed.sidebarMode
      : DEFAULT_UI_PREFS.sidebarMode,
    sendShortcut: VALID_SEND_SHORTCUTS.has(parsed.sendShortcut)
      ? parsed.sendShortcut
      : DEFAULT_UI_PREFS.sendShortcut,
    busySendMode: VALID_BUSY_SEND_MODES.has(parsed.busySendMode)
      ? parsed.busySendMode
      : DEFAULT_UI_PREFS.busySendMode,
    holidayEffects: VALID_HOLIDAY_MODES.has(parsed.holidayEffects)
      ? parsed.holidayEffects
      : DEFAULT_UI_PREFS.holidayEffects,
    holidayTheme: VALID_HOLIDAY_THEMES.has(parsed.holidayTheme)
      ? parsed.holidayTheme
      : DEFAULT_UI_PREFS.holidayTheme,
    usageMetricMode: VALID_USAGE_METRIC_MODES.has(parsed.usageMetricMode)
      ? parsed.usageMetricMode
      : DEFAULT_UI_PREFS.usageMetricMode,
    notifyEvents: {
      ...DEFAULT_UI_PREFS.notifyEvents,
      ...(parsed?.notifyEvents || {}),
    },
    customColors: {
      light: {
        ...DEFAULT_CUSTOM_COLORS.light,
        ...(parsed?.customColors?.light || {}),
      },
      dark: {
        ...DEFAULT_CUSTOM_COLORS.dark,
        ...(parsed?.customColors?.dark || {}),
      },
    },
    keybindings: (() => {
      const out: Record<string, string> = {};
      if (parsed?.keybindings && typeof parsed.keybindings === "object" && !Array.isArray(parsed.keybindings)) {
        for (const [k, v] of Object.entries(parsed.keybindings as Record<string, unknown>)) {
          if (typeof k === "string" && k.trim() && typeof v === "string") {
            out[k] = v.trim();
          }
        }
      }
      return out;
    })(),
  };
  return merged;
}

export function loadUiPrefs(): UiPrefs {
  if (typeof window === "undefined") return { ...DEFAULT_UI_PREFS };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_UI_PREFS };
    return migrateUiPrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_UI_PREFS };
  }
}

export function resolveAutoUiScale(): number {
  // Responsive 2K/4K typography and fluid clamp() widths are handled natively in tokens.css;
  // avoid auto-applying CSS zoom on wide screens, which causes double-scaling and WebView2 clipping.
  return 1;
}

function parseHexColor(hex: string): [number, number, number] | null {
  const clean = hex.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  }
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    return [
      parseInt(clean[0] + clean[0], 16),
      parseInt(clean[1] + clean[1], 16),
      parseInt(clean[2] + clean[2], 16),
    ];
  }
  return null;
}

function shiftHexLuminance(rgb: [number, number, number], delta: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n + delta)));
  const [r, g, b] = rgb.map(clamp);
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

export function applyCustomThemeColors(prefs: UiPrefs, explicitTheme?: "light" | "dark"): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const activeMode = explicitTheme || (root.getAttribute("data-theme") === "dark" ? "dark" : "light");
  const pal = prefs.customColors?.[activeMode] || DEFAULT_CUSTOM_COLORS[activeMode];

  const setOrClear = (prop: string, val: string | null) => {
    if (val) root.style.setProperty(prop, val);
    else root.style.removeProperty(prop);
  };

  const bgRgb = pal.background ? parseHexColor(pal.background) : null;
  if (bgRgb) {
    const hex = pal.background.startsWith("#") ? pal.background : `#${pal.background}`;
    setOrClear("--bg-panel", hex);
    setOrClear("--shell-card-bg", hex);
    setOrClear("--bg-canvas", shiftHexLuminance(bgRgb, activeMode === "dark" ? -6 : -4));
    setOrClear("--shell-rail-bg", shiftHexLuminance(bgRgb, activeMode === "dark" ? -8 : -9));
    setOrClear("--surface-rail", shiftHexLuminance(bgRgb, activeMode === "dark" ? -8 : -9));
    setOrClear("--bg-input", shiftHexLuminance(bgRgb, activeMode === "dark" ? -4 : -8));
    setOrClear("--bg-card", activeMode === "dark" ? shiftHexLuminance(bgRgb, 8) : hex);
    setOrClear("--surface-card", activeMode === "dark" ? shiftHexLuminance(bgRgb, 8) : hex);
    setOrClear("--bg-elevated", shiftHexLuminance(bgRgb, activeMode === "dark" ? 14 : -10));
    setOrClear("--surface-popover", activeMode === "dark" ? shiftHexLuminance(bgRgb, 12) : hex);
  } else {
    setOrClear("--bg-panel", null);
    setOrClear("--shell-card-bg", null);
    setOrClear("--bg-canvas", null);
    setOrClear("--shell-rail-bg", null);
    setOrClear("--surface-rail", null);
    setOrClear("--bg-input", null);
    setOrClear("--bg-card", null);
    setOrClear("--surface-card", null);
    setOrClear("--bg-elevated", null);
    setOrClear("--surface-popover", null);
  }

  const fgRgb = pal.foreground ? parseHexColor(pal.foreground) : null;
  if (fgRgb) {
    const hex = pal.foreground.startsWith("#") ? pal.foreground : `#${pal.foreground}`;
    setOrClear("--text", hex);
  } else {
    setOrClear("--text", null);
  }

  const accRgb = pal.accent ? parseHexColor(pal.accent) : null;
  if (accRgb) {
    const hex = pal.accent.startsWith("#") ? pal.accent : `#${pal.accent}`;
    setOrClear("--accent", hex);
    setOrClear("--border-focus", hex);
    setOrClear("--accent-rgb", `${accRgb[0]}, ${accRgb[1]}, ${accRgb[2]}`);
    setOrClear("--accent-hover", shiftHexLuminance(accRgb, activeMode === "dark" ? 18 : -18));
    setOrClear("--accent-soft", `rgba(${accRgb[0]}, ${accRgb[1]}, ${accRgb[2]}, ${activeMode === "dark" ? 0.16 : 0.11})`);
  } else {
    setOrClear("--accent", null);
    setOrClear("--border-focus", null);
    setOrClear("--accent-rgb", null);
    setOrClear("--accent-hover", null);
    setOrClear("--accent-soft", null);
  }
}

let lastAppliedZoom: number | null = null;
let themeSwitchRaf1: number | null = null;
let themeSwitchRaf2: number | null = null;

export function withInstantThemeSwitch(apply: () => void): void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    apply();
    return;
  }
  const root = document.documentElement;
  if (themeSwitchRaf1 !== null) {
    window.cancelAnimationFrame(themeSwitchRaf1);
    themeSwitchRaf1 = null;
  }
  if (themeSwitchRaf2 !== null) {
    window.cancelAnimationFrame(themeSwitchRaf2);
    themeSwitchRaf2 = null;
  }
  root.setAttribute("data-theme-switching", "1");
  apply();
  // Force synchronous style flush so all elements commit the new palette in one frame.
  void window.getComputedStyle(root).color;
  themeSwitchRaf1 = window.requestAnimationFrame(() => {
    themeSwitchRaf1 = null;
    themeSwitchRaf2 = window.requestAnimationFrame(() => {
      themeSwitchRaf2 = null;
      root.removeAttribute("data-theme-switching");
    });
  });
}

export const DEFAULT_THEME_WALLPAPER: ThemeWallpaperConfig = {
  image_url: "",
  opacity: 0.24,
  blur_px: 0,
  fit: "cover",
  scope: "all",
  scrim: 0.35,
};

const appliedCustomTokenKeys = new Set<string>();
let lastCustomTokens: Record<string, string> = {};
let lastAppliedWallpaper: ThemeWallpaperConfig = { ...DEFAULT_THEME_WALLPAPER };

export function getActiveCustomTokens(): Record<string, string> {
  return { ...lastCustomTokens };
}

export function getActiveThemeWallpaper(): ThemeWallpaperConfig {
  return { ...lastAppliedWallpaper };
}

export function applyThemeWallpaperToDom(wallpaper?: ThemeWallpaperConfig | null): void {
  const wp: ThemeWallpaperConfig = {
    ...DEFAULT_THEME_WALLPAPER,
    ...(wallpaper || {}),
  };
  lastAppliedWallpaper = wp;
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const cleanUrl = (wp.image_url || "").trim();
  if (!cleanUrl) {
    root.removeAttribute("data-has-wallpaper");
    root.style.removeProperty("--wf-wallpaper-url");
    root.style.removeProperty("--wf-wallpaper-opacity");
    root.style.removeProperty("--wf-wallpaper-blur");
    root.style.removeProperty("--wf-wallpaper-size");
    root.style.removeProperty("--wf-wallpaper-repeat");
    root.style.removeProperty("--wf-wallpaper-scrim-pct");
    root.style.removeProperty("--wf-wallpaper-shell-pct");
    return;
  }
  const authed = appendAuthToken(cleanUrl);
  const scope = wp.scope === "chat" ? "chat" : "all";
  const opacity = Math.max(0.05, Math.min(1, Number(wp.opacity) || 0.24));
  const blurPx = Math.max(0, Math.min(32, Number(wp.blur_px) || 0));
  const scrim = Math.max(0, Math.min(0.85, Number(wp.scrim ?? 0.35)));
  const size = wp.fit === "tile" ? "auto" : wp.fit === "contain" ? "contain" : "cover";
  const repeat = wp.fit === "tile" ? "repeat" : "no-repeat";
  // Convert scrim (0..0.85) to surface mix percentages so wallpaper visibly shines through
  const shellMixPct = Math.round(52 + scrim * 44);
  const chatScrimPct = Math.round(scrim * 100);

  root.setAttribute("data-has-wallpaper", scope);
  root.style.setProperty("--wf-wallpaper-url", `url("${authed.replace(/"/g, "")}")`);
  root.style.setProperty("--wf-wallpaper-opacity", String(opacity));
  root.style.setProperty("--wf-wallpaper-blur", `${blurPx}px`);
  root.style.setProperty("--wf-wallpaper-size", size);
  root.style.setProperty("--wf-wallpaper-repeat", repeat);
  root.style.setProperty("--wf-wallpaper-scrim-pct", `${chatScrimPct}%`);
  root.style.setProperty("--wf-wallpaper-shell-pct", `${shellMixPct}%`);
}

export function clearCustomThemeTokens(): void {
  lastCustomTokens = {};
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  for (const k of appliedCustomTokenKeys) {
    root.style.removeProperty(k);
  }
  appliedCustomTokenKeys.clear();
}

export function applyCustomThemeTokens(tokens: Record<string, string> | undefined | null): void {
  lastCustomTokens = tokens && typeof tokens === "object" ? { ...tokens } : {};
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  // Remove previously applied custom theme tokens so reset/switch leaves zero stale variables
  for (const prev of appliedCustomTokenKeys) {
    root.style.removeProperty(prev);
  }
  appliedCustomTokenKeys.clear();
  for (const [k, v] of Object.entries(lastCustomTokens)) {
    if (!k.startsWith("--") || typeof v !== "string" || !v.trim()) continue;
    root.style.setProperty(k, v.trim());
    appliedCustomTokenKeys.add(k);
    // Bridge short token aliases to ADE surface variables so custom themes visually paint full chrome
    if (k === "--bg") {
      root.style.setProperty("--bg-canvas", v.trim());
      root.style.setProperty("--surface-canvas", v.trim());
      appliedCustomTokenKeys.add("--bg-canvas");
      appliedCustomTokenKeys.add("--surface-canvas");
    } else if (k === "--panel") {
      root.style.setProperty("--bg-panel", v.trim());
      root.style.setProperty("--shell-card-bg", v.trim());
      appliedCustomTokenKeys.add("--bg-panel");
      appliedCustomTokenKeys.add("--shell-card-bg");
    } else if (k === "--bg-elev") {
      root.style.setProperty("--bg-elevated", v.trim());
      root.style.setProperty("--surface-elevated", v.trim());
      appliedCustomTokenKeys.add("--bg-elevated");
      appliedCustomTokenKeys.add("--surface-elevated");
    }
  }
}

export function applyActiveThemeFromBackend(
  active: import("../types").ActiveThemeConfig,
  onModeChange?: (mode: "dark" | "light") => void
): void {
  if (!active || typeof document === "undefined") return;
  const nextMode: "dark" | "light" = active.mode === "light" ? "light" : "dark";
  const nextStyle: UiStylePreset =
    active.style === "google" || active.style === "soft" || active.style === "graphite"
      ? active.style
      : "apple";

  withInstantThemeSwitch(() => {
    document.documentElement.setAttribute("data-theme", nextMode);
    if (typeof window !== "undefined") {
      window.localStorage.setItem("wf_studio_theme", nextMode);
    }
    // Clear previous custom tokens BEFORE saveUiPrefs so customColors for `nextMode` aren't wiped out
    clearCustomThemeTokens();
    const nextColors: CustomThemeColors = {
      light: {
        background: active.custom_colors?.light?.background || "",
        foreground: active.custom_colors?.light?.foreground || "",
        accent: active.custom_colors?.light?.accent || "",
      },
      dark: {
        background: active.custom_colors?.dark?.background || "",
        foreground: active.custom_colors?.dark?.foreground || "",
        accent: active.custom_colors?.dark?.accent || "",
      },
    };
    saveUiPrefs({ uiStyle: nextStyle, customColors: nextColors });
    if (active.tokens && Object.keys(active.tokens).length > 0) {
      applyCustomThemeTokens(active.tokens);
    }
    applyThemeWallpaperToDom(active.wallpaper || null);
  });
  if (onModeChange) {
    onModeChange(nextMode);
  }
}

export function applyUiPrefsToDom(prefs: UiPrefs): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.setAttribute("lang", resolveLocale(prefs.locale));
  root.setAttribute("data-style", prefs.uiStyle || "apple");
  root.setAttribute("data-density", prefs.uiDensity || "default");
  root.setAttribute("data-chat-width", prefs.chatWidth || "standard");
  root.setAttribute("data-home-layout", prefs.homeLayout || "classic");
  root.setAttribute("data-trace-mode", prefs.traceDisplayMode || "segmented");
  root.setAttribute("data-sidebar-mode", prefs.sidebarMode || "focus");
  if (prefs.reduceMotion) {
    root.setAttribute("data-perf-mode", "lite");
  } else {
    root.removeAttribute("data-perf-mode");
  }
  root.setAttribute("data-chat-effects", prefs.chatEffects && !prefs.reduceMotion ? "on" : "off");
  const customFontClean = (prefs.customFont || "").trim().replace(/[";]/g, "");
  if (customFontClean) {
    const fallback =
      prefs.uiFont && prefs.uiFont !== "theme" && UI_FONT_STACKS[prefs.uiFont]
        ? UI_FONT_STACKS[prefs.uiFont]
        : '"PingFang SC", "Microsoft YaHei", system-ui, sans-serif';
    const stack = `"${customFontClean}", ${fallback}`;
    root.style.setProperty("--font-sans", stack);
    root.style.setProperty("--font-heading", stack);
  } else if (prefs.uiFont && prefs.uiFont !== "theme" && UI_FONT_STACKS[prefs.uiFont]) {
    root.style.setProperty("--font-sans", UI_FONT_STACKS[prefs.uiFont]);
    root.style.setProperty("--font-heading", UI_FONT_STACKS[prefs.uiFont]);
  } else {
    root.style.removeProperty("--font-sans");
    root.style.removeProperty("--font-heading");
  }
  applyCustomThemeColors(prefs);
  if (Object.keys(lastCustomTokens).length > 0) {
    applyCustomThemeTokens(lastCustomTokens);
  }

  const rawScale = typeof prefs.uiScale === "number" && prefs.uiScale > 0 ? prefs.uiScale : resolveAutoUiScale();
  const clamped = Math.max(0.85, Math.min(1.4, Number(rawScale.toFixed(2))));

  if (lastAppliedZoom === clamped) return;
  lastAppliedZoom = clamped;

  const tauriWebview = (window as any)?.__TAURI__?.webview?.getCurrentWebview?.();
  if (tauriWebview && typeof tauriWebview.setZoom === "function") {
    root.style.zoom = "";
    void Promise.resolve(tauriWebview.setZoom(clamped)).catch(() => {
      root.style.zoom = clamped === 1 ? "" : String(clamped);
    });
    return;
  }
  root.style.zoom = clamped === 1 ? "" : String(clamped);
}

export function saveUiPrefs(patch: Partial<UiPrefs>): UiPrefs {
  const cur = loadUiPrefs();
  const next: UiPrefs = {
    ...cur,
    ...patch,
    notifyEvents: {
      ...cur.notifyEvents,
      ...(patch.notifyEvents || {}),
    },
    customColors: {
      light: {
        ...cur.customColors.light,
        ...(patch.customColors?.light || {}),
      },
      dark: {
        ...cur.customColors.dark,
        ...(patch.customColors?.dark || {}),
      },
    },
  };
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore quota error
    }
  }
  if (
    patch.uiStyle !== undefined ||
    patch.customColors !== undefined ||
    patch.uiDensity !== undefined ||
    patch.homeLayout !== undefined
  ) {
    withInstantThemeSwitch(() => applyUiPrefsToDom(next));
  } else {
    applyUiPrefsToDom(next);
  }
  listeners.forEach((fn) => fn(next));
  return next;
}

export function subscribeUiPrefs(fn: (prefs: UiPrefs) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
