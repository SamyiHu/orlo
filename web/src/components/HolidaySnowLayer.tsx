import React, { useEffect, useId, useRef } from "react";
import { getNewYearDisplayYear, type HolidayThemeId } from "../utils/holidayCalendar";

interface Snowflake {
  x: number;
  y: number;
  r: number;
  vy: number;
  vx: number;
  phase: number;
  swayAmp: number;
  swayFreq: number;
  alpha: number;
}

interface NewYearRibbon {
  x: number;
  y: number;
  w: number;
  h: number;
  vy: number;
  vx: number;
  rot: number;
  rotSpeed: number;
  tumble: number;
  tumbleSpeed: number;
  phase: number;
  swayAmp: number;
  colorIdx: number;
  isStar: boolean;
  alpha: number;
}

interface NewYearStarburst {
  x: number;
  y: number;
  radius: number;
  rays: number;
  rot: number;
  life: number;
  maxLife: number;
  colorIdx: number;
}

interface FireworkRocket {
  x: number;
  y: number;
  targetY: number;
  vy: number;
  vx: number;
  colorIdx: number;
  trail: Array<{ x: number; y: number }>;
}

interface FireworkSpark {
  x: number;
  y: number;
  px: number;
  py: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  colorIdx: number;
}

interface RisingEmber {
  x: number;
  y: number;
  r: number;
  vy: number;
  phase: number;
  swayAmp: number;
  alpha: number;
}

interface SpringPetal {
  x: number;
  y: number;
  size: number;
  vy: number;
  vx: number;
  rot: number;
  rotSpeed: number;
  tumble: number;
  tumbleSpeed: number;
  phase: number;
  swayAmp: number;
  kind: "petal" | "foil";
  colorIdx: number;
  alpha: number;
}

interface SkyLantern {
  x: number;
  y: number;
  scale: number;
  vy: number;
  phase: number;
  swayAmp: number;
  swayFreq: number;
  flickerPhase: number;
  alpha: number;
}

export interface HolidaySnowLayerProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
  enabled: boolean;
  theme?: HolidayThemeId;
}

const DRIFT_BINS = 96;
const MAX_DRIFT_HEIGHT = 12.0;

interface ShelfGeom {
  boxLeft: number;
  boxRight: number;
  left: number;
  right: number;
  top: number;
  radiusL: number;
  radiusR: number;
}

function smoothstep(u: number): number {
  const c = Math.max(0, Math.min(1, u));
  return c * c * (3 - 2 * c);
}

function edgeTaperAt(t: number): number {
  return smoothstep(t / 0.14) * smoothstep((1 - t) / 0.14);
}

function rimYAt(shelf: ShelfGeom, x: number): number {
  const base = shelf.top + 0.65;
  if (shelf.radiusL > 1 && x < shelf.boxLeft + shelf.radiusL) {
    const dx = Math.min(shelf.radiusL, Math.max(0, shelf.radiusL - (x - shelf.boxLeft)));
    const arcDrop =
      shelf.radiusL - Math.sqrt(Math.max(0, shelf.radiusL * shelf.radiusL - dx * dx));
    return base + arcDrop;
  }
  if (shelf.radiusR > 1 && x > shelf.boxRight - shelf.radiusR) {
    const dx = Math.min(shelf.radiusR, Math.max(0, shelf.radiusR - (shelf.boxRight - x)));
    const arcDrop =
      shelf.radiusR - Math.sqrt(Math.max(0, shelf.radiusR * shelf.radiusR - dx * dx));
    return base + arcDrop;
  }
  return base;
}

function createFlake(w: number, h: number, randomY: boolean): Snowflake {
  // Power-skewed depth distribution: more delicate tiny background dust, fewer soft foreground bokeh flakes
  const raw = Math.random();
  const depth = raw * raw;
  const isGusty = Math.random() < 0.25;
  return {
    x: Math.random() * Math.max(w, 1),
    y: randomY ? Math.random() * Math.max(h * 0.88, 1) : -6 - Math.random() * 42,
    r: 0.7 + depth * 2.35,
    vy: 12 + depth * 32 + (isGusty ? 6 : 0),
    vx: -6 + Math.random() * 14,
    phase: Math.random() * Math.PI * 2,
    swayAmp: 5 + depth * 15,
    swayFreq: 0.35 + Math.random() * 0.75,
    alpha: 0.18 + depth * 0.62,
  };
}

/**
 * Generates an asymmetric, wind-sculpted maximum drift profile with natural mounds
 * and wind-scoured shallow valleys so accumulating snow never flattens into a uniform plateau.
 */
function buildOrganicDriftCap(cap: Float32Array): void {
  const n = cap.length;
  const m1Center = 0.20 + Math.random() * 0.10;
  const m2Center = 0.62 + Math.random() * 0.14;
  const valleyCenter = 0.43 + (Math.random() - 0.5) * 0.08;
  const m1Height = 5.4 + Math.random() * 2.4;
  const m2Height = 6.2 + Math.random() * 2.6;
  const p1 = Math.random() * Math.PI * 2;
  const p2 = Math.random() * Math.PI * 2;
  const p3 = Math.random() * Math.PI * 2;

  for (let i = 0; i < n; i += 1) {
    const t = i / (n - 1);
    const taper = edgeTaperAt(t);
    const mound1 = Math.exp(-Math.pow((t - m1Center) / 0.115, 2)) * m1Height;
    const mound2 = Math.exp(-Math.pow((t - m2Center) / 0.135, 2)) * m2Height;
    const valleyDip = Math.exp(-Math.pow((t - valleyCenter) / 0.10, 2)) * 2.3;
    const undulation =
      2.2 +
      Math.sin(t * Math.PI * 5.4 + p1) * 1.15 +
      Math.sin(t * Math.PI * 11.2 + p2) * 0.62 +
      Math.cos(t * Math.PI * 18.5 + p3) * 0.30;
    const h = Math.max(0.85, Math.min(MAX_DRIFT_HEIGHT, undulation + mound1 + mound2 - valleyDip));
    cap[i] = h * taper;
  }
  cap[0] = 0;
  cap[n - 1] = 0;
}

function seedInitialDrift(bins: Float32Array, cap: Float32Array): void {
  buildOrganicDriftCap(cap);
  const n = bins.length;
  for (let i = 0; i < n; i += 1) {
    // Seed unevenly at ~34%–52% of the sculpted cap so organic mounds & dips appear right away
    const t = i / (n - 1);
    const localScale = 0.36 + 0.16 * (0.5 + 0.5 * Math.sin(t * Math.PI * 4.5 + 0.8));
    bins[i] = cap[i] * localScale;
  }
}

function depositSnow(bins: Float32Array, cap: Float32Array, frac: number, amount: number): void {
  const n = bins.length;
  const center = Math.round(frac * (n - 1));
  const radius = 3;
  for (let d = -radius; d <= radius; d += 1) {
    const idx = center + d;
    if (idx <= 0 || idx >= n - 1) continue;
    const localCap = cap[idx];
    if (localCap <= 0.05) continue;
    const weight = Math.exp(-(d * d) / 3.8);
    const headroom = Math.max(0, 1 - bins[idx] / localCap);
    bins[idx] = Math.min(
      localCap,
      bins[idx] + amount * weight * (0.18 + 0.82 * headroom)
    );
  }
}

/**
 * Angle-of-repose relaxation: only settles overly steep spikes (> 1.15px/bin)
 * while preserving natural wind-blown mounds and shallow valleys.
 */
function relaxDrift(bins: Float32Array): void {
  const n = bins.length;
  const maxStep = 1.15;
  for (let i = 1; i < n - 1; i += 1) {
    const cur = bins[i];
    const avg = (bins[i - 1] + bins[i + 1]) * 0.5;
    const diff = cur - avg;
    if (Math.abs(diff) > maxStep) {
      bins[i] = cur - diff * 0.25;
    }
  }
  bins[0] = 0;
  bins[n - 1] = 0;
}

function createNewYearRibbon(w: number, h: number, randomY: boolean): NewYearRibbon {
  const depth = Math.random();
  const isStar = Math.random() < 0.24;
  return {
    x: 16 + Math.random() * Math.max(w - 32, 1),
    y: randomY ? Math.random() * Math.max(h * 0.86, 1) : -12 - Math.random() * 36,
    w: isStar ? 2.6 + depth * 2.2 : 5.2 + depth * 4.4,
    h: isStar ? 2.6 + depth * 2.2 : 2.1 + depth * 1.4,
    vy: 14 + depth * 18,
    vx: -4 + Math.random() * 8,
    rot: Math.random() * Math.PI * 2,
    rotSpeed: (Math.random() < 0.5 ? -1 : 1) * (0.7 + Math.random() * 1.3),
    tumble: Math.random() * Math.PI * 2,
    tumbleSpeed: 1.5 + Math.random() * 1.9,
    phase: Math.random() * Math.PI * 2,
    swayAmp: 7 + depth * 11,
    colorIdx: Math.floor(Math.random() * 4),
    isStar,
    alpha: 0.30 + depth * 0.44,
  };
}

function createRisingEmber(w: number, h: number, randomY: boolean): RisingEmber {
  const depth = Math.random();
  return {
    x: Math.random() * Math.max(w, 1),
    y: randomY ? Math.random() * Math.max(h, 1) : h + 6 + Math.random() * 24,
    r: 0.85 + depth * 1.25,
    vy: -(10 + depth * 16),
    phase: Math.random() * Math.PI * 2,
    swayAmp: 5 + depth * 9,
    alpha: 0.18 + depth * 0.36,
  };
}

function createSpringPetal(w: number, h: number, randomY: boolean): SpringPetal {
  const isFoil = Math.random() < 0.28;
  const depth = Math.random();
  return {
    x: Math.random() * Math.max(w, 1),
    y: randomY ? Math.random() * Math.max(h * 0.85, 1) : -10 - Math.random() * 28,
    size: isFoil ? 1.8 + depth * 1.5 : 3.0 + depth * 2.1,
    vy: isFoil ? 11 + depth * 14 : 13 + depth * 17,
    vx: 6 + Math.random() * 9,
    rot: Math.random() * Math.PI * 2,
    rotSpeed: (Math.random() < 0.5 ? -1 : 1) * (0.5 + Math.random() * 1.1),
    tumble: Math.random() * Math.PI * 2,
    tumbleSpeed: 1.2 + Math.random() * 1.5,
    phase: Math.random() * Math.PI * 2,
    swayAmp: 8 + depth * 11,
    kind: isFoil ? "foil" : "petal",
    colorIdx: Math.floor(Math.random() * 3),
    alpha: 0.24 + depth * 0.44,
  };
}

function createSkyLantern(w: number, h: number, randomY: boolean): SkyLantern {
  const depth = Math.random();
  return {
    x: Math.max(24, Math.random() * Math.max(w - 48, 40)),
    y: randomY ? Math.random() * Math.max(h * 0.88, 1) : h + 18 + Math.random() * 44,
    scale: 0.56 + depth * 0.52,
    vy: -(9 + depth * 12),
    phase: Math.random() * Math.PI * 2,
    swayAmp: 6 + depth * 10,
    swayFreq: 0.32 + Math.random() * 0.32,
    flickerPhase: Math.random() * Math.PI * 2,
    alpha: 0.26 + depth * 0.48,
  };
}

function createBokehSprite(rgb: string): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const size = 32;
  const off = document.createElement("canvas");
  off.width = size;
  off.height = size;
  const octx = off.getContext("2d");
  if (!octx) return null;
  const half = size * 0.5;
  const g = octx.createRadialGradient(half, half, 0, half, half, half);
  g.addColorStop(0, `rgba(${rgb}, 1)`);
  g.addColorStop(0.55, `rgba(${rgb}, 0.52)`);
  g.addColorStop(1, `rgba(${rgb}, 0)`);
  octx.fillStyle = g;
  octx.fillRect(0, 0, size, size);
  return off;
}

const STRIP_OVERHANG_X = 14;
const STRIP_RIM_OVERLAP_Y = 14;

/**
 * HolidayComposerStripCanvas:
 * Ultra-lightweight, uncapped full-refresh-rate (144Hz / 120Hz / 60Hz) festival canvas
 * scoped ONLY to the ~116px atmospheric canopy directly above `.ade-home-console`.
 *
 * Performance invariants:
 * - Zero `getBoundingClientRect()` / `querySelector()` calls in `requestAnimationFrame`
 * - Pre-rendered offscreen bokeh/glow sprites (`drawImage`) — zero per-frame radial gradients
 * - Cached snowdrift linear gradients — rebuilt only on resize or light/dark switch
 * - ~90% smaller pixel footprint vs full-viewport canvas, `contain: strict`, capped DPR <= 1.5
 */
const HolidayComposerStripCanvas: React.FC<{ theme: HolidayThemeId }> = ({ theme }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const host = canvas?.parentElement;
    if (!canvas || !host || typeof window === "undefined") return;

    const mediaReduce = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (mediaReduce?.matches) return;

    const ctx = canvas.getContext("2d", { alpha: true });
    if (!ctx) return;

    let rafId = 0;
    let width = 0;
    let height = 0;
    let dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    let isDark = document.documentElement.getAttribute("data-theme") !== "light";
    let perfLite =
      document.documentElement.getAttribute("data-perf-mode") === "lite" ||
      document.documentElement.getAttribute("data-reduce-motion") === "1";

    let flakes: Snowflake[] = [];
    const drift = new Float32Array(DRIFT_BINS);
    const driftCap = new Float32Array(DRIFT_BINS);
    let ribbons: NewYearRibbon[] = [];
    let starburst: NewYearStarburst | null = null;
    let nextStarburstIn = 2.0;
    let rockets: FireworkRocket[] = [];
    let sparks: FireworkSpark[] = [];
    let embers: RisingEmber[] = [];
    let nextFireworkIn = 0.9;
    let petals: SpringPetal[] = [];
    let lanterns: SkyLantern[] = [];

    let shelfRect: ShelfGeom | null = null;
    let flakeSprite: HTMLCanvasElement | null = null;
    let emberSprite: HTMLCanvasElement | null = null;
    let cachedDriftFill: CanvasGradient | null = null;
    let cachedDriftStroke: CanvasGradient | null = null;

    if (theme === "christmas") {
      seedInitialDrift(drift, driftCap);
    }

    let cachedRadiusL = 18;
    let cachedRadiusR = 18;
    let radiusMeasured = false;
    let geometryDirty = false;

    const rebuildSprites = () => {
      flakeSprite = createBokehSprite(isDark ? "226, 239, 255" : "126, 178, 246");
      emberSprite = createBokehSprite(isDark ? "253, 212, 138" : "234, 138, 44");
    };

    const rebuildGradients = () => {
      if (shelfRect && shelfRect.right > shelfRect.left + 40) {
        const fillGrad = ctx.createLinearGradient(shelfRect.left, 0, shelfRect.right, 0);
        if (isDark) {
          fillGrad.addColorStop(0, "rgba(226, 239, 255, 0)");
          fillGrad.addColorStop(0.11, "rgba(226, 239, 255, 0.34)");
          fillGrad.addColorStop(0.5, "rgba(232, 242, 255, 0.38)");
          fillGrad.addColorStop(0.88, "rgba(226, 239, 255, 0.32)");
          fillGrad.addColorStop(1, "rgba(226, 239, 255, 0)");
        } else {
          fillGrad.addColorStop(0, "rgba(191, 219, 254, 0)");
          fillGrad.addColorStop(0.11, "rgba(191, 219, 254, 0.68)");
          fillGrad.addColorStop(0.5, "rgba(205, 227, 254, 0.74)");
          fillGrad.addColorStop(0.88, "rgba(191, 219, 254, 0.64)");
          fillGrad.addColorStop(1, "rgba(191, 219, 254, 0)");
        }
        cachedDriftFill = fillGrad;

        const strokeGrad = ctx.createLinearGradient(shelfRect.left, 0, shelfRect.right, 0);
        if (isDark) {
          strokeGrad.addColorStop(0, "rgba(232, 243, 255, 0)");
          strokeGrad.addColorStop(0.12, "rgba(232, 243, 255, 0.52)");
          strokeGrad.addColorStop(0.88, "rgba(232, 243, 255, 0.50)");
          strokeGrad.addColorStop(1, "rgba(232, 243, 255, 0)");
        } else {
          strokeGrad.addColorStop(0, "rgba(122, 174, 246, 0)");
          strokeGrad.addColorStop(0.12, "rgba(122, 174, 246, 0.64)");
          strokeGrad.addColorStop(0.88, "rgba(122, 174, 246, 0.60)");
          strokeGrad.addColorStop(1, "rgba(122, 174, 246, 0)");
        }
        cachedDriftStroke = strokeGrad;
      } else {
        cachedDriftFill = null;
        cachedDriftStroke = null;
      }
    };

    const rescaleXY = (arr: Array<{ x: number; y: number }>, sx: number, sy: number) => {
      for (let i = 0; i < arr.length; i += 1) {
        arr[i].x = Math.max(0, Math.min(width, arr[i].x * sx));
        if (Math.abs(sy - 1) > 0.02) {
          arr[i].y = Math.max(-16, Math.min(height + 16, arr[i].y * sy));
        }
      }
    };

    const syncGeometry = () => {
      const hostW = host.clientWidth;
      const nextW = Math.max(0, Math.round(hostW + STRIP_OVERHANG_X * 2));
      const nextH = Math.max(0, Math.round(canvas.clientHeight || 116));
      const nextDpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const pixelW = Math.max(1, Math.round(nextW * nextDpr));
      const pixelH = Math.max(1, Math.round(nextH * nextDpr));

      if (!radiusMeasured) {
        const cs = window.getComputedStyle(host);
        cachedRadiusL = Math.max(0, Math.min(32, parseFloat(cs.borderTopLeftRadius) || 18));
        cachedRadiusR = Math.max(0, Math.min(32, parseFloat(cs.borderTopRightRadius) || 18));
        radiusMeasured = true;
      }
      const radiusL = Math.min(cachedRadiusL, hostW * 0.25);
      const radiusR = Math.min(cachedRadiusR, hostW * 0.25);
      const boxLeft = STRIP_OVERHANG_X;
      const boxRight = boxLeft + hostW;
      const insetL = Math.max(8, Math.round(radiusL * 0.45));
      const insetR = Math.max(26, Math.round(radiusR * 1.2));
      const left = boxLeft + insetL;
      const right = boxRight - insetR;
      const top = Math.max(24, nextH - STRIP_RIM_OVERLAP_Y);
      const prevShelf = shelfRect;
      shelfRect = right > left + 40 ? { boxLeft, boxRight, left, right, top, radiusL, radiusR } : null;
      const shelfChanged =
        (prevShelf?.left ?? -1) !== (shelfRect?.left ?? -1) ||
        (prevShelf?.right ?? -1) !== (shelfRect?.right ?? -1) ||
        (prevShelf?.top ?? -1) !== (shelfRect?.top ?? -1);
      const dimsChanged = nextW !== width || nextH !== height || nextDpr !== dpr;

      if (dimsChanged) {
        const prevW = width;
        const prevH = height;
        width = nextW;
        height = nextH;
        dpr = nextDpr;

        if (canvas.width !== pixelW || canvas.height !== pixelH) {
          canvas.width = pixelW;
          canvas.height = pixelH;
        }

        const sx = prevW > 0 && width > 0 ? width / prevW : 1;
        const sy = prevH > 0 && height > 0 ? height / prevH : 1;

        if (theme === "christmas") {
          if (prevW > 0 && flakes.length > 0) rescaleXY(flakes, sx, sy);
          const count = Math.max(16, Math.min(34, Math.round(width / 24)));
          if (width > 0 && height > 0) {
            while (flakes.length < count) flakes.push(createFlake(width, height, true));
            if (flakes.length > count) flakes.length = count;
          }
        } else if (theme === "new_year") {
          if (prevW > 0 && ribbons.length > 0) rescaleXY(ribbons, sx, sy);
          const count = Math.max(8, Math.min(16, Math.round(width / 52)));
          if (width > 0 && height > 0) {
            while (ribbons.length < count) ribbons.push(createNewYearRibbon(width, height, true));
            if (ribbons.length > count) ribbons.length = count;
          }
        } else if (theme === "lunar_eve") {
          if (prevW > 0 && embers.length > 0) rescaleXY(embers, sx, sy);
          if (prevW > 0 && rockets.length > 0) rescaleXY(rockets, sx, sy);
          if (prevW > 0 && sparks.length > 0) rescaleXY(sparks, sx, sy);
          const count = Math.max(6, Math.min(12, Math.round(width / 68)));
          if (width > 0 && height > 0) {
            while (embers.length < count) embers.push(createRisingEmber(width, height, true));
            if (embers.length > count) embers.length = count;
          }
        } else if (theme === "spring_festival") {
          if (prevW > 0 && petals.length > 0) rescaleXY(petals, sx, sy);
          const count = Math.max(7, Math.min(14, Math.round(width / 58)));
          if (width > 0 && height > 0) {
            while (petals.length < count) petals.push(createSpringPetal(width, height, true));
            if (petals.length > count) petals.length = count;
          }
        } else if (theme === "lantern_festival") {
          if (prevW > 0 && lanterns.length > 0) rescaleXY(lanterns, sx, sy);
          if (prevW > 0 && embers.length > 0) rescaleXY(embers, sx, sy);
          const lCount = Math.max(3, Math.min(6, Math.round(width / 145)));
          const eCount = Math.max(6, Math.min(11, Math.round(width / 74)));
          if (width > 0 && height > 0) {
            while (lanterns.length < lCount) lanterns.push(createSkyLantern(width, height, true));
            if (lanterns.length > lCount) lanterns.length = lCount;
            while (embers.length < eCount) embers.push(createRisingEmber(width, height, true));
            if (embers.length > eCount) embers.length = eCount;
          }
        }
      }
      if (shelfChanged || dimsChanged || !cachedDriftFill) {
        rebuildGradients();
      }
    };

    const spawnFireworkBurst = (x: number, y: number, colorIdx: number) => {
      const count = 14 + Math.floor(Math.random() * 6);
      for (let i = 0; i < count; i += 1) {
        const angle = (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.22;
        const speed = 22 + Math.random() * 34;
        const maxLife = 0.95 + Math.random() * 0.55;
        sparks.push({
          x,
          y,
          px: x,
          py: y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - 6,
          life: 0,
          maxLife,
          size: 1.0 + Math.random() * 0.95,
          colorIdx: Math.random() < 0.25 ? (colorIdx + 1) % 3 : colorIdx,
        });
      }
    };

    let lastTime = performance.now();
    let elapsedTotal = 0;
    let frameCount = 0;

    const paintChristmas = (dt: number, advancePhysics: boolean, shelf: ShelfGeom | null) => {
      const flakeColorBase = isDark ? "226, 239, 255" : "126, 178, 246";
      const shelfSpan = shelf ? shelf.right - shelf.left : 0;
      const windGust = Math.sin(elapsedTotal * 0.27) * 9 + Math.sin(elapsedTotal * 0.71) * 4;

      if (advancePhysics && frameCount % 32 === 0) {
        relaxDrift(drift);
      }

      for (let i = 0; i < flakes.length; i += 1) {
        const f = flakes[i];
        if (advancePhysics && dt > 0) {
          f.phase += f.swayFreq * dt;
          f.y += f.vy * dt;
          const windScale = 0.35 + (f.r / 3.1) * 0.85;
          f.x += (f.vx + windGust * windScale + Math.sin(f.phase) * f.swayAmp) * dt;

          if (f.x < -8) f.x = width + 6;
          else if (f.x > width + 8) f.x = -6;

          if (shelf && f.x >= shelf.left && f.x <= shelf.right) {
            const frac = (f.x - shelf.left) / shelfSpan;
            const binIdx = Math.max(0, Math.min(DRIFT_BINS - 1, Math.round(frac * (DRIFT_BINS - 1))));
            const localTop = rimYAt(shelf, f.x) - drift[binIdx];
            if (f.y + f.r >= localTop && f.y <= shelf.top + 14) {
              depositSnow(drift, driftCap, frac, 0.36 + f.r * 0.18);
              flakes[i] = createFlake(width, height, false);
              continue;
            }
          }

          if (f.y > height + 6) {
            flakes[i] = createFlake(width, height, false);
            continue;
          }
        }

        let fade = 1;
        if (shelf && f.y > shelf.top) {
          fade = Math.max(0.15, 1 - (f.y - shelf.top) / 14);
        }

        const effectiveAlpha = f.alpha * fade;
        if (f.r >= 2.1 && flakeSprite) {
          const rad = f.r * 1.48;
          ctx.globalAlpha = effectiveAlpha;
          ctx.drawImage(flakeSprite, f.x - rad, f.y - rad, rad * 2, rad * 2);
        } else {
          ctx.globalAlpha = effectiveAlpha;
          ctx.fillStyle = `rgb(${flakeColorBase})`;
          ctx.beginPath();
          ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;

      if (shelf && shelfSpan > 40 && cachedDriftFill && cachedDriftStroke) {
        const step = shelfSpan / (DRIFT_BINS - 1);
        ctx.beginPath();
        const x0 = shelf.left;
        const y0Base = rimYAt(shelf, x0);
        ctx.moveTo(x0, y0Base);

        let prevX = x0;
        let prevY = y0Base - drift[0];
        for (let i = 1; i < DRIFT_BINS; i += 1) {
          const x = shelf.left + i * step;
          const y = rimYAt(shelf, x) - drift[i];
          const midX = (prevX + x) * 0.5;
          const midY = (prevY + y) * 0.5;
          ctx.quadraticCurveTo(prevX, prevY, midX, midY);
          prevX = x;
          prevY = y;
        }
        const xLast = shelf.right;
        const yLastBase = rimYAt(shelf, xLast);
        ctx.lineTo(xLast, yLastBase);

        for (let i = DRIFT_BINS - 2; i >= 0; i -= 1) {
          const x = shelf.left + i * step;
          ctx.lineTo(x, rimYAt(shelf, x));
        }
        ctx.closePath();

        ctx.fillStyle = cachedDriftFill;
        ctx.fill();

        ctx.beginPath();
        prevX = x0;
        prevY = y0Base - drift[0];
        ctx.moveTo(prevX, prevY);
        for (let i = 1; i < DRIFT_BINS; i += 1) {
          const x = shelf.left + i * step;
          const y = rimYAt(shelf, x) - drift[i];
          const midX = (prevX + x) * 0.5;
          const midY = (prevY + y) * 0.5;
          ctx.quadraticCurveTo(prevX, prevY, midX, midY);
          prevX = x;
          prevY = y;
        }
        ctx.lineTo(xLast, yLastBase);

        ctx.strokeStyle = cachedDriftStroke;
        ctx.lineWidth = 1.15;
        ctx.lineCap = "round";
        ctx.stroke();
      }
    };

    const paintNewYear = (dt: number, advancePhysics: boolean) => {
      // Modern First-Dawn celebratory palette (vibrant yet refined in both Light & Dark)
      const palette = isDark
        ? ["253, 224, 138", "251, 140, 124", "249, 168, 212", "147, 197, 253"]
        : ["232, 92, 74", "232, 160, 44", "228, 114, 148", "78, 138, 232"];

      // 1. Slow-motion 3D-tumbling celebration ribbons & 4-point starlight glints
      for (let i = 0; i < ribbons.length; i += 1) {
        const r = ribbons[i];
        if (advancePhysics && dt > 0) {
          r.phase += 0.9 * dt;
          r.rot += r.rotSpeed * dt;
          r.tumble += r.tumbleSpeed * dt;
          r.y += r.vy * dt;
          r.x += (r.vx + Math.sin(r.phase) * r.swayAmp) * dt;

          if (r.y > height + 18) {
            ribbons[i] = createNewYearRibbon(width, height, false);
            continue;
          }
          if (r.x < -16) r.x = width + 14;
          else if (r.x > width + 16) r.x = -14;
        }

        const fadeTop = smoothstep((r.y + 10) / 30);
        const fadeBot = smoothstep((height - r.y) / 26);
        const rgb = palette[r.colorIdx % palette.length];
        const a = r.alpha * fadeTop * fadeBot;
        if (a <= 0.01) continue;

        ctx.save();
        ctx.translate(r.x, r.y);
        ctx.rotate(r.rot);

        if (r.isStar) {
          const pulse = 0.65 + 0.35 * Math.sin(r.tumble);
          const rad = r.w * pulse;
          const ir = rad * 0.24;
          ctx.beginPath();
          ctx.moveTo(0, -rad);
          ctx.quadraticCurveTo(ir, -ir, rad, 0);
          ctx.quadraticCurveTo(ir, ir, 0, rad);
          ctx.quadraticCurveTo(-ir, ir, -rad, 0);
          ctx.quadraticCurveTo(-ir, -ir, 0, -rad);
          ctx.closePath();
          ctx.fillStyle = `rgba(${rgb}, ${(a * 0.95).toFixed(3)})`;
          ctx.fill();
        } else {
          const flipScale = 0.28 + 0.72 * Math.abs(Math.cos(r.tumble));
          const sheen = 0.8 + 0.2 * Math.abs(Math.sin(r.tumble));
          ctx.scale(1, flipScale);
          const hw = r.w * 0.5;
          const hh = r.h * 0.5;
          ctx.beginPath();
          ctx.roundRect(-hw, -hh, r.w, r.h, hh);
          ctx.fillStyle = `rgba(${rgb}, ${(a * sheen).toFixed(3)})`;
          ctx.fill();
        }
        ctx.restore();
      }

      // 2. Occasional gentle champagne-coral sparkler bloom in quiet upper sky
      if (advancePhysics && dt > 0) {
        if (!starburst) {
          nextStarburstIn -= dt;
          if (nextStarburstIn <= 0 && width > 240 && height >= 72) {
            nextStarburstIn = 4.2 + Math.random() * 3.2;
            const onLeft = Math.random() < 0.5;
            starburst = {
              x: onLeft
                ? width * (0.12 + Math.random() * 0.16)
                : width * (0.72 + Math.random() * 0.16),
              y: Math.max(24, height * (0.24 + Math.random() * 0.28)),
              radius: 18 + Math.random() * 10,
              rays: 10,
              rot: Math.random() * Math.PI,
              life: 0,
              maxLife: 1.45,
              colorIdx: Math.random() < 0.55 ? 0 : 1,
            };
          }
        } else {
          starburst.life += dt;
          if (starburst.life >= starburst.maxLife) {
            starburst = null;
          }
        }
      }

      if (starburst) {
        const p = Math.min(1, starburst.life / starburst.maxLife);
        const expand = 1 - Math.pow(1 - p, 2.6);
        const fade = p < 0.22 ? p / 0.22 : Math.pow(Math.max(0, 1 - (p - 0.22) / 0.78), 1.5);
        const rgb = palette[starburst.colorIdx % palette.length];
        const innerR = starburst.radius * (0.16 + expand * 0.42);
        const outerR = starburst.radius * (0.28 + expand * 0.72);
        const baseAlpha = fade * (isDark ? 0.58 : 0.46);

        ctx.save();
        ctx.translate(starburst.x, starburst.y);
        ctx.rotate(starburst.rot + p * 0.12);
        ctx.lineCap = "round";
        for (let k = 0; k < starburst.rays; k += 1) {
          const ang = (k / starburst.rays) * Math.PI * 2;
          const alt = k % 2 === 0 ? 1 : 0.68;
          const x1 = Math.cos(ang) * innerR * alt;
          const y1 = Math.sin(ang) * innerR * alt;
          const x2 = Math.cos(ang) * outerR * alt;
          const y2 = Math.sin(ang) * outerR * alt;
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.strokeStyle = `rgba(${rgb}, ${(baseAlpha * alt).toFixed(3)})`;
          ctx.lineWidth = k % 2 === 0 ? 1.35 : 0.95;
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(0, 0, 2.2 * (1 - p * 0.55), 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${rgb}, ${(baseAlpha * 1.15).toFixed(3)})`;
        ctx.fill();
        ctx.restore();
      }
    };

    const paintLunarEve = (dt: number, advancePhysics: boolean, shelf: ShelfGeom | null) => {
      const fwPalette = isDark
        ? ["253, 224, 138", "248, 133, 116", "253, 186, 116"]
        : ["204, 132, 18", "214, 62, 48", "194, 86, 46"];
      const emberRgb = isDark ? "253, 206, 132" : "206, 126, 26";

      for (let i = 0; i < embers.length; i += 1) {
        const e = embers[i];
        if (advancePhysics && dt > 0) {
          e.phase += 0.7 * dt;
          e.y += e.vy * dt;
          e.x += Math.sin(e.phase) * e.swayAmp * dt;
          if (e.y < -10) {
            embers[i] = createRisingEmber(width, height, false);
            continue;
          }
        }
        const yFade = Math.min(1, Math.max(0.1, e.y / Math.max(120, height * 0.35)));
        ctx.beginPath();
        ctx.arc(e.x, e.y, e.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${emberRgb}, ${(e.alpha * yFade).toFixed(3)})`;
        ctx.fill();
      }

      if (advancePhysics && dt > 0) {
        nextFireworkIn -= dt;
        const maxY = shelf ? Math.max(42, shelf.top * 0.58) : height * 0.50;
        if (nextFireworkIn <= 0 && rockets.length < 2 && sparks.length < 44 && width > 160 && maxY > 36) {
          nextFireworkIn = 2.8 + Math.random() * 2.0;
          const startX = width * (0.14 + Math.random() * 0.72);
          const targetY = 20 + Math.random() * Math.max(20, maxY - 22);
          rockets.push({
            x: startX,
            y: Math.min(height - 16, shelf ? shelf.top - 6 : height * 0.82),
            targetY,
            vy: -(96 + Math.random() * 36),
            vx: -10 + Math.random() * 20,
            colorIdx: Math.floor(Math.random() * 3),
            trail: [],
          });
        }

        for (let i = rockets.length - 1; i >= 0; i -= 1) {
          const r = rockets[i];
          r.trail.push({ x: r.x, y: r.y });
          if (r.trail.length > 7) r.trail.shift();
          r.x += r.vx * dt;
          r.y += r.vy * dt;
          r.vy *= Math.pow(0.86, dt);
          if (r.y <= r.targetY || r.vy > -35) {
            spawnFireworkBurst(r.x, r.y, r.colorIdx);
            rockets.splice(i, 1);
          }
        }

        for (let i = sparks.length - 1; i >= 0; i -= 1) {
          const sp = sparks[i];
          sp.px = sp.x;
          sp.py = sp.y;
          sp.life += dt;
          if (sp.life >= sp.maxLife) {
            sparks.splice(i, 1);
            continue;
          }
          const drag = Math.pow(0.28, dt);
          sp.vx *= drag;
          sp.vy = sp.vy * drag + 26 * dt;
          sp.x += sp.vx * dt;
          sp.y += sp.vy * dt;
        }
      }

      for (let i = 0; i < rockets.length; i += 1) {
        const r = rockets[i];
        const rgb = fwPalette[r.colorIdx % fwPalette.length];
        if (r.trail.length >= 2) {
          ctx.beginPath();
          ctx.moveTo(r.trail[0].x, r.trail[0].y);
          for (let j = 1; j < r.trail.length; j += 1) {
            ctx.lineTo(r.trail[j].x, r.trail[j].y);
          }
          ctx.lineTo(r.x, r.y);
          ctx.strokeStyle = `rgba(${rgb}, ${isDark ? 0.30 : 0.38})`;
          ctx.lineWidth = 1.05;
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(r.x, r.y, 1.4, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${rgb}, ${isDark ? 0.62 : 0.70})`;
        ctx.fill();
      }

      for (let i = 0; i < sparks.length; i += 1) {
        const sp = sparks[i];
        const progress = sp.life / sp.maxLife;
        const alpha = (1 - progress * progress) * (isDark ? 0.58 : 0.66);
        if (alpha <= 0.02) continue;
        const rgb = fwPalette[sp.colorIdx % fwPalette.length];
        ctx.beginPath();
        ctx.moveTo(sp.px, sp.py);
        ctx.lineTo(sp.x, sp.y);
        ctx.strokeStyle = `rgba(${rgb}, ${(alpha * 0.72).toFixed(3)})`;
        ctx.lineWidth = sp.size;
        ctx.lineCap = "round";
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(sp.x, sp.y, sp.size * 0.62, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${rgb}, ${alpha.toFixed(3)})`;
        ctx.fill();
      }
    };

    const drawPetalShape = (
      cx: number,
      cy: number,
      size: number,
      rot: number,
      tumbleScale: number,
      fill: string
    ) => {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(rot);
      ctx.scale(1, Math.max(0.32, tumbleScale));
      ctx.beginPath();
      ctx.moveTo(0, -size * 0.65);
      ctx.bezierCurveTo(size * 0.9, -size * 0.95, size * 1.15, size * 0.45, 0, size * 0.9);
      ctx.bezierCurveTo(-size * 1.15, size * 0.45, -size * 0.9, -size * 0.95, 0, -size * 0.65);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.restore();
    };

    const paintSpringFestival = (dt: number, advancePhysics: boolean, shelf: ShelfGeom | null) => {
      const petalPalette = isDark
        ? ["244, 114, 128", "251, 152, 162", "239, 96, 108"]
        : ["214, 58, 76", "228, 92, 112", "196, 48, 62"];
      const foilRgb = isDark ? "251, 214, 124" : "196, 134, 24";

      for (let i = 0; i < petals.length; i += 1) {
        const p = petals[i];
        if (advancePhysics && dt > 0) {
          p.phase += 0.72 * dt;
          p.rot += p.rotSpeed * dt;
          p.tumble += p.tumbleSpeed * dt;
          p.y += p.vy * dt;
          p.x += (p.vx + Math.sin(p.phase) * p.swayAmp) * dt;
          if (p.x > width + 14) p.x = -10;
          else if (p.x < -14) p.x = width + 10;
          if (p.y > height + 12) {
            petals[i] = createSpringPetal(width, height, false);
            continue;
          }
        }

        let fade = 1;
        if (shelf && p.y > shelf.top) {
          fade = Math.max(0.12, 1 - (p.y - shelf.top) / Math.max(60, height - shelf.top));
        }
        const alpha = (p.alpha * fade).toFixed(3);
        if (p.kind === "foil") {
          ctx.save();
          ctx.translate(p.x, p.y);
          ctx.rotate(p.rot);
          ctx.scale(Math.max(0.24, Math.abs(Math.cos(p.tumble))), 1);
          ctx.fillStyle = `rgba(${foilRgb}, ${alpha})`;
          ctx.fillRect(-p.size * 0.65, -p.size * 0.42, p.size * 1.3, p.size * 0.84);
          ctx.restore();
        } else {
          const rgb = petalPalette[p.colorIdx % petalPalette.length];
          drawPetalShape(
            p.x,
            p.y,
            p.size,
            p.rot,
            Math.abs(Math.cos(p.tumble)),
            `rgba(${rgb}, ${alpha})`
          );
        }
      }
    };

    const paintLanternFestival = (dt: number, advancePhysics: boolean) => {
      const moteRgb = isDark ? "253, 224, 152" : "212, 136, 28";

      for (let i = 0; i < embers.length; i += 1) {
        const e = embers[i];
        if (advancePhysics && dt > 0) {
          e.phase += 0.62 * dt;
          e.y += e.vy * 0.7 * dt;
          e.x += Math.sin(e.phase) * e.swayAmp * dt;
          if (e.y < -10) {
            embers[i] = createRisingEmber(width, height, false);
            continue;
          }
        }
        const glow = 0.52 + 0.48 * Math.sin(e.phase * 2.1);
        ctx.beginPath();
        ctx.arc(e.x, e.y, e.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${moteRgb}, ${(e.alpha * glow).toFixed(3)})`;
        ctx.fill();
      }

      for (let i = 0; i < lanterns.length; i += 1) {
        const l = lanterns[i];
        if (advancePhysics && dt > 0) {
          l.phase += l.swayFreq * dt;
          l.flickerPhase += 2.5 * dt;
          l.y += l.vy * dt;
          l.x += Math.sin(l.phase) * l.swayAmp * dt;
          if (l.y < -30) {
            lanterns[i] = createSkyLantern(width, height, false);
            continue;
          }
        }

        const topFade = Math.min(1, Math.max(0, (l.y + 14) / 36));
        const bottomFade = Math.min(1, Math.max(0.25, (height - l.y + 10) / 36));
        const alpha = l.alpha * topFade * bottomFade;
        if (alpha <= 0.02) continue;

        const wTop = 10 * l.scale;
        const wBot = 6 * l.scale;
        const lh = 13 * l.scale;
        const flicker = 0.86 + 0.14 * Math.sin(l.flickerPhase);

        ctx.save();
        ctx.translate(l.x, l.y);
        ctx.rotate(Math.sin(l.phase) * 0.055);

        if (emberSprite) {
          const hr = wTop * 1.85;
          ctx.globalAlpha = alpha * (isDark ? 0.32 : 0.24) * flicker;
          ctx.drawImage(emberSprite, -hr, lh * 0.15 - hr, hr * 2, hr * 2);
          ctx.globalAlpha = 1;
        }

        ctx.beginPath();
        ctx.moveTo(-wTop * 0.5, -lh * 0.45);
        ctx.quadraticCurveTo(0, -lh * 0.64, wTop * 0.5, -lh * 0.45);
        ctx.lineTo(wBot * 0.5, lh * 0.48);
        ctx.lineTo(-wBot * 0.5, lh * 0.48);
        ctx.closePath();

        const bodyGrad = ctx.createLinearGradient(0, -lh * 0.55, 0, lh * 0.48);
        if (isDark) {
          bodyGrad.addColorStop(0, `rgba(234, 118, 62, ${(alpha * 0.70).toFixed(3)})`);
          bodyGrad.addColorStop(0.65, `rgba(253, 186, 116, ${(alpha * 0.84 * flicker).toFixed(3)})`);
          bodyGrad.addColorStop(1, `rgba(255, 243, 199, ${(alpha * 0.92 * flicker).toFixed(3)})`);
        } else {
          bodyGrad.addColorStop(0, `rgba(210, 88, 38, ${(alpha * 0.76).toFixed(3)})`);
          bodyGrad.addColorStop(0.65, `rgba(238, 146, 52, ${(alpha * 0.82 * flicker).toFixed(3)})`);
          bodyGrad.addColorStop(1, `rgba(254, 224, 148, ${(alpha * 0.88 * flicker).toFixed(3)})`);
        }
        ctx.fillStyle = bodyGrad;
        ctx.fill();

        ctx.beginPath();
        ctx.arc(0, lh * 0.34, Math.max(1.0, 1.45 * l.scale), 0, Math.PI * 2);
        ctx.fillStyle = `rgba(255, 250, 230, ${(alpha * flicker).toFixed(3)})`;
        ctx.fill();

        ctx.restore();
      }
    };

    const paintFrame = (dt: number, advancePhysics: boolean) => {
      if (width <= 0 || height <= 0 || perfLite) return;

      if (advancePhysics) {
        elapsedTotal += dt;
        frameCount += 1;
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      if (theme === "christmas") paintChristmas(dt, advancePhysics, shelfRect);
      else if (theme === "new_year") paintNewYear(dt, advancePhysics);
      else if (theme === "lunar_eve") paintLunarEve(dt, advancePhysics, shelfRect);
      else if (theme === "spring_festival") paintSpringFestival(dt, advancePhysics, shelfRect);
      else if (theme === "lantern_festival") paintLanternFestival(dt, advancePhysics);
    };

    rebuildSprites();
    syncGeometry();
    paintFrame(0, false);

    const themeObs = new MutationObserver(() => {
      const nextDark = document.documentElement.getAttribute("data-theme") !== "light";
      const nextLite =
        document.documentElement.getAttribute("data-perf-mode") === "lite" ||
        document.documentElement.getAttribute("data-reduce-motion") === "1";
      perfLite = nextLite;
      if (nextDark !== isDark) {
        isDark = nextDark;
        rebuildSprites();
        rebuildGradients();
        if (!document.hidden && !perfLite) paintFrame(0, false);
      }
    });
    themeObs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-perf-mode", "data-reduce-motion"],
    });

    const ro = new ResizeObserver(() => {
      geometryDirty = true;
    });
    ro.observe(host);

    const render = (now: number) => {
      rafId = window.requestAnimationFrame(render);
      if (document.hidden || perfLite) {
        lastTime = now;
        return;
      }
      if (geometryDirty) {
        geometryDirty = false;
        syncGeometry();
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;
      paintFrame(dt, true);
    };

    rafId = window.requestAnimationFrame(render);

    return () => {
      window.cancelAnimationFrame(rafId);
      ro.disconnect();
      themeObs.disconnect();
    };
  }, [theme]);

  return (
    <canvas
      ref={canvasRef}
      className="ade-holiday-snow-canvas"
      data-testid="holiday-snow-canvas"
      data-holiday-theme={theme}
      aria-hidden="true"
    />
  );
};

/**
 * Legacy export retained for backwards compatibility.
 * Atmospheric rendering is now scoped directly onto `.ade-home-console` inside
 * `HolidayComposerDecor` for ~90% lower pixel fill-rate at full native refresh rate.
 */
export const HolidayEffectLayer: React.FC<HolidaySnowLayerProps> = () => null;

export const HolidaySnowLayer = HolidayEffectLayer;

/**
 * 1. Christmas: Sculpted velvet Santa hat perched jauntily on the top-right corner.
 */
export const HolidaySantaHat: React.FC = () => {
  const uid = useId().replace(/:/g, "");
  return (
    <span
      className="ade-holiday-santa-hat"
      data-testid="holiday-santa-hat"
      data-holiday-ornament="christmas"
      aria-hidden="true"
    >
      <svg viewBox="0 0 48 42" width="38" height="33" fill="none">
        <defs>
          <linearGradient id={`${uid}-red`} x1="8" y1="6" x2="36" y2="28" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#ef4444" />
            <stop offset="55%" stopColor="#dc2626" />
            <stop offset="100%" stopColor="#b91c1c" />
          </linearGradient>
          <linearGradient id={`${uid}-fur`} x1="6" y1="22" x2="34" y2="34" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#ffffff" />
            <stop offset="100%" stopColor="#e8eef7" />
          </linearGradient>
          <filter id={`${uid}-shadow`} x="-15%" y="-15%" width="135%" height="145%">
            <feDropShadow dx="0" dy="1.5" stdDeviation="1.4" floodColor="#0f172a" floodOpacity="0.22" />
          </filter>
        </defs>
        <g filter={`url(#${uid}-shadow)`}>
          <path
            d="M8.5 23.5 C11.5 9.5, 24.5 4.2, 34.5 9.2 C39.5 11.7, 42.2 16.5, 41.2 21.8 C38.5 20.4, 36.2 19.0, 33.4 19.6 C32.8 22.8, 31.6 25.4, 29.8 27.2 Z"
            fill={`url(#${uid}-red)`}
          />
          <path
            d="M14.5 19.5 C17.5 11.2, 26.2 8.2, 33.2 11.2"
            stroke="rgba(255, 255, 255, 0.28)"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
          <path
            d="M5.5 22.8 C5.0 20.4, 7.2 18.8, 10.2 19.4 C15.8 20.6, 22.8 22.6, 29.8 25.4 C32.5 26.5, 33.4 29.2, 31.8 31.0 C30.4 32.5, 27.8 32.4, 25.2 31.4 C19.2 29.0, 12.6 26.8, 7.6 25.6 C6.0 25.2, 5.7 24.0, 5.5 22.8 Z"
            fill={`url(#${uid}-fur)`}
            stroke="rgba(148, 163, 184, 0.34)"
            strokeWidth="0.7"
          />
          <circle
            cx="41.4"
            cy="22.8"
            r="4.3"
            fill={`url(#${uid}-fur)`}
            stroke="rgba(148, 163, 184, 0.34)"
            strokeWidth="0.7"
          />
        </g>
      </svg>
    </span>
  );
};

/**
 * 2. New Year (元旦): First-Dawn ("旦" — sun rising over horizon) minimalist rim glow,
 * a sculpted sunrise emblem on the top-left edge, and a refined champagne-coral year pill (`✦ 2027`).
 */
const HolidayNewYearDecor: React.FC = () => {
  const uid = useId().replace(/:/g, "");
  const year = getNewYearDisplayYear();
  return (
    <>
      <div
        className="ade-holiday-frame-pattern is-new-year"
        data-testid="holiday-ornament"
        data-holiday-ornament="new_year"
        aria-hidden="true"
      >
        {/* Whisper-soft top dawn shimmer line along the upper bezel */}
        <span className="ade-holiday-ny-dawn-rim" />
      </div>

      {/* Top-left "旦" (First Sunrise) minimalist rising-sun emblem */}
      <span className="ade-holiday-ny-sunrise" aria-hidden="true">
        <svg viewBox="0 0 34 20" width="32" height="19" fill="none">
          <defs>
            <linearGradient id={`${uid}-sun`} x1="17" y1="6" x2="17" y2="17" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#fbbf24" />
              <stop offset="60%" stopColor="#f97352" />
              <stop offset="100%" stopColor="#e8584a" />
            </linearGradient>
          </defs>
          <path d="M17 2.2 V4.8" stroke="#f59e0b" strokeWidth="1.35" strokeLinecap="round" opacity="0.88" />
          <path d="M10.4 4.5 L12.1 6.3" stroke="#f97352" strokeWidth="1.25" strokeLinecap="round" opacity="0.76" />
          <path d="M23.6 4.5 L21.9 6.3" stroke="#f97352" strokeWidth="1.25" strokeLinecap="round" opacity="0.76" />
          <path d="M6.4 9.8 L8.7 10.6" stroke="#f59e0b" strokeWidth="1.15" strokeLinecap="round" opacity="0.6" />
          <path d="M27.6 9.8 L25.3 10.6" stroke="#f59e0b" strokeWidth="1.15" strokeLinecap="round" opacity="0.6" />
          <path d="M10.5 16.5 A6.5 6.5 0 0 1 23.5 16.5 Z" fill={`url(#${uid}-sun)`} />
          <line x1="4" y1="16.5" x2="30" y2="16.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" opacity="0.55" />
        </svg>
      </span>

      {/* Sculpted champagne-coral edition year hallmark */}
      <span className="ade-holiday-ny-stamp mono" aria-hidden="true">
        <svg viewBox="0 0 12 12" width="9.5" height="9.5" fill="none">
          <path d="M6 1 Q6.75 5.25 11 6 Q6.75 6.75 6 11 Q5.25 6.75 1 6 Q5.25 5.25 6 1 Z" fill="currentColor" />
        </svg>
        <span>{year}</span>
      </span>
    </>
  );
};

/**
 * 3. Lunar Eve (除夕): Traditional Chinese window-lattice corner fretwork (`回字纹 / 窗棂`)
 * inlaid symmetrically into the composer's rounded corners, paired with a warm hearth
 * bottom glow (defined in CSS) instead of piling anything on the top edge.
 */
const HolidayLunarEveDecor: React.FC = () => {
  return (
    <div
      className="ade-holiday-frame-pattern is-lunar-eve"
      data-testid="holiday-ornament"
      data-holiday-ornament="lunar_eve"
      aria-hidden="true"
    >
      {/* Top-left traditional 回字纹 lattice fretwork */}
      <svg className="ade-holiday-corner-svg tl" viewBox="0 0 46 46" width="46" height="46" fill="none">
        <path
          d="M5 34 V17 A12 12 0 0 1 17 5 H36"
          stroke="currentColor"
          strokeWidth="1.15"
          strokeLinecap="round"
          opacity="0.72"
        />
        <path
          d="M9.5 29 V17 A7.5 7.5 0 0 1 17 9.5 H29 V14 H17.5 A3.5 3.5 0 0 0 14 17.5 V24 H18.5 V18.5 H24"
          stroke="currentColor"
          strokeWidth="0.95"
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity="0.58"
        />
      </svg>

      {/* Top-right mirrored 回字纹 lattice fretwork */}
      <svg className="ade-holiday-corner-svg tr" viewBox="0 0 46 46" width="46" height="46" fill="none">
        <path
          d="M41 34 V17 A12 12 0 0 0 29 5 H10"
          stroke="currentColor"
          strokeWidth="1.15"
          strokeLinecap="round"
          opacity="0.72"
        />
        <path
          d="M36.5 29 V17 A7.5 7.5 0 0 0 29 9.5 H17 V14 H28.5 A3.5 3.5 0 0 1 32 17.5 V24 H27.5 V18.5 H22"
          stroke="currentColor"
          strokeWidth="0.95"
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity="0.58"
        />
      </svg>

      {/* Subtle bottom-left & bottom-right echoed corner notches */}
      <svg className="ade-holiday-corner-svg bl" viewBox="0 0 32 32" width="32" height="32" fill="none">
        <path d="M5 12 V18 A9 9 0 0 0 14 27 H22" stroke="currentColor" strokeWidth="1" strokeLinecap="round" opacity="0.44" />
        <path d="M9.5 16 V19 A4 4 0 0 0 13.5 23 H17" stroke="currentColor" strokeWidth="0.85" strokeLinecap="round" opacity="0.34" />
      </svg>
      <svg className="ade-holiday-corner-svg br" viewBox="0 0 32 32" width="32" height="32" fill="none">
        <path d="M27 12 V18 A9 9 0 0 1 18 27 H10" stroke="currentColor" strokeWidth="1" strokeLinecap="round" opacity="0.44" />
        <path d="M22.5 16 V19 A4 4 0 0 1 18.5 23 H15" stroke="currentColor" strokeWidth="0.85" strokeLinecap="round" opacity="0.34" />
      </svg>
    </div>
  );
};

/**
 * 4. Spring Festival (春节): Chinese silk-brocade auspicious cloud watermark (`祥云暗纹`)
 * across the composer wings, a minimalist ink-wash plum twig (`左上角一枝寒梅`) on top-left,
 * and a flat matte cinnabar seal-script stamp (`朱砂「春」印`) pressed onto the top-right bezel.
 */
const HolidaySpringFestivalDecor: React.FC = () => {
  const uid = useId().replace(/:/g, "");
  return (
    <>
      <div
        className="ade-holiday-frame-pattern is-spring-festival"
        data-testid="holiday-ornament"
        data-holiday-ornament="spring_festival"
        aria-hidden="true"
      >
        {/* Woven auspicious cloud scroll watermark (`祥云暗纹`) masked away from center typing area */}
        <svg className="ade-holiday-pattern-svg" width="100%" height="100%" preserveAspectRatio="none">
          <defs>
            <pattern id={`${uid}-cloud`} width="64" height="36" patternUnits="userSpaceOnUse">
              <path
                d="M6 22 C6 16.5, 12 14, 17 16.5 C19.5 12, 27 11.5, 31 15.5 C34.5 13.5, 41 15, 41.5 20 C45 20.5, 48 23.5, 46 26.5 C44 29, 39 28.5, 36.5 26 C32 29, 23 29.5, 18.5 26.5 C13 28.5, 6 26.5, 6 22 Z"
                fill="none"
                stroke="currentColor"
                strokeWidth="0.95"
              />
              <path
                d="M15 22.2 C16.5 20.2, 20 20.2, 21.5 22 M29 19.8 C30.8 18, 34 18.2, 35.2 20.2"
                fill="none"
                stroke="currentColor"
                strokeWidth="0.8"
                strokeLinecap="round"
              />
              <path
                d="M38 6 C41 3.5, 47 3.5, 50 6.5 C53 4.8, 58 6.2, 59 9.5 C61.5 10.2, 62.5 12.8, 60.5 14.5 C57.5 16.2, 51 15.5, 48 13.2 C44 15, 38 13.2, 37.5 9.8 C37.2 8, 37.5 6.8, 38 6 Z"
                fill="none"
                stroke="currentColor"
                strokeWidth="0.85"
                opacity="0.72"
              />
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill={`url(#${uid}-cloud)`} />
        </svg>
      </div>

      {/* Top-left minimalist ink-wash plum twig hugging the rounded left corner */}
      <span className="ade-holiday-plum-branch" aria-hidden="true">
        <svg viewBox="0 0 74 34" width="68" height="31" fill="none">
          {/* Ink-brush branch sweeping gently along the top-left curve */}
          <path
            d="M3 29 C8 19, 17 12, 32 10.5 C44 9.5, 55 11.5, 67 8"
            stroke="currentColor"
            strokeWidth="1.55"
            strokeLinecap="round"
            opacity="0.56"
          />
          <path
            d="M23 13 C28 9.5, 34 6.5, 42 4.5"
            stroke="currentColor"
            strokeWidth="1.05"
            strokeLinecap="round"
            opacity="0.45"
          />
          <path
            d="M44 10.4 C50 13.2, 54 15.6, 59 15.5"
            stroke="currentColor"
            strokeWidth="0.9"
            strokeLinecap="round"
            opacity="0.4"
          />
          {/* Sculpted vermilion-rose plum blossoms */}
          <g transform="translate(17 15.5)">
            <circle cx="0" cy="-2.7" r="2.1" fill="#e11d48" opacity="0.82" />
            <circle cx="2.6" cy="-0.8" r="2.1" fill="#f43f5e" opacity="0.86" />
            <circle cx="1.6" cy="2.2" r="2.1" fill="#e11d48" opacity="0.82" />
            <circle cx="-1.6" cy="2.2" r="2.1" fill="#fb7185" opacity="0.84" />
            <circle cx="-2.6" cy="-0.8" r="2.1" fill="#f43f5e" opacity="0.86" />
            <circle cx="0" cy="0" r="1.2" fill="#fde68a" />
          </g>
          <g transform="translate(39 5.8) scale(0.84)">
            <circle cx="0" cy="-2.6" r="2" fill="#f43f5e" opacity="0.86" />
            <circle cx="2.5" cy="-0.8" r="2" fill="#fb7185" opacity="0.88" />
            <circle cx="1.5" cy="2.1" r="2" fill="#e11d48" opacity="0.82" />
            <circle cx="-1.5" cy="2.1" r="2" fill="#f43f5e" opacity="0.84" />
            <circle cx="-2.5" cy="-0.8" r="2" fill="#fb7185" opacity="0.86" />
            <circle cx="0" cy="0" r="1.15" fill="#fef3c7" />
          </g>
          {/* Delicate blossom buds */}
          <circle cx="58.5" cy="15.2" r="2.1" fill="#f43f5e" opacity="0.78" />
          <circle cx="66.5" cy="8.1" r="1.75" fill="#fb7185" opacity="0.74" />
        </svg>
      </span>

      {/* Matte vermilion seal-script stamp (`朱砂闲章 · 春`) pressed cleanly onto the top-right bezel */}
      <span className="ade-holiday-fu-seal" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="21" height="21" fill="none">
          <rect x="1.5" y="1.5" width="21" height="21" rx="3.2" fill="#c82829" opacity="0.92" />
          <rect x="3.2" y="3.2" width="17.6" height="17.6" rx="2" stroke="rgba(255, 245, 235, 0.55)" strokeWidth="0.75" />
          <text
            x="12"
            y="16.4"
            textAnchor="middle"
            fontSize="12.5"
            fontWeight="700"
            fontFamily="'Noto Serif SC', 'Songti SC', 'KaiTi', serif"
            fill="#fff7ed"
          >
            春
          </text>
        </svg>
      </span>
    </>
  );
};

/**
 * 5. Lantern Festival (元宵): Moonlit water-ripple reflection texture (`水波涟漪暗纹`)
 * etched along the composer's lower edges + classical balanced `左月右灯` framing
 * (translucent full moon & cloud wisp on top-left, petite warm hexagonal lantern on top-right).
 */
const HolidayLanternFestivalDecor: React.FC = () => {
  const uid = useId().replace(/:/g, "");
  return (
    <>
      <div
        className="ade-holiday-frame-pattern is-lantern-festival"
        data-testid="holiday-ornament"
        data-holiday-ornament="lantern_festival"
        aria-hidden="true"
      >
        {/* Delicate concentric water-ripple wave pattern (`灯影水波纹`) along lower rim */}
        <svg className="ade-holiday-pattern-svg" width="100%" height="100%" preserveAspectRatio="none">
          <defs>
            <pattern id={`${uid}-ripple`} width="52" height="24" patternUnits="userSpaceOnUse">
              <path
                d="M0 16 Q13 8 26 16 T52 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="0.9"
              />
              <path
                d="M-13 22 Q0 14 13 22 T39 22 T65 22"
                fill="none"
                stroke="currentColor"
                strokeWidth="0.75"
                opacity="0.72"
              />
              <path
                d="M6 12 Q19 6 32 12"
                fill="none"
                stroke="currentColor"
                strokeWidth="0.65"
                opacity="0.45"
              />
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill={`url(#${uid}-ripple)`} />
        </svg>
      </div>

      {/* Top-left translucent paper-cut full moon veiled by a delicate cloud wisp */}
      <span className="ade-holiday-moon-left" aria-hidden="true">
        <svg viewBox="0 0 46 34" width="40" height="30" fill="none">
          <defs>
            <radialGradient id={`${uid}-moon`} cx="42%" cy="40%" r="58%">
              <stop offset="0%" stopColor="#fffbeb" />
              <stop offset="68%" stopColor="#fde68a" />
              <stop offset="100%" stopColor="#f59e0b" stopOpacity="0.82" />
            </radialGradient>
          </defs>
          <circle cx="19" cy="16" r="11" fill={`url(#${uid}-moon)`} opacity="0.86" />
          {/* Delicate cloud wisps drifting across the lower rim of the moon */}
          <path
            d="M4 22.5 C7.5 19.2, 13.5 19.2, 16.5 21.5 C19.5 19.6, 25 19.8, 27.5 22.5 C31.5 21.6, 36.5 23, 39 25.5"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
            opacity="0.44"
          />
          <path
            d="M12 26.2 C16.5 24.4, 22.5 24.4, 28 26.4"
            stroke="currentColor"
            strokeWidth="1.05"
            strokeLinecap="round"
            opacity="0.32"
          />
        </svg>
      </span>

      {/* Top-right petite warm hexagonal palace lantern (paired 左月右灯 composition) */}
      <span className="ade-holiday-ornament is-hanging is-lantern" aria-hidden="true">
        <svg viewBox="0 0 34 42" width="27" height="34" fill="none">
          <defs>
            <linearGradient id={`${uid}-pane`} x1="10" y1="8" x2="24" y2="26" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#fef3c7" />
              <stop offset="55%" stopColor="#fbbf24" />
              <stop offset="100%" stopColor="#ea580c" />
            </linearGradient>
            <linearGradient id={`${uid}-frame`} x1="8" y1="6" x2="26" y2="30" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#dc2626" />
              <stop offset="100%" stopColor="#991b1b" />
            </linearGradient>
            <filter id={`${uid}-sh`} x="-18%" y="-14%" width="140%" height="138%">
              <feDropShadow dx="0" dy="1.4" stdDeviation="1.3" floodColor="#78350f" floodOpacity="0.24" />
            </filter>
          </defs>
          <g filter={`url(#${uid}-sh)`}>
            <line x1="17" y1="1.5" x2="17" y2="6.5" stroke="#d97706" strokeWidth="1.2" strokeLinecap="round" />
            <path d="M8.5 10 L17 6.2 L25.5 10 Z" fill={`url(#${uid}-frame)`} stroke="#fbbf24" strokeWidth="0.65" />
            <path
              d="M10.5 10.2 L23.5 10.2 L25 18.6 L22.2 26.2 L11.8 26.2 L9 18.6 Z"
              fill={`url(#${uid}-pane)`}
              stroke={`url(#${uid}-frame)`}
              strokeWidth="1.2"
              strokeLinejoin="round"
            />
            <line x1="14.5" y1="10.4" x2="14.8" y2="26" stroke="rgba(185, 28, 28, 0.42)" strokeWidth="0.7" />
            <line x1="19.5" y1="10.4" x2="19.2" y2="26" stroke="rgba(185, 28, 28, 0.42)" strokeWidth="0.7" />
            <rect x="13" y="26.2" width="8" height="2.2" rx="0.8" fill={`url(#${uid}-frame)`} />
            <circle cx="17" cy="31" r="1.25" fill="#fbbf24" />
            <path d="M16 32.2 L15.2 39.5 M17 32.2 L17 40.4 M18 32.2 L18.8 39.5" stroke="#ef4444" strokeWidth="0.95" strokeLinecap="round" />
          </g>
        </svg>
      </span>
    </>
  );
};

export const HolidayComposerDecor: React.FC<{ theme: HolidayThemeId }> = ({ theme }) => {
  return (
    <>
      <HolidayComposerStripCanvas theme={theme} />
      {theme === "new_year" ? (
        <HolidayNewYearDecor />
      ) : theme === "lunar_eve" ? (
        <HolidayLunarEveDecor />
      ) : theme === "spring_festival" ? (
        <HolidaySpringFestivalDecor />
      ) : theme === "lantern_festival" ? (
        <HolidayLanternFestivalDecor />
      ) : (
        <HolidaySantaHat />
      )}
    </>
  );
};

export const HolidayCornerOrnament = HolidayComposerDecor;
