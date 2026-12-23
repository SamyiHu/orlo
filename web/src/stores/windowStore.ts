import { create } from "zustand";

import type { ArtifactPayload } from "../components/ArtifactPreviewPane";
import { usePluginUiStore } from "./pluginUiStore";

export type FloatingWindowKind = "acp" | "gate" | "run_logs" | "plugin_console" | "artifact_preview" | "perf";

export interface LightboxImageItem {
  id?: string;
  src: string;
  title?: string;
  externalUrl?: string;
  filePath?: string;
  mimeType?: string;
}

export interface ImageLightboxState {
  items: LightboxImageItem[];
  index: number;
}

export interface FloatingWindowItem {
  id: string;
  kind: FloatingWindowKind;
  title: string;
  runId: string;
  stepId?: string;
  sessionId?: string;
  providerId?: string;
  url?: string;
  pluginId?: string;
  artifact?: ArtifactPayload;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
  minimized: boolean;
  maximized?: boolean;
}

interface WindowState {
  windows: FloatingWindowItem[];
  topZ: number;
  lightbox: ImageLightboxState | null;
  openImageLightbox: (items: LightboxImageItem[], index?: number) => void;
  closeImageLightbox: () => void;
  setLightboxIndex: (index: number) => void;
  openWindow: (spec: {
    id: string;
    kind: FloatingWindowKind;
    title: string;
    runId: string;
    stepId?: string;
    sessionId?: string;
    providerId?: string;
    url?: string;
    pluginId?: string;
    artifact?: ArtifactPayload;
    w?: number;
    h?: number;
  }) => void;
  closeWindow: (id: string) => void;
  focusWindow: (id: string) => void;
  toggleMinimize: (id: string) => void;
  toggleMaximize: (id: string) => void;
  moveWindow: (id: string, x: number, y: number) => void;
  resizeWindow: (id: string, w: number, h: number) => void;
  patchWindow: (id: string, patch: Partial<FloatingWindowItem>) => void;
}

export const useWindowStore = create<WindowState>((set, get) => ({
  windows: [],
  topZ: 10,
  lightbox: null,

  openImageLightbox: (items, index = 0) => {
    const valid = items.filter((it) => Boolean(it?.src));
    if (valid.length === 0) return;
    const clamped = Math.min(Math.max(index, 0), valid.length - 1);
    set({ lightbox: { items: valid, index: clamped } });
  },

  closeImageLightbox: () => set({ lightbox: null }),

  setLightboxIndex: (index) =>
    set((s) => {
      if (!s.lightbox || s.lightbox.items.length === 0) return s;
      const clamped = Math.min(Math.max(index, 0), s.lightbox.items.length - 1);
      return { lightbox: { ...s.lightbox, index: clamped } };
    }),

  openWindow: (spec) => {
    const existing = get().windows.find((w) => w.id === spec.id);
    const nextZ = get().topZ + 1;
    if (existing) {
      set({
        topZ: nextZ,
        windows: get().windows.map((w) =>
          w.id === spec.id
            ? {
                ...w,
                title: spec.title,
                sessionId: spec.sessionId ?? w.sessionId,
                providerId: spec.providerId ?? w.providerId,
                url: spec.url ?? w.url,
                pluginId: spec.pluginId ?? w.pluginId,
                artifact: spec.artifact ?? w.artifact,
                minimized: false,
                z: nextZ,
              }
            : w
        ),
      });
      return;
    }

    const activeCount = get().windows.filter((w) => !w.minimized).length;
    const isRich = spec.kind === "plugin_console" || spec.kind === "artifact_preview";
    const isGate = spec.kind === "gate";
    const savedPluginRect =
      spec.kind === "plugin_console" && spec.pluginId
        ? usePluginUiStore.getState().windowRects[spec.pluginId]
        : undefined;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1440;
    const vh = typeof window !== "undefined" ? window.innerHeight : 900;
    const rawW = savedPluginRect?.w ?? spec.w ?? (isRich ? 860 : isGate ? 760 : spec.kind === "perf" ? 620 : 440);
    const rawH = savedPluginRect?.h ?? spec.h ?? (isRich ? 580 : isGate ? 640 : spec.kind === "perf" ? 470 : 390);
    const defaultW = Math.min(Math.max(400, rawW), Math.max(400, vw - 24));
    const defaultH = Math.min(Math.max(300, rawH), Math.max(300, vh - 40));

    let x: number;
    let y: number;
    if (savedPluginRect && Number.isFinite(savedPluginRect.x) && Number.isFinite(savedPluginRect.y)) {
      x = Math.min(Math.max(8, savedPluginRect.x), Math.max(8, vw - defaultW - 8));
      y = Math.min(Math.max(44, savedPluginRect.y), Math.max(44, vh - 96));
    } else {
      const yBase = isRich || isGate ? Math.max(24, Math.floor((vh - defaultH) / 2)) : Math.max(16, vh - defaultH - 60);
      if (isRich || isGate) {
        x = Math.max(24, Math.floor((vw - defaultW) / 2) + (activeCount % 3) * 18);
      } else if (activeCount === 0) {
        x = 266;
      } else {
        x = Math.min(vw - defaultW - 24, 266 + activeCount * (defaultW + 14));
        if (x + defaultW > vw - 24) {
          x = Math.max(24, vw - defaultW - 380 - (activeCount % 3) * 24);
        }
      }
      y = Math.max(16, yBase - (activeCount % 3) * 20);
    }

    set({
      topZ: nextZ,
      windows: [
        ...get().windows,
        {
          id: spec.id,
          kind: spec.kind,
          title: spec.title,
          runId: spec.runId,
          stepId: spec.stepId,
          sessionId: spec.sessionId,
          providerId: spec.providerId,
          url: spec.url,
          pluginId: spec.pluginId,
          artifact: spec.artifact,
          x,
          y,
          w: defaultW,
          h: defaultH,
          z: nextZ,
          minimized: false,
          maximized: false,
        },
      ],
    });
  },

  closeWindow: (id) =>
    set((s) => ({ windows: s.windows.filter((w) => w.id !== id) })),

  focusWindow: (id) => {
    const nextZ = get().topZ + 1;
    set((s) => ({
      topZ: nextZ,
      windows: s.windows.map((w) => (w.id === id ? { ...w, z: nextZ, minimized: false } : w)),
    }));
  },

  toggleMinimize: (id) =>
    set((s) => ({
      windows: s.windows.map((w) => (w.id === id ? { ...w, minimized: !w.minimized } : w)),
    })),

  toggleMaximize: (id) =>
    set((s) => ({
      windows: s.windows.map((w) => (w.id === id ? { ...w, maximized: !w.maximized } : w)),
    })),

  moveWindow: (id, x, y) =>
    set((s) => ({
      windows: s.windows.map((w) => (w.id === id ? { ...w, x: Math.max(0, x), y: Math.max(0, y) } : w)),
    })),

  resizeWindow: (id, w, h) =>
    set((s) => ({
      windows: s.windows.map((win) =>
        win.id === id ? { ...win, w: Math.max(400, w), h: Math.max(300, h) } : win
      ),
    })),

  patchWindow: (id, patch) =>
    set((s) => ({
      windows: s.windows.map((w) => (w.id === id ? { ...w, ...patch } : w)),
    })),
}));
