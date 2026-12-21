export type DefaultLandingTab = "daily" | "inbox" | "studio" | "bots";
export type UiDensity = "compact" | "default" | "comfortable";
export type UiStylePreset = "apple" | "google" | "soft" | "graphite";
export type UiFontPreset = "theme" | "inter" | "noto" | "harmony" | "serif" | "mono";
export type SendShortcutMode = "enter" | "ctrl_enter";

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

export interface UiPrefs {
  defaultTab: DefaultLandingTab;
  uiStyle: UiStylePreset;
  uiFont: UiFontPreset;
  customFont: string;
  uiDensity: UiDensity;
  uiScale: number;
  reduceMotion: boolean;
  chatEffects: boolean;
  sendShortcut: SendShortcutMode;
  slowApiThresholdMs: number;
  notifyOnlyWhenHidden: boolean;
  notifyEvents: NotifyEventPrefs;
  customColors: CustomThemeColors;
}

const STORAGE_KEY = "wf_ui_prefs_v1";

export const DEFAULT_CUSTOM_COLORS: CustomThemeColors = {
  light: { background: "", foreground: "", accent: "" },
  dark: { background: "", foreground: "", accent: "" },
};

export const DEFAULT_UI_PREFS: UiPrefs = {
  defaultTab: "daily",
  uiStyle: "apple",
  uiFont: "theme",
  customFont: "",
  uiDensity: "default",
  uiScale: 0,
  reduceMotion: false,
  chatEffects: true,
  sendShortcut: "enter",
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
};

const listeners = new Set<(prefs: UiPrefs) => void>();

export function loadUiPrefs(): UiPrefs {
  if (typeof window === "undefined") return { ...DEFAULT_UI_PREFS };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_UI_PREFS };
    const parsed = JSON.parse(raw);
    return {
      ...DEFAULT_UI_PREFS,
      ...parsed,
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
    };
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
  } else {
    setOrClear("--bg-panel", null);
    setOrClear("--shell-card-bg", null);
    setOrClear("--bg-canvas", null);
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

export function applyUiPrefsToDom(prefs: UiPrefs): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.setAttribute("data-style", prefs.uiStyle || "apple");
  root.setAttribute("data-density", prefs.uiDensity || "default");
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
  if (patch.uiStyle !== undefined || patch.customColors !== undefined || patch.uiDensity !== undefined) {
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
