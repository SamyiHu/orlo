import React, { useEffect, useId, useMemo, useState } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  GitBranch,
  MessageSquarePlus,
  Pause,
  Play,
  ShieldAlert,
  SkipBack,
  X,
} from "lucide-react";
import { HarnessAvatar } from "./HarnessAvatar";
import { SelectPopover, type SelectOption } from "./SelectPopover";
import { useI18n } from "../i18n";
import {
  OrchestratorProfileIcon,
  getOrchestratorModeMeta,
} from "../utils/orchestratorIcons";
import type {
  BackgroundTaskItem,
  DelegationItem,
  OrchestratorProfile,
  SwarmBoardControlAction,
  SwarmBoardMember,
  SwarmBoardMessage,
  SwarmBoardSnapshot,
} from "../types";

export type BeeTone = "amber" | "violet" | "accent" | "rose" | "cyan" | "emerald" | "teal";

const ROLE_TONE_CYCLE: BeeTone[] = ["violet", "rose", "accent", "cyan", "emerald", "teal"];

export function getMemberBeeTone(memberName: string, role: string, idx: number): BeeTone {
  const hay = `${role} ${memberName}`.toLowerCase();
  if (hay.includes("verifier") || hay.includes("review") || hay.includes("qa") || hay.includes("audit")) {
    return "emerald";
  }
  if (hay.includes("front") || hay.includes("ui") || hay.includes("web") || hay.includes("design")) {
    return "rose";
  }
  if (hay.includes("back") || hay.includes("rust") || hay.includes("core") || hay.includes("server")) {
    return "violet";
  }
  if (hay.includes("research") || hay.includes("scout") || hay.includes("doc")) {
    return "cyan";
  }
  if (hay.includes("plan") || hay.includes("arch")) {
    return "teal";
  }
  if (hay.includes("coder") || hay.includes("builder") || hay.includes("impl")) {
    return "amber";
  }
  return ROLE_TONE_CYCLE[idx % ROLE_TONE_CYCLE.length];
}

// ============================================================================
// Precision Geometric Agent Medallions (Linear × Silicon Instrument Craft)
// ============================================================================

export type MedallionGlyphKind =
  | "conductor"
  | "shield"
  | "code"
  | "backend"
  | "frontend"
  | "radar"
  | "layers"
  | "spark";

export function resolveMedallionGlyph(
  role?: string,
  name?: string,
  variant: "queen" | "worker" = "worker"
): MedallionGlyphKind {
  if (variant === "queen") return "conductor";
  const hay = `${role || ""} ${name || ""}`.toLowerCase();
  if (hay.includes("verifier") || hay.includes("review") || hay.includes("qa") || hay.includes("audit")) {
    return "shield";
  }
  if (hay.includes("front") || hay.includes("ui") || hay.includes("web") || hay.includes("design")) {
    return "frontend";
  }
  if (hay.includes("back") || hay.includes("rust") || hay.includes("server") || hay.includes("core")) {
    return "backend";
  }
  if (hay.includes("coder") || hay.includes("builder") || hay.includes("impl") || hay.includes("dev")) {
    return "code";
  }
  if (hay.includes("research") || hay.includes("scout") || hay.includes("search") || hay.includes("doc")) {
    return "radar";
  }
  if (hay.includes("plan") || hay.includes("arch") || hay.includes("spec")) {
    return "layers";
  }
  return "spark";
}

function renderMedallionGlyphPaths(kind: MedallionGlyphKind): React.ReactNode {
  switch (kind) {
    case "conductor":
      // Conductor Prism / Compass Core
      return (
        <g className="ade-med-glyph">
          <polygon points="14,6.4 21.6,14 14,21.6 6.4,14" className="ade-med-glyph-fill" />
          <line x1="14" y1="4.4" x2="14" y2="7.2" />
          <line x1="14" y1="20.8" x2="14" y2="23.6" />
          <line x1="4.4" y1="14" x2="7.2" y2="14" />
          <line x1="20.8" y1="14" x2="23.6" y2="14" />
          <circle cx="14" cy="14" r="2.2" className="ade-med-glyph-core" />
        </g>
      );
    case "shield":
      // Architectural Shield-Check (Verifier / Reviewer)
      return (
        <g className="ade-med-glyph">
          <path d="M14 6.2 L20.4 8.6 V13.8 C20.4 17.8 17.6 20.6 14 22 C10.4 20.6 7.6 17.8 7.6 13.8 V8.6 Z" className="ade-med-glyph-fill" />
          <path d="M11.1 14.1 L13.1 16.1 L17.2 11.7" />
        </g>
      );
    case "frontend":
      // Split Viewport Layout Frame (Frontend / UI)
      return (
        <g className="ade-med-glyph">
          <rect x="6.8" y="7.4" width="14.4" height="13.2" rx="2.2" className="ade-med-glyph-fill" />
          <line x1="6.8" y1="11.4" x2="21.2" y2="11.4" />
          <line x1="12.2" y1="11.4" x2="12.2" y2="20.6" />
          <circle cx="9.2" cy="9.4" r="0.7" className="ade-med-glyph-core" />
          <circle cx="11.4" cy="9.4" r="0.7" className="ade-med-glyph-core" />
        </g>
      );
    case "backend":
      // Silicon Terminal Core / Logic Brackets (Backend / Rust)
      return (
        <g className="ade-med-glyph">
          <rect x="7.4" y="7.4" width="13.2" height="13.2" rx="2.6" className="ade-med-glyph-fill" />
          <path d="M10.4 11.5 L12.9 14 L10.4 16.5" />
          <line x1="14.2" y1="16.5" x2="17.8" y2="16.5" />
          <line x1="11" y1="5.2" x2="11" y2="7.4" />
          <line x1="17" y1="5.2" x2="17" y2="7.4" />
          <line x1="11" y1="20.6" x2="11" y2="22.8" />
          <line x1="17" y1="20.6" x2="17" y2="22.8" />
        </g>
      );
    case "code":
      // Precision Code Chevrons </> (Builder / Coder)
      return (
        <g className="ade-med-glyph">
          <path d="M10.8 10.2 L6.8 14 L10.8 17.8" />
          <path d="M17.2 10.2 L21.2 14 L17.2 17.8" />
          <line x1="15.4" y1="8.8" x2="12.6" y2="19.2" />
        </g>
      );
    case "radar":
      // Compass / Radar Reticle (Researcher / Scout)
      return (
        <g className="ade-med-glyph">
          <circle cx="14" cy="14" r="6.8" className="ade-med-glyph-fill" />
          <circle cx="14" cy="14" r="2.6" />
          <line x1="14" y1="5.2" x2="14" y2="9.4" />
          <line x1="14" y1="18.6" x2="14" y2="22.8" />
          <line x1="5.2" y1="14" x2="9.4" y2="14" />
          <line x1="18.6" y1="14" x2="22.8" y2="14" />
          <circle cx="14" cy="14" r="1.1" className="ade-med-glyph-core" />
        </g>
      );
    case "layers":
      // Architectural Stratum Diamond Stack (Planner / Architect)
      return (
        <g className="ade-med-glyph">
          <polygon points="14,6.4 21,10.2 14,14 7,10.2" className="ade-med-glyph-fill" />
          <path d="M7 14 L14 17.8 L21 14" />
          <path d="M7 17.6 L14 21.4 L21 17.6" />
        </g>
      );
    default:
      // Hex Core Spark (Generalist Worker)
      return (
        <g className="ade-med-glyph">
          <polygon points="14,6.6 20.4,10.3 20.4,17.7 14,21.4 7.6,17.7 7.6,10.3" className="ade-med-glyph-fill" />
          <circle cx="14" cy="14" r="2.1" className="ade-med-glyph-core" />
        </g>
      );
  }
}

const MEDALLION_OUTER_OCT =
  "M 9.2 1.8 L 18.8 1.8 L 26.2 9.2 L 26.2 18.8 L 18.8 26.2 L 9.2 26.2 L 1.8 18.8 L 1.8 9.2 Z";
const MEDALLION_INNER_OCT =
  "M 10.2 3.8 L 17.8 3.8 L 24.2 10.2 L 24.2 17.8 L 17.8 24.2 L 10.2 24.2 L 3.8 17.8 L 3.8 10.2 Z";

/**
 * Precision Geometric Agent Medallion (exported as both `AgentMedallion` and
 * backwards-compatible `SwarmBeeSprite` for seamless reuse across all cards/headers).
 */
export const AgentMedallion: React.FC<{
  variant?: "queen" | "worker";
  tone?: BeeTone;
  role?: string;
  name?: string;
  size?: number;
  className?: string;
}> = ({ variant = "worker", tone = "violet", role, name, size = 24, className = "" }) => {
  const glyph = resolveMedallionGlyph(role, name, variant);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 28 28"
      className={`ade-med-sprite is-tone-${tone} ${variant === "queen" ? "is-queen" : ""} ${className}`.trim()}
      aria-hidden="true"
    >
      <path d={MEDALLION_OUTER_OCT} className="ade-med-bezel" />
      <path d={MEDALLION_INNER_OCT} className="ade-med-inner" />
      {renderMedallionGlyphPaths(glyph)}
    </svg>
  );
};

export const SwarmBeeSprite = AgentMedallion;

const SvgAgentMedallion: React.FC<{
  x: number;
  y: number;
  size: number;
  variant: "queen" | "worker";
  tone: BeeTone;
  role?: string;
  name?: string;
}> = ({ x, y, size, variant, tone, role, name }) => {
  const glyph = resolveMedallionGlyph(role, name, variant);
  const scale = size / 28;
  const ox = x - size / 2;
  const oy = y - size / 2;
  return (
    <g
      transform={`translate(${ox.toFixed(1)}, ${oy.toFixed(1)}) scale(${scale.toFixed(3)})`}
      className={`ade-med-sprite is-tone-${tone} ${variant === "queen" ? "is-queen" : ""}`}
    >
      <path d={MEDALLION_OUTER_OCT} className="ade-med-bezel" />
      <path d={MEDALLION_INNER_OCT} className="ade-med-inner" />
      {renderMedallionGlyphPaths(glyph)}
    </g>
  );
};

// ============================================================================
// Motion Preference Helper
// ============================================================================

function useAllowMotion(): boolean {
  const [allow, setAllow] = useState<boolean>(() => {
    if (typeof document === "undefined") return false;
    const isLite = document.documentElement.getAttribute("data-perf-mode") === "lite";
    const reduced = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    return !isLite && !reduced;
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const recompute = () => {
      const isLite = document.documentElement.getAttribute("data-perf-mode") === "lite";
      const reduced = Boolean(mq?.matches);
      setAllow(!isLite && !reduced);
    };
    recompute();
    mq?.addEventListener?.("change", recompute);
    const mo = new MutationObserver(recompute);
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-perf-mode"],
    });
    return () => {
      mq?.removeEventListener?.("change", recompute);
      mo.disconnect();
    };
  }, []);

  return allow;
}

// ============================================================================
// Email-Safe Mention Extraction & Editorial Swarm Markdown Renderer
// ============================================================================

const BOARD_MENTION_RE = /@([a-zA-Z0-9_-]{1,32})/g;
const EMAIL_PREV_CHAR_RE = /[a-zA-Z0-9._-]/;

export function extractBoardMentions(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of text.matchAll(BOARD_MENTION_RE)) {
    const idx = m.index ?? 0;
    if (idx > 0 && EMAIL_PREV_CHAR_RE.test(text[idx - 1])) continue;
    const handle = (m[1] || "").toLowerCase();
    if (handle && !seen.has(handle)) {
      seen.add(handle);
      out.push(handle);
    }
  }
  return out;
}

export function formatModelChipLabel(rawModel: string): string {
  const trimmed = (rawModel || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const last = String(parsed[parsed.length - 1] ?? "").trim();
        if (last) return last;
      }
    } catch {
      // fall back to raw string
    }
  }
  return trimmed;
}

export function shortProviderBadge(providerId: string): string {
  const clean = (providerId || "").trim();
  if (!clean) return "acp";
  return clean.replace(/-acp$/i, "");
}

function renderInlineTokens(
  text: string,
  keyPrefix: string,
  onClickSeqRef?: (seq: number) => void
): React.ReactNode[] {
  const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|#[1-9]\d{0,4}\b|@[a-zA-Z0-9_-]{1,32})/g;
  const out: React.ReactNode[] = [];
  let cursor = 0;
  let k = 0;

  for (const m of text.matchAll(tokenRe)) {
    const idx = m.index ?? 0;
    const raw = m[0];

    if (raw.startsWith("@") && idx > 0 && EMAIL_PREV_CHAR_RE.test(text[idx - 1])) continue;
    if (raw.startsWith("#") && idx > 0 && /[a-zA-Z0-9_-]/.test(text[idx - 1])) continue;

    if (idx > cursor) {
      out.push(
        <React.Fragment key={`${keyPrefix}-t-${k++}`}>{text.slice(cursor, idx)}</React.Fragment>
      );
    }

    if (raw.startsWith("`") && raw.endsWith("`")) {
      out.push(
        <code key={`${keyPrefix}-c-${k++}`} className="ade-sb-inline-code mono">
          {raw.slice(1, -1)}
        </code>
      );
    } else if (raw.startsWith("**") && raw.endsWith("**")) {
      out.push(
        <strong key={`${keyPrefix}-b-${k++}`} className="ade-sb-inline-strong">
          {renderInlineTokens(raw.slice(2, -2), `${keyPrefix}-bi-${k}`, onClickSeqRef)}
        </strong>
      );
    } else if (raw.startsWith("#")) {
      const seqNum = Number(raw.slice(1));
      if (onClickSeqRef && Number.isFinite(seqNum)) {
        out.push(
          <button
            key={`${keyPrefix}-r-${k++}`}
            type="button"
            className="ade-sb-seq-ref mono"
            onClick={() => onClickSeqRef(seqNum)}
          >
            {raw}
          </button>
        );
      } else {
        out.push(
          <span key={`${keyPrefix}-r-${k++}`} className="ade-sb-seq-ref mono">
            {raw}
          </span>
        );
      }
    } else if (raw.startsWith("@")) {
      const handle = raw.slice(1).toLowerCase();
      const tone =
        handle === "coordinator" || handle === "all"
          ? "is-coord"
          : handle === "verifier" || handle === "reviewer"
            ? "is-verifier"
            : "";
      out.push(
        <span key={`${keyPrefix}-m-${k++}`} className={`ade-sb-mention-pill mono ${tone}`}>
          {raw}
        </span>
      );
    }
    cursor = idx + raw.length;
  }

  if (cursor < text.length) {
    out.push(<React.Fragment key={`${keyPrefix}-e-${k++}`}>{text.slice(cursor)}</React.Fragment>);
  }
  return out.length > 0 ? out : [text];
}

export const SwarmMarkdownBody: React.FC<{
  body: string;
  onClickSeqRef?: (seq: number) => void;
}> = ({ body, onClickSeqRef }) => {
  const blocks = useMemo(() => {
    const src = (body || "").replace(/\r\n/g, "\n");
    const lines = src.split("\n");
    const result: Array<
      | { kind: "code"; lang: string; text: string }
      | { kind: "heading"; level: number; text: string }
      | { kind: "list"; items: string[] }
      | { kind: "para"; lines: string[] }
    > = [];

    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const fenceMatch = line.match(/^```(\S*)\s*$/);
      if (fenceMatch) {
        const lang = fenceMatch[1] || "";
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !lines[i].startsWith("```")) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        result.push({ kind: "code", lang, text: codeLines.join("\n") });
        continue;
      }

      if (!line.trim()) {
        i++;
        continue;
      }

      const hMatch = line.match(/^(#{1,3})\s+(.+)$/);
      if (hMatch) {
        result.push({ kind: "heading", level: hMatch[1].length, text: hMatch[2].trim() });
        i++;
        continue;
      }

      if (/^\s*([-*•]|\d+\.)\s+/.test(line)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*([-*•]|\d+\.)\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*([-*•]|\d+\.)\s+/, "").trim());
          i++;
        }
        result.push({ kind: "list", items });
        continue;
      }

      const paraLines: string[] = [];
      while (
        i < lines.length &&
        lines[i].trim() !== "" &&
        !lines[i].startsWith("```") &&
        !/^#{1,3}\s+/.test(lines[i]) &&
        !/^\s*([-*•]|\d+\.)\s+/.test(lines[i])
      ) {
        paraLines.push(lines[i]);
        i++;
      }
      result.push({ kind: "para", lines: paraLines });
    }
    return result;
  }, [body]);

  if (blocks.length === 0) return null;

  return (
    <div className="ade-sb-md">
      {blocks.map((blk, idx) => {
        if (blk.kind === "code") {
          return (
            <pre key={idx} className="ade-sb-code-block mono" tabIndex={0} role="region">
              <code>{blk.text}</code>
            </pre>
          );
        }
        if (blk.kind === "heading") {
          return (
            <div key={idx} className={`ade-sb-md-heading is-h${blk.level}`}>
              {renderInlineTokens(blk.text, `h-${idx}`, onClickSeqRef)}
            </div>
          );
        }
        if (blk.kind === "list") {
          return (
            <ul key={idx} className="ade-sb-md-list">
              {blk.items.map((item, j) => (
                <li key={j}>{renderInlineTokens(item, `li-${idx}-${j}`, onClickSeqRef)}</li>
              ))}
            </ul>
          );
        }
        return (
          <p key={idx} className="ade-sb-md-p">
            {blk.lines.map((ln, j) => (
              <React.Fragment key={j}>
                {j > 0 && <br />}
                {renderInlineTokens(ln, `p-${idx}-${j}`, onClickSeqRef)}
              </React.Fragment>
            ))}
          </p>
        );
      })}
    </div>
  );
};

// ============================================================================
// Precision Hex Geometry, Perimeter Progress Tip & Dynamic Cluster Math
// ============================================================================

const SQRT3 = Math.sqrt(3);
const HEX_R = 92; // spacious double-bezel flat-top hexagon for 1–3 precision medallions
const HEX_INNER_R = HEX_R - 7.5;
const HEX_GAP = 10;
const HEX_D = SQRT3 * HEX_R + HEX_GAP;

function flatTopHexVertices(cx: number, cy: number, r: number): Array<[number, number]> {
  const halfR = r / 2;
  const h = (r * SQRT3) / 2;
  return [
    [cx - halfR, cy - h], // 0: top-left
    [cx + halfR, cy - h], // 1: top-right
    [cx + r, cy], // 2: right
    [cx + halfR, cy + h], // 3: bottom-right
    [cx - halfR, cy + h], // 4: bottom-left
    [cx - r, cy], // 5: left
  ];
}

/**
 * Clockwise flat-top hexagon path starting at TOP-LEFT vertex so `strokeDasharray`
 * progresses cleanly along top -> top-right -> bottom-right -> bottom -> bottom-left -> top-left.
 */
function flatTopHexPathClockwise(cx: number, cy: number, r: number): string {
  const pts = flatTopHexVertices(cx, cy, r);
  return (
    pts
      .map(([px, py], i) => `${i === 0 ? "M" : "L"} ${px.toFixed(1)} ${py.toFixed(1)}`)
      .join(" ") + " Z"
  );
}

/** Exact (x, y) point along the clockwise perimeter at percentage `pct` (0..100) for the glowing progress tip bead */
function hexPerimeterPointAtPct(
  cx: number,
  cy: number,
  r: number,
  pct: number
): { x: number; y: number } {
  const pts = flatTopHexVertices(cx, cy, r);
  const clamped = Math.max(0, Math.min(100, pct));
  const t = (clamped / 100) * 6;
  const seg = Math.min(5, Math.floor(t));
  const u = t - seg;
  const [x1, y1] = pts[seg];
  const [x2, y2] = pts[(seg + 1) % 6];
  return {
    x: x1 + (x2 - x1) * u,
    y: y1 + (y2 - y1) * u,
  };
}

/** 6 subtle inward radial calibration ticks at the midpoints of each flat-top hex face */
function hexCalibrationTicks(
  cx: number,
  cy: number,
  r: number
): Array<{ x1: number; y1: number; x2: number; y2: number }> {
  const pts = flatTopHexVertices(cx, cy, r);
  return pts.map(([ax, ay], i) => {
    const [bx, by] = pts[(i + 1) % 6];
    const mx = (ax + bx) / 2;
    const my = (ay + by) / 2;
    const dx = cx - mx;
    const dy = cy - my;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    return {
      x1: mx + ux * 1.5,
      y1: my + uy * 1.5,
      x2: mx + ux * 5.8,
      y2: my + uy * 5.8,
    };
  });
}

const RING1_SLOTS: Record<string, [number, number]> = {
  top: [0, -HEX_D],
  topRight: [(HEX_D * SQRT3) / 2, -HEX_D / 2],
  bottomRight: [(HEX_D * SQRT3) / 2, HEX_D / 2],
  bottom: [0, HEX_D],
  bottomLeft: [(-HEX_D * SQRT3) / 2, HEX_D / 2],
  topLeft: [(-HEX_D * SQRT3) / 2, -HEX_D / 2],
};

const RING2_SLOTS: Array<[number, number]> = [
  [0, -2 * HEX_D],
  [HEX_D * SQRT3, -HEX_D],
  [HEX_D * SQRT3, 0],
  [HEX_D * SQRT3, HEX_D],
  [0, 2 * HEX_D],
  [-HEX_D * SQRT3, HEX_D],
  [-HEX_D * SQRT3, 0],
  [-HEX_D * SQRT3, -HEX_D],
  [(HEX_D * SQRT3) / 2, -1.5 * HEX_D],
  [(-HEX_D * SQRT3) / 2, -1.5 * HEX_D],
];

function computeOrganicClusterPositions(count: number): Array<[number, number]> {
  if (count <= 0) return [];
  if (count === 1) return [RING1_SLOTS.top];
  if (count === 2) return [RING1_SLOTS.topLeft, RING1_SLOTS.topRight];
  if (count === 3) return [RING1_SLOTS.top, RING1_SLOTS.bottomRight, RING1_SLOTS.bottomLeft];
  if (count === 4) {
    return [
      RING1_SLOTS.topLeft,
      RING1_SLOTS.topRight,
      RING1_SLOTS.bottomRight,
      RING1_SLOTS.bottomLeft,
    ];
  }
  if (count === 5) {
    return [
      RING1_SLOTS.top,
      RING1_SLOTS.topRight,
      RING1_SLOTS.bottomRight,
      RING1_SLOTS.bottomLeft,
      RING1_SLOTS.topLeft,
    ];
  }
  const base = [
    RING1_SLOTS.top,
    RING1_SLOTS.topRight,
    RING1_SLOTS.bottomRight,
    RING1_SLOTS.bottom,
    RING1_SLOTS.bottomLeft,
    RING1_SLOTS.topLeft,
  ];
  if (count <= 6) return base.slice(0, count);
  return [...base, ...RING2_SLOTS.slice(0, count - 6)];
}

function computeQuadraticArc(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  insetStart: number,
  insetEnd: number,
  bendSign = 1,
  bendRatio = 0.2
): { d: string; endX: number; endY: number; midX: number; midY: number } {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const dist = Math.hypot(dx, dy) || 1;
  const ux = dx / dist;
  const uy = dy / dist;

  const sx = x1 + ux * Math.min(insetStart, dist * 0.32);
  const sy = y1 + uy * Math.min(insetStart, dist * 0.32);
  const ex = x2 - ux * Math.min(insetEnd, dist * 0.32);
  const ey = y2 - uy * Math.min(insetEnd, dist * 0.32);

  const nx = -uy * bendSign;
  const ny = ux * bendSign;
  const bend = Math.min(80, dist * bendRatio);
  const cx = (sx + ex) / 2 + nx * bend;
  const cy = (sy + ey) / 2 + ny * bend;

  const midX = 0.25 * sx + 0.5 * cx + 0.25 * ex;
  const midY = 0.25 * sy + 0.5 * cy + 0.25 * ey;

  return {
    d: `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`,
    endX: ex,
    endY: ey,
    midX,
    midY,
  };
}

function resolveArcBend(
  src: { cx: number; cy: number; isCoordinator: boolean },
  dst: { cx: number; cy: number; isCoordinator: boolean },
  fallbackSign: number
): { bendSign: number; bendRatio: number } {
  if (src.isCoordinator || dst.isCoordinator) {
    return { bendSign: fallbackSign, bendRatio: 0.18 };
  }
  const dx = dst.cx - src.cx;
  const dy = dst.cy - src.cy;
  const dist = Math.hypot(dx, dy) || 1;
  if (dist < 108) {
    return { bendSign: -1, bendRatio: 0.28 };
  }
  const ux = dx / dist;
  const uy = dy / dist;
  const mx = (src.cx + dst.cx) / 2;
  const my = (src.cy + dst.cy) / 2;
  if (Math.hypot(mx, my) < 12) {
    return { bendSign: fallbackSign, bendRatio: 0.44 };
  }
  const dot = -uy * mx + ux * my;
  return {
    bendSign: dot >= 0 ? 1 : -1,
    bendRatio: 0.28,
  };
}

function deriveMessageIntent(
  msg: SwarmBoardMessage | null,
  targetId: string
): { label: string; tone: "sent" | "warn" | "ok" | "coord" } {
  if (!msg) return { label: "交接", tone: "sent" };
  if (msg.kind === "system" || msg.author === "system") return { label: "熔断", tone: "warn" };
  if (msg.kind === "human" || msg.author === "human") return { label: "人工", tone: "sent" };
  if (msg.kind === "verdict") return { label: "验收", tone: "ok" };
  if (msg.kind === "brief") return { label: "派工", tone: "coord" };
  const t = targetId.toLowerCase();
  if (t === "coordinator") return { label: "汇报", tone: "ok" };
  if (t.includes("verif") || t.includes("review") || t.includes("qa")) {
    return { label: "提审", tone: "sent" };
  }
  return { label: "交接", tone: "sent" };
}

function truncateLabel(text: string, maxLen: number): string {
  const clean = (text || "").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

export function memberRoleDisplay(m: SwarmBoardMember): string {
  const r = (m.role || "").trim();
  if (!r) return m.member_name;
  const lower = r.toLowerCase();
  const map: Record<string, string> = {
    backend: "后端施工",
    frontend: "前端施工",
    verifier: "独立验证",
    reviewer: "只读审阅",
    planner: "架构规划",
    coder: "编码实现",
    researcher: "检索调研",
    worker: "并行施工",
  };
  return map[lower] || r;
}

function roleShortDisplay(roleKey: string, label?: string): string {
  if (label && label.trim()) return label.trim();
  const map: Record<string, string> = {
    planner: "架构规划",
    researcher: "检索调研",
    coder: "编码实现",
    builder: "编码实现",
    backend: "后端施工",
    frontend: "前端施工",
    reviewer: "独立审阅",
    verifier: "独立验证",
    worker: "并行施工",
  };
  return map[roleKey.toLowerCase()] || roleKey;
}

function clusterGroupDisplay(rawGroup: string): string {
  const clean = rawGroup.trim();
  const map: Record<string, string> = {
    build: "并行施工组",
    impl: "核心实现组",
    implementation: "核心实现组",
    qa: "质量验收组",
    verify: "独立验证组",
    frontend: "前端界面组",
    backend: "后端内核组",
    docs: "文档沉淀组",
    other: "其他任务",
  };
  return map[clean.toLowerCase()] || clean;
}

function formatClockHHMM(iso?: string): string {
  if (!iso) return "--:--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 16) || "--:--";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function formatOffsetDelta(firstIso?: string, curIso?: string): string {
  if (!firstIso || !curIso) return "+0s";
  const t0 = Date.parse(firstIso);
  const t1 = Date.parse(curIso);
  if (!Number.isFinite(t0) || !Number.isFinite(t1)) return "+0s";
  const sec = Math.max(0, Math.floor((t1 - t0) / 1000));
  if (sec < 60) return `+${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `+${mins}m ${rem}s`;
}

function memberDotClass(state: string): string {
  if (state === "working" || state === "spawning" || state === "running") return "is-working";
  if (state === "paused") return "is-warn";
  if (state === "quarantined" || state === "pruned" || state === "failed") return "is-danger";
  if (state === "done" || state === "completed") return "is-ok";
  return "is-idle";
}

function authorDisplayName(author: string): string {
  if (author === "human") return "人工干预";
  if (author === "system") return "系统护栏";
  return author;
}

export interface EmergedMemberFrame {
  member: SwarmBoardMember;
  globalIdx: number;
  tone: BeeTone;
  postedCount: number;
  lastPostedSeq: number;
  pendingFrom: string | null;
  doneAtFrame: boolean;
  workingAtFrame: boolean;
}

export interface WorkCluster {
  id: string;
  title: string;
  members: EmergedMemberFrame[];
  doneCount: number;
  totalCount: number;
  progressPct: number;
  hasWorking: boolean;
  hasWarn: boolean;
  hasDanger: boolean;
  latestSummary: string;
}

export function deriveBoardClustersAtFrame(
  snapshot: SwarmBoardSnapshot,
  upToIdx: number
): {
  emerged: EmergedMemberFrame[];
  clusters: WorkCluster[];
  totalDone: number;
  totalEmerged: number;
  coordPct: number;
} {
  const members = snapshot.members || [];
  const messages = snapshot.messages || [];
  const isLatestFrame = messages.length === 0 || upToIdx >= messages.length - 1;
  const visible = messages.length > 0 ? messages.slice(0, upToIdx + 1) : [];

  const memberLookup = new Map<string, { member: SwarmBoardMember; idx: number }>();
  members.forEach((m, idx) => memberLookup.set(m.member_name, { member: m, idx }));

  const emergedOrder: string[] = [];
  const emergedSet = new Set<string>();
  const postedCounts = new Map<string, number>();
  const lastPostedSeqs = new Map<string, number>();
  const lastMentionedBy = new Map<string, { seq: number; from: string }>();
  const lastBodyByAuthor = new Map<string, string>();

  const registerEmerged = (name: string) => {
    if (memberLookup.has(name) && !emergedSet.has(name)) {
      emergedSet.add(name);
      emergedOrder.push(name);
    }
  };

  for (const msg of visible) {
    const authorNorm = (msg.author || "").trim().replace(/^@/, "").toLowerCase();
    const authorId = memberLookup.has(authorNorm) ? authorNorm : "coordinator";
    if (memberLookup.has(authorNorm)) {
      registerEmerged(authorNorm);
      postedCounts.set(authorNorm, (postedCounts.get(authorNorm) || 0) + 1);
      lastPostedSeqs.set(authorNorm, msg.seq);
      if (msg.body) lastBodyByAuthor.set(authorNorm, msg.body);
    }

    const mts =
      msg.mentions && msg.mentions.length > 0
        ? msg.mentions
        : extractBoardMentions(msg.body || "");
    for (const rawM of mts) {
      const clean = rawM.toLowerCase();
      if (clean === "all") {
        for (const m of members) {
          if (m.member_name !== authorId) {
            registerEmerged(m.member_name);
            lastMentionedBy.set(m.member_name, { seq: msg.seq, from: authorId });
          }
        }
      } else if (memberLookup.has(clean)) {
        registerEmerged(clean);
        if (clean !== authorId) {
          lastMentionedBy.set(clean, { seq: msg.seq, from: authorId });
        }
      }
    }
  }

  const emerged: EmergedMemberFrame[] = emergedOrder.map((name) => {
    const entry = memberLookup.get(name)!;
    const m = entry.member;
    const posted = postedCounts.get(name) || 0;
    const lastPosted = lastPostedSeqs.get(name) || 0;
    const mentionInfo = lastMentionedBy.get(name);
    const pendingFrom =
      mentionInfo && mentionInfo.seq > lastPosted && m.state !== "pruned"
        ? mentionInfo.from
        : null;
    const doneAtFrame = isLatestFrame
      ? m.state === "done" ||
        snapshot.closed ||
        (posted > 0 && !pendingFrom && m.state === "waiting")
      : posted > 0 && !pendingFrom;
    const workingAtFrame = isLatestFrame
      ? m.state === "working" || m.state === "spawning"
      : Boolean(pendingFrom);

    return {
      member: m,
      globalIdx: entry.idx,
      tone: getMemberBeeTone(m.member_name, m.role, entry.idx),
      postedCount: posted,
      lastPostedSeq: lastPosted,
      pendingFrom,
      doneAtFrame,
      workingAtFrame,
    };
  });

  const roleCounts = new Map<string, number>();
  for (const em of emerged) {
    const rk = (em.member.role || "").trim().toLowerCase();
    if (rk) roleCounts.set(rk, (roleCounts.get(rk) || 0) + 1);
  }

  const clusterOrder: string[] = [];
  const clusterMap = new Map<string, { title: string; items: EmergedMemberFrame[] }>();

  for (const em of emerged) {
    const rawGroup = (em.member.group || "").trim();
    const roleLower = (em.member.role || "").trim().toLowerCase();
    let cid: string;
    let ctitle: string;
    if (rawGroup) {
      cid = `group:${rawGroup.toLowerCase()}`;
      ctitle = clusterGroupDisplay(rawGroup);
    } else if (roleLower && (roleCounts.get(roleLower) || 0) > 1) {
      cid = `role:${roleLower}`;
      ctitle = memberRoleDisplay(em.member);
    } else {
      cid = `member:${em.member.member_name}`;
      ctitle = memberRoleDisplay(em.member);
    }
    const existing = clusterMap.get(cid);
    if (existing) {
      existing.items.push(em);
    } else {
      clusterOrder.push(cid);
      clusterMap.set(cid, { title: ctitle, items: [em] });
    }
  }

  const clusters: WorkCluster[] = clusterOrder.map((cid) => {
    const c = clusterMap.get(cid)!;
    const doneCount = c.items.filter((x) => x.doneAtFrame).length;
    const totalCount = c.items.length;
    const progressPct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;
    const latestFromCluster = [...c.items]
      .sort((a, b) => b.lastPostedSeq - a.lastPostedSeq)
      .map((x) => lastBodyByAuthor.get(x.member.member_name) || x.member.last_summary)
      .find(Boolean);

    return {
      id: cid,
      title: c.title,
      members: c.items,
      doneCount,
      totalCount,
      progressPct,
      hasWorking: c.items.some((x) => x.workingAtFrame),
      hasWarn: c.items.some((x) => x.member.state === "paused"),
      hasDanger: c.items.some(
        (x) => x.member.state === "quarantined" || x.member.state === "pruned"
      ),
      latestSummary: (latestFromCluster || "").replace(/\s+/g, " ").trim().slice(0, 140),
    };
  });

  const totalEmerged = emerged.length;
  const totalDone = emerged.filter((x) => x.doneAtFrame).length;
  const coordPct = totalEmerged > 0 ? Math.round((totalDone / totalEmerged) * 100) : 0;

  return { emerged, clusters, totalDone, totalEmerged, coordPct };
}

// ============================================================================
// Mode-Native Architectural Schematics (All 5 Orchestration Modes!)
// ============================================================================

/** Helper: compute live status of a role key from active thread delegations */
function roleDelegationStatus(
  roleKey: string,
  delegations: DelegationItem[]
): "running" | "completed" | "failed" | "idle" {
  const rk = roleKey.toLowerCase();
  const matching = delegations.filter(
    (d) => String(d.role || "").replace(/^@+/, "").toLowerCase() === rk
  );
  if (matching.length === 0) return "idle";
  if (matching.some((d) => d.status === "running")) return "running";
  if (matching.some((d) => d.status === "completed")) return "completed";
  if (matching.some((d) => d.status === "failed" || d.status === "stopped")) return "failed";
  return "idle";
}

/** Tiny inline corner registration marks for double-bezel chambers */
const ChamberCorners: React.FC<{ x: number; y: number; w: number; h: number }> = ({
  x,
  y,
  w,
  h,
}) => (
  <g className="ade-sb-arch-corners" pointerEvents="none">
    <path d={`M ${x + 3} ${y + 8} V ${y + 3} H ${x + 8}`} />
    <path d={`M ${x + w - 8} ${y + 3} H ${x + w - 3} V ${y + 8}`} />
    <path d={`M ${x + 3} ${y + h - 8} V ${y + h - 3} H ${x + 8}`} />
    <path d={`M ${x + w - 8} ${y + h - 3} H ${x + w - 3} V ${y + h - 8}`} />
  </g>
);

const ModeArchitectureSvg: React.FC<{
  mode: string;
  profile?: OrchestratorProfile | null;
  snapshot?: SwarmBoardSnapshot | null;
  emerged?: EmergedMemberFrame[];
  delegations?: DelegationItem[];
  activeArcs?: Array<{ from: string; to: string; kind: "sent" | "warn" }>;
  highlightedRole?: string | null;
  onHoverRole?: (roleKey: string | null) => void;
  onSelectRole?: (roleKey: string) => void;
  compact?: boolean;
  onSelectMember?: (memberName: string) => void;
}> = ({
  mode,
  profile,
  snapshot,
  emerged = [],
  delegations = [],
  activeArcs = [],
  highlightedRole = null,
  onHoverRole,
  onSelectRole,
  compact = false,
  onSelectMember,
}) => {
  const uid = `arch-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const allowMotion = useAllowMotion();
  const normMode = (mode || "swarm_board").toLowerCase();
  const roleEntries = Object.entries(profile?.roles || {});

  const renderSharedDefs = () => (
    <defs>
      <pattern id={`${uid}-grid`} width="14" height="14" patternUnits="userSpaceOnUse">
        <circle cx="7" cy="7" r="0.65" className="ade-sb-bp-dot" />
      </pattern>
      <marker
        id={`${uid}-arr-sent`}
        viewBox="0 0 8 8"
        refX="6.5"
        refY="4"
        markerWidth="5.5"
        markerHeight="5.5"
        orient="auto-start-reverse"
      >
        <path d="M 1 1.2 L 7 4 L 1 6.8 L 2.4 4 Z" className="ade-sb-arc-marker-sent" />
      </marker>
      <marker
        id={`${uid}-arr-warn`}
        viewBox="0 0 8 8"
        refX="6.5"
        refY="4"
        markerWidth="5.5"
        markerHeight="5.5"
        orient="auto-start-reverse"
      >
        <path d="M 1 1.2 L 7 4 L 1 6.8 L 2.4 4 Z" className="ade-sb-arc-marker-warn" />
      </marker>
      <marker
        id={`${uid}-arr-ok`}
        viewBox="0 0 8 8"
        refX="6.5"
        refY="4"
        markerWidth="5.5"
        markerHeight="5.5"
        orient="auto-start-reverse"
      >
        <path d="M 1 1.2 L 7 4 L 1 6.8 L 2.4 4 Z" className="ade-sb-arc-marker-ok" />
      </marker>
      <marker
        id={`${uid}-arr-muted`}
        viewBox="0 0 8 8"
        refX="6.5"
        refY="4"
        markerWidth="5"
        markerHeight="5"
        orient="auto-start-reverse"
      >
        <path d="M 1 1.4 L 6.8 4 L 1 6.6 L 2.3 4 Z" className="ade-sb-arc-marker-muted" />
      </marker>
    </defs>
  );

  // 1. Heterogeneous SwarmBoard: Coordinator Core + Shared Bus + Engine Swimlane Chambers
  if (normMode === "swarm_board") {
    const list: Array<{
      name: string;
      role: string;
      provider: string;
      model: string;
      writable: boolean;
      branch?: string | null;
      state: string;
      tone: BeeTone;
    }> =
      emerged.length > 0
        ? emerged.map((e) => ({
            name: e.member.member_name,
            role: e.member.role,
            provider: e.member.provider_id,
            model: formatModelChipLabel(e.member.model),
            writable: e.member.supervision_mode === "dev",
            branch: e.member.worktree_branch,
            state: e.member.state,
            tone: e.tone,
          }))
        : snapshot && snapshot.members.length > 0
          ? snapshot.members.map((m, idx) => ({
              name: m.member_name,
              role: m.role,
              provider: m.provider_id,
              model: formatModelChipLabel(m.model),
              writable: m.supervision_mode === "dev",
              branch: m.worktree_branch,
              state: m.state,
              tone: getMemberBeeTone(m.member_name, m.role, idx),
            }))
          : roleEntries.map(([rname, rcfg], idx) => ({
              name: rname,
              role: rcfg.label || rname,
              provider: rcfg.provider_id,
              model: formatModelChipLabel(rcfg.model || ""),
              writable: rcfg.supervision_mode === "dev",
              branch: null,
              state: "waiting",
              tone: getMemberBeeTone(rname, rname, idx),
            }));

    const laneMap = new Map<string, typeof list>();
    for (const item of list) {
      const pid = item.provider || "default-acp";
      const arr = laneMap.get(pid);
      if (arr) arr.push(item);
      else laneMap.set(pid, [item]);
    }
    const lanes = Array.from(laneMap.entries());
    const laneW = 174;
    const laneGap = 16;
    const totalW = Math.max(
      420,
      lanes.length * laneW + Math.max(0, lanes.length - 1) * laneGap + 36
    );
    const maxItems = Math.max(1, ...lanes.map(([, items]) => items.length));
    const totalH = 128 + maxItems * 58;

    const nodeAnchors = new Map<string, { x: number; y: number }>();
    nodeAnchors.set("coordinator", { x: totalW / 2, y: 40 });

    const startX =
      (totalW - (lanes.length * laneW + Math.max(0, lanes.length - 1) * laneGap)) / 2;

    return (
      <svg
        className={`ade-sb-svg ade-sb-arch-svg ${compact ? "is-compact" : ""}`}
        data-testid={compact ? "overview-arch-svg" : "swarm-arch-svg"}
        viewBox={`0 0 ${totalW} ${totalH}`}
        role="img"
        aria-label="异构多引擎协作架构图"
      >
        {renderSharedDefs()}
        <rect x={0} y={0} width={totalW} height={totalH} rx={10} fill={`url(#${uid}-grid)`} />

        {/* Double-Bezel Top Shared SwarmBoard + PrivacyGate Bus */}
        <g>
          <rect x={16} y={12} width={totalW - 32} height={48} rx={11} className="ade-sb-arch-bus" />
          <rect
            x={20}
            y={16}
            width={totalW - 40}
            height={40}
            rx={8}
            className="ade-sb-arch-inner-bezel"
          />
          <ChamberCorners x={16} y={12} w={totalW - 32} h={48} />
          <SvgAgentMedallion x={42} y={36} size={24} variant="queen" tone="amber" />
          <text x={62} y={32} className="ade-sb-arch-title">
            Coordinator · 共享留言板总线
          </text>
          <text x={62} y={46} className="ade-sb-arch-sub mono">
            @mention 休眠唤醒 · PrivacyGate 脱敏 · Worktree 隔离
          </text>
          <g transform={`translate(${totalW - 86}, 28)`}>
            <rect x={0} y={0} width={60} height={17} rx={8.5} className="ade-sb-arch-pill is-accent" />
            <text x={30} y={11.5} textAnchor="middle" className="ade-sb-arch-pill-txt mono is-accent">
              {lanes.length} 引擎域
            </text>
          </g>
        </g>

        {/* Smooth Cubic Bezier Bus Drop Lines & Heterogeneous Provider Chambers */}
        {lanes.map(([pid, items], lIdx) => {
          const lx = startX + lIdx * (laneW + laneGap);
          const ly = 88;
          const lh = 30 + items.length * 56;
          const laneCx = lx + laneW / 2;
          const busX = totalW / 2;
          const wirePath = `M ${busX} 60 C ${busX} 74, ${laneCx} 72, ${laneCx} ${ly}`;
          return (
            <g key={pid}>
              <path d={wirePath} className="ade-sb-arch-conduit-glow" />
              <path
                d={wirePath}
                className="ade-sb-arch-conduit"
                markerEnd={`url(#${uid}-arr-muted)`}
              />
              <rect x={lx} y={ly} width={laneW} height={lh} rx={11} className="ade-sb-arch-lane" />
              <rect
                x={lx + 4}
                y={ly + 4}
                width={laneW - 8}
                height={lh - 8}
                rx={8}
                className="ade-sb-arch-inner-bezel"
              />
              <text x={lx + 12} y={ly + 19} className="ade-sb-arch-lane-label mono">
                {truncateLabel(pid, 18)}
              </text>
              <text
                x={lx + laneW - 12}
                y={ly + 19}
                textAnchor="end"
                className="ade-sb-arch-lane-count mono"
              >
                {items.length} 单元
              </text>

              {items.map((item, iIdx) => {
                const ny = ly + 28 + iIdx * 54;
                const nx = lx + 9;
                const nw = laneW - 18;
                const isHl =
                  highlightedRole !== null &&
                  (highlightedRole.toLowerCase() === item.name.toLowerCase() ||
                    highlightedRole.toLowerCase() === item.role.toLowerCase());
                const isDim = highlightedRole !== null && !isHl;
                nodeAnchors.set(item.name, { x: lx + laneW / 2, y: ny + 23 });
                return (
                  <g
                    key={item.name}
                    className={`ade-sb-arch-node ${isHl ? "is-highlighted" : ""} ${
                      isDim ? "is-dimmed" : ""
                    }`}
                    data-testid={`arch-role-node-${item.name}`}
                    role={onSelectMember || onSelectRole ? "button" : undefined}
                    onMouseEnter={() => onHoverRole?.(item.name)}
                    onMouseLeave={() => onHoverRole?.(null)}
                    onClick={() => {
                      onSelectMember?.(item.name);
                      onSelectRole?.(item.name);
                    }}
                  >
                    <rect
                      x={nx}
                      y={ny}
                      width={nw}
                      height={46}
                      rx={8}
                      className={`ade-sb-arch-card ${item.writable ? "is-writer" : "is-reader"}`}
                    />
                    <SvgAgentMedallion
                      x={nx + 19}
                      y={ny + 23}
                      size={22}
                      variant="worker"
                      tone={item.tone}
                      role={item.role}
                      name={item.name}
                    />
                    <text x={nx + 36} y={ny + 19} className="ade-sb-arch-node-name mono">
                      @{truncateLabel(item.name, 13)}
                    </text>
                    <text x={nx + 36} y={ny + 34} className="ade-sb-arch-node-meta mono">
                      {item.branch
                        ? "隔离 WT"
                        : item.writable
                          ? "可写 · dev"
                          : "只读 · 盾牌"}
                      {item.model ? ` · ${truncateLabel(item.model, 8)}` : ""}
                    </text>
                    <circle
                      cx={nx + nw - 11}
                      cy={ny + 14}
                      r={3.2}
                      className={`ade-sb-svg-dot ${memberDotClass(item.state)}`}
                    />
                  </g>
                );
              })}
            </g>
          );
        })}

        {/* Active Message Flow Overlay */}
        {activeArcs.map((arc, idx) => {
          const s = nodeAnchors.get(arc.from);
          const d = nodeAnchors.get(arc.to);
          if (!s || !d) return null;
          const geom = computeQuadraticArc(
            s.x,
            s.y,
            d.x,
            d.y,
            14,
            14,
            idx % 2 === 0 ? 1 : -1,
            0.22
          );
          return (
            <g key={`${arc.from}-${arc.to}-${idx}`} pointerEvents="none">
              <path
                d={geom.d}
                className={`ade-sb-arc-glow ${arc.kind === "warn" ? "is-warn" : "is-sent"}`}
              />
              <path
                d={geom.d}
                className={`ade-sb-arc-path ${arc.kind === "warn" ? "is-warn" : "is-sent"}`}
                markerEnd={
                  arc.kind === "warn" ? `url(#${uid}-arr-warn)` : `url(#${uid}-arr-sent)`
                }
              />
              {allowMotion && arc.kind !== "warn" && (
                <circle r="2.6" className="ade-sb-arc-photon">
                  <animateMotion dur="1.7s" repeatCount="indefinite" path={geom.d} />
                </circle>
              )}
            </g>
          );
        })}
      </svg>
    );
  }

  // 2. Builder-Reviewer: Twin Adversarial Chambers + Central L2 Gate Diamond Checkpoint
  if (normMode === "builder_reviewer") {
    const coder = profile?.roles?.coder || profile?.roles?.builder;
    const reviewer = profile?.roles?.reviewer || profile?.roles?.verifier;
    const coderKey = profile?.roles?.coder ? "coder" : "builder";
    const reviewerKey = profile?.roles?.reviewer ? "reviewer" : "verifier";
    const coderStatus = roleDelegationStatus(coderKey, delegations);
    const reviewerStatus = roleDelegationStatus(reviewerKey, delegations);
    const coderHl = highlightedRole === coderKey;
    const reviewerHl = highlightedRole === reviewerKey;
    const coderDim = highlightedRole !== null && !coderHl;
    const reviewerDim = highlightedRole !== null && !reviewerHl;

    const topPath = "M 176 74 C 206 34, 254 34, 284 74";
    const bottomPath = "M 284 128 C 254 168, 206 168, 176 128";

    return (
      <svg
        className={`ade-sb-svg ade-sb-arch-svg ${compact ? "is-compact" : ""}`}
        data-testid={compact ? "overview-arch-svg" : "swarm-arch-svg"}
        viewBox="0 0 460 206"
        role="img"
        aria-label="写审分离双舱验证架构图"
      >
        {renderSharedDefs()}
        <rect x={0} y={0} width={460} height={206} rx={10} fill={`url(#${uid}-grid)`} />

        {/* Upper Conduit: Builder -> L2 -> Reviewer (Submit Diff) */}
        <g className={reviewerDim && coderDim ? "is-dimmed" : ""}>
          <path
            d={topPath}
            className={`ade-sb-arc-glow ${coderHl ? "is-active" : "is-sent"}`}
          />
          <path
            d={topPath}
            className="ade-sb-arc-path is-sent"
            markerEnd={`url(#${uid}-arr-sent)`}
          />
          {allowMotion && (
            <circle r="2.6" className="ade-sb-arc-photon">
              <animateMotion dur="2.1s" repeatCount="indefinite" path={topPath} />
            </circle>
          )}
          <g transform="translate(230, 32)">
            <rect x={-52} y={-10} width={104} height={20} rx={10} className="ade-sb-arch-pill is-accent" />
            <text textAnchor="middle" y={3.5} className="ade-sb-arch-pill-txt is-accent">
              提交 Diff 变更 →
            </text>
          </g>
        </g>

        {/* Lower Conduit: Reviewer -> L2 -> Builder (Reject Fix / Approve Merge) */}
        <g className={reviewerDim && coderDim ? "is-dimmed" : ""}>
          <path d={bottomPath} className="ade-sb-arc-glow is-warn" />
          <path
            d={bottomPath}
            className="ade-sb-arc-path is-warn"
            markerEnd={`url(#${uid}-arr-warn)`}
          />
          <g transform="translate(230, 174)">
            <rect x={-64} y={-10} width={128} height={20} rx={10} className="ade-sb-arch-pill is-warn" />
            <text textAnchor="middle" y={3.5} className="ade-sb-arch-pill-txt is-warn">
              ← 驳回修复 / 放行合入
            </text>
          </g>
        </g>

        {/* Central L2 Gate / Verification Diamond Checkpoint */}
        <g transform="translate(230, 101)" className="ade-sb-arch-checkpoint">
          <polygon points="0,-24 24,0 0,24 -24,0" className="ade-sb-arch-diamond-outer" />
          <polygon points="0,-18 18,0 0,18 -18,0" className="ade-sb-arch-diamond-inner" />
          <text textAnchor="middle" y={-2} className="ade-sb-arch-diamond-top mono">
            L2
          </text>
          <text textAnchor="middle" y={9} className="ade-sb-arch-diamond-sub">
            门禁
          </text>
        </g>

        {/* Left Chamber: Builder Construction Pod */}
        <g
          className={`ade-sb-arch-node ${coderHl ? "is-highlighted" : ""} ${
            coderDim ? "is-dimmed" : ""
          }`}
          data-testid={`arch-role-node-${coderKey}`}
          role="button"
          tabIndex={0}
          onMouseEnter={() => onHoverRole?.(coderKey)}
          onMouseLeave={() => onHoverRole?.(null)}
          onClick={() => onSelectRole?.(coderKey)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onSelectRole?.(coderKey);
            }
          }}
        >
          <rect
            x={14}
            y={46}
            width={162}
            height={110}
            rx={12}
            className={`ade-sb-arch-card is-writer ${
              coderStatus === "running" ? "is-live-running" : ""
            }`}
          />
          <rect x={19} y={51} width={152} height={100} rx={9} className="ade-sb-arch-inner-bezel" />
          <ChamberCorners x={14} y={46} w={162} h={110} />
          <SvgAgentMedallion
            x={40}
            y={74}
            size={26}
            variant="worker"
            tone="amber"
            role="coder"
            name={coderKey}
          />
          <circle
            cx={162}
            cy={62}
            r={3.5}
            className={`ade-sb-svg-dot ${memberDotClass(coderStatus)}`}
          />
          <text x={59} y={70} className="ade-sb-arch-title">
            Builder 施工舱
          </text>
          <text x={59} y={84} className="ade-sb-arch-node-meta mono">
            @{coderKey}
          </text>
          <text x={28} y={108} className="ade-sb-arch-sub mono">
            {truncateLabel(coder?.provider_id || "dsh-acp", 18)}
            {coder?.model ? ` · ${truncateLabel(formatModelChipLabel(coder.model), 10)}` : ""}
          </text>
          <g transform="translate(26, 121)">
            <rect x={0} y={0} width={136} height={20} rx={6} className="ade-sb-arch-pill is-writer" />
            <text x={68} y={13} textAnchor="middle" className="ade-sb-arch-pill-txt mono is-writer">
              dev · 隔离 Worktree
            </text>
          </g>
        </g>

        {/* Right Chamber: Reviewer Read-Only Audit Pod */}
        <g
          className={`ade-sb-arch-node ${reviewerHl ? "is-highlighted" : ""} ${
            reviewerDim ? "is-dimmed" : ""
          }`}
          data-testid={`arch-role-node-${reviewerKey}`}
          role="button"
          tabIndex={0}
          onMouseEnter={() => onHoverRole?.(reviewerKey)}
          onMouseLeave={() => onHoverRole?.(null)}
          onClick={() => onSelectRole?.(reviewerKey)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onSelectRole?.(reviewerKey);
            }
          }}
        >
          <rect
            x={284}
            y={46}
            width={162}
            height={110}
            rx={12}
            className={`ade-sb-arch-card is-reader ${
              reviewerStatus === "running" ? "is-live-running" : ""
            }`}
          />
          <rect x={289} y={51} width={152} height={100} rx={9} className="ade-sb-arch-inner-bezel" />
          <ChamberCorners x={284} y={46} w={162} h={110} />
          <SvgAgentMedallion
            x={310}
            y={74}
            size={26}
            variant="worker"
            tone="emerald"
            role="reviewer"
            name={reviewerKey}
          />
          <circle
            cx={432}
            cy={62}
            r={3.5}
            className={`ade-sb-svg-dot ${memberDotClass(reviewerStatus)}`}
          />
          <text x={329} y={70} className="ade-sb-arch-title">
            Reviewer 审阅舱
          </text>
          <text x={329} y={84} className="ade-sb-arch-node-meta mono">
            @{reviewerKey}
          </text>
          <text x={298} y={108} className="ade-sb-arch-sub mono">
            {truncateLabel(reviewer?.provider_id || "agy-acp", 18)}
            {reviewer?.model
              ? ` · ${truncateLabel(formatModelChipLabel(reviewer.model), 10)}`
              : ""}
          </text>
          <g transform="translate(296, 121)">
            <rect x={0} y={0} width={136} height={20} rx={6} className="ade-sb-arch-pill is-reader" />
            <text x={68} y={13} textAnchor="middle" className="ade-sb-arch-pill-txt mono is-reader">
              triage · 只读盾牌
            </text>
          </g>
        </g>
      </svg>
    );
  }

  // 3. Role-Router: Staged 3-Stage Engineering Pipeline + Semantic Router Spine
  if (normMode === "role_router") {
    const stages: Array<{
      code: string;
      title: string;
      perm: string;
      tone: "reader" | "writer";
      roles: Array<[string, NonNullable<OrchestratorProfile["roles"]>[string], number]>;
    }> = [
      { code: "01", title: "规划与检索", perm: "只读", tone: "reader", roles: [] },
      { code: "02", title: "并行施工", perm: "可写 / WT", tone: "writer", roles: [] },
      { code: "03", title: "独立审阅", perm: "只读", tone: "reader", roles: [] },
    ];

    roleEntries.forEach(([rname, rcfg], idx) => {
      const k = rname.toLowerCase();
      if (k.includes("review") || k.includes("verif") || k.includes("qa") || k.includes("audit")) {
        stages[2].roles.push([rname, rcfg, idx]);
      } else if (
        rcfg.supervision_mode === "dev" ||
        k.includes("coder") ||
        k.includes("build") ||
        k.includes("back") ||
        k.includes("front") ||
        k.includes("worker")
      ) {
        stages[1].roles.push([rname, rcfg, idx]);
      } else {
        stages[0].roles.push([rname, rcfg, idx]);
      }
    });

    const maxPerStage = Math.max(1, ...stages.map((s) => s.roles.length));
    const stageW = 142;
    const stageGap = 24;
    const totalW = 3 * stageW + 2 * stageGap + 28; // 502
    const stageH = 44 + maxPerStage * 50;
    const totalH = 92 + stageH;
    const startX = 14;
    const stageY = 78;

    return (
      <svg
        className={`ade-sb-svg ade-sb-arch-svg ${compact ? "is-compact" : ""}`}
        data-testid={compact ? "overview-arch-svg" : "swarm-arch-svg"}
        viewBox={`0 0 ${totalW} ${totalH}`}
        role="img"
        aria-label="多角色语义路由三阶段管线架构图"
      >
        {renderSharedDefs()}
        <rect x={0} y={0} width={totalW} height={totalH} rx={10} fill={`url(#${uid}-grid)`} />

        {/* Top Semantic Router Spine */}
        <g>
          <rect x={14} y={12} width={totalW - 28} height={42} rx={11} className="ade-sb-arch-bus" />
          <rect
            x={18}
            y={16}
            width={totalW - 36}
            height={34}
            rx={8}
            className="ade-sb-arch-inner-bezel"
          />
          <ChamberCorners x={14} y={12} w={totalW - 28} h={42} />
          <SvgAgentMedallion x={37} y={33} size={22} variant="queen" tone="accent" />
          <text x={55} y={30} className="ade-sb-arch-title">
            语义路由总线 · Semantic Router
          </text>
          <text x={55} y={43} className="ade-sb-arch-sub mono">
            Lead {profile?.lead?.provider_id || "agy-acp"} · 并发 ≤{profile?.max_concurrency || 4}
            {profile?.max_tasks_per_turn ? ` · 单轮 ≤${profile.max_tasks_per_turn}` : ""}
          </text>
          <g transform={`translate(${totalW - 96}, 24)`}>
            <rect x={0} y={0} width={72} height={18} rx={9} className="ade-sb-arch-pill is-accent" />
            <text x={36} y={12} textAnchor="middle" className="ade-sb-arch-pill-txt mono is-accent">
              3 阶段管线
            </text>
          </g>
        </g>

        {/* Stage Chambers & Sweeping S-Curve Stage Conduits */}
        {stages.map((st, sIdx) => {
          const sx = startX + sIdx * (stageW + stageGap);
          const scx = sx + stageW / 2;
          const dropD = `M ${scx} 54 L ${scx} ${stageY}`;
          const nextStageX = sx + stageW + stageGap;
          const midY = stageY + stageH * 0.54;
          const sCurveD = `M ${sx + stageW} ${midY} C ${sx + stageW + 12} ${midY - 12}, ${
            nextStageX - 12
          } ${midY + 12}, ${nextStageX} ${midY}`;

          return (
            <g key={st.code}>
              <path d={dropD} className="ade-sb-arch-conduit" markerEnd={`url(#${uid}-arr-muted)`} />
              {sIdx < 2 && (
                <g>
                  <path d={sCurveD} className="ade-sb-arc-glow is-sent" />
                  <path
                    d={sCurveD}
                    className="ade-sb-arc-path is-sent"
                    markerEnd={`url(#${uid}-arr-sent)`}
                  />
                  {allowMotion && (
                    <circle r="2.2" className="ade-sb-arc-photon">
                      <animateMotion dur="2s" repeatCount="indefinite" path={sCurveD} />
                    </circle>
                  )}
                </g>
              )}

              <rect
                x={sx}
                y={stageY}
                width={stageW}
                height={stageH}
                rx={11}
                className={`ade-sb-arch-lane ${
                  st.tone === "writer" ? "is-stage-writer" : "is-stage-reader"
                }`}
              />
              <rect
                x={sx + 4}
                y={stageY + 4}
                width={stageW - 8}
                height={stageH - 8}
                rx={8}
                className="ade-sb-arch-inner-bezel"
              />
              {/* Stage Header */}
              <rect
                x={sx + 9}
                y={stageY + 9}
                width={20}
                height={15}
                rx={4}
                className={`ade-sb-arch-pill ${
                  st.tone === "writer" ? "is-writer" : "is-reader"
                }`}
              />
              <text
                x={sx + 19}
                y={stageY + 19.5}
                textAnchor="middle"
                className={`ade-sb-arch-pill-txt mono ${
                  st.tone === "writer" ? "is-writer" : "is-reader"
                }`}
              >
                {st.code}
              </text>
              <text x={sx + 34} y={stageY + 20} className="ade-sb-arch-stage-title">
                {st.title}
              </text>
              <text
                x={sx + stageW - 9}
                y={stageY + 32}
                textAnchor="end"
                className="ade-sb-arch-node-meta mono"
              >
                {st.perm}
              </text>

              {st.roles.length === 0 ? (
                <g>
                  <rect
                    x={sx + 9}
                    y={stageY + 38}
                    width={stageW - 18}
                    height={40}
                    rx={8}
                    className="ade-sb-arch-empty-slot"
                  />
                  <text
                    x={sx + stageW / 2}
                    y={stageY + 62}
                    textAnchor="middle"
                    className="ade-sb-arch-node-meta"
                  >
                    按需路由
                  </text>
                </g>
              ) : (
                st.roles.map(([rname, rcfg, gIdx], rIdx) => {
                  const ry = stageY + 38 + rIdx * 48;
                  const rx = sx + 9;
                  const rw = stageW - 18;
                  const stLive = roleDelegationStatus(rname, delegations);
                  const isHl = highlightedRole === rname;
                  const isDim = highlightedRole !== null && !isHl;
                  const isW = rcfg.supervision_mode === "dev";
                  return (
                    <g
                      key={rname}
                      className={`ade-sb-arch-node ${isHl ? "is-highlighted" : ""} ${
                        isDim ? "is-dimmed" : ""
                      }`}
                      data-testid={`arch-role-node-${rname}`}
                      role="button"
                      tabIndex={0}
                      onMouseEnter={() => onHoverRole?.(rname)}
                      onMouseLeave={() => onHoverRole?.(null)}
                      onClick={() => onSelectRole?.(rname)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelectRole?.(rname);
                        }
                      }}
                    >
                      <rect
                        x={rx}
                        y={ry}
                        width={rw}
                        height={42}
                        rx={8}
                        className={`ade-sb-arch-card ${isW ? "is-writer" : "is-reader"} ${
                          stLive === "running" ? "is-live-running" : ""
                        }`}
                      />
                      <SvgAgentMedallion
                        x={rx + 17}
                        y={ry + 21}
                        size={20}
                        variant="worker"
                        tone={getMemberBeeTone(rname, rname, gIdx)}
                        role={rname}
                        name={rname}
                      />
                      <text x={rx + 32} y={ry + 17.5} className="ade-sb-arch-node-name">
                        {truncateLabel(roleShortDisplay(rname, rcfg.label), 7)}
                      </text>
                      <text x={rx + 32} y={ry + 31} className="ade-sb-arch-node-meta mono">
                        {truncateLabel(shortProviderBadge(rcfg.provider_id), 10)}
                      </text>
                      <circle
                        cx={rx + rw - 9}
                        cy={ry + 13}
                        r={3}
                        className={`ade-sb-svg-dot ${memberDotClass(stLive)}`}
                      />
                    </g>
                  );
                })
              )}
            </g>
          );
        })}
      </svg>
    );
  }

  // 4. Lead-Worker: Elevated Command Core + Layered Cubic Bezier Star into Specialist Chambers
  if (normMode === "lead_worker") {
    const roles =
      roleEntries.length > 0
        ? roleEntries
        : ([["worker", { provider_id: "acp", supervision_mode: "dev" }]] as Array<
            [string, any]
          >);
    const cardW = 114;
    const gap = 12;
    const totalW = Math.max(430, roles.length * cardW + Math.max(0, roles.length - 1) * gap + 32);
    const totalH = 228;
    const startX = (totalW - (roles.length * cardW + Math.max(0, roles.length - 1) * gap)) / 2;
    const coreW = 248;
    const coreX = totalW / 2 - coreW / 2;

    return (
      <svg
        className={`ade-sb-svg ade-sb-arch-svg ${compact ? "is-compact" : ""}`}
        data-testid={compact ? "overview-arch-svg" : "swarm-arch-svg"}
        viewBox={`0 0 ${totalW} ${totalH}`}
        role="img"
        aria-label="主从委派星型指挥架构图"
      >
        {renderSharedDefs()}
        <rect x={0} y={0} width={totalW} height={totalH} rx={10} fill={`url(#${uid}-grid)`} />

        {/* Layered Cubic Bezier Fan-out Conduits */}
        {roles.map(([rname], idx) => {
          const rx = startX + idx * (cardW + gap);
          const tx = rx + cardW / 2;
          const ry = 124;
          const stLive = roleDelegationStatus(rname, delegations);
          const isHl = highlightedRole === rname;
          const isDim = highlightedRole !== null && !isHl;
          const d = `M ${totalW / 2} 72 C ${totalW / 2} 102, ${tx} 94, ${tx} ${ry}`;
          const isActiveFlow = isHl || stLive === "running";
          return (
            <g key={`wire-${rname}`} className={isDim ? "is-dimmed" : ""}>
              <path
                d={d}
                className={
                  isActiveFlow
                    ? "ade-sb-arc-glow is-sent"
                    : stLive === "completed"
                      ? "ade-sb-arc-glow is-ok"
                      : "ade-sb-arch-conduit-glow"
                }
              />
              <path
                d={d}
                className={
                  isActiveFlow
                    ? "ade-sb-arc-path is-sent"
                    : stLive === "completed"
                      ? "ade-sb-arc-path is-ok"
                      : "ade-sb-arch-conduit"
                }
                markerEnd={
                  isActiveFlow
                    ? `url(#${uid}-arr-sent)`
                    : stLive === "completed"
                      ? `url(#${uid}-arr-ok)`
                      : `url(#${uid}-arr-muted)`
                }
              />
              {allowMotion && isActiveFlow && (
                <circle r="2.4" className="ade-sb-arc-photon">
                  <animateMotion dur="1.6s" repeatCount="indefinite" path={d} />
                </circle>
              )}
            </g>
          );
        })}

        {/* Midpoint Flow Cue Badge */}
        <g transform={`translate(${totalW / 2}, 97)`} pointerEvents="none">
          <rect x={-36} y={-9} width={72} height={18} rx={9} className="ade-sb-arch-pill is-accent" />
          <text textAnchor="middle" y={3.5} className="ade-sb-arch-pill-txt is-accent">
            委派 · 汇总
          </text>
        </g>

        {/* Elevated Orchestrator Command Core Chamber */}
        <g>
          <rect x={coreX} y={14} width={coreW} height={58} rx={12} className="ade-sb-arch-bus" />
          <rect
            x={coreX + 4}
            y={18}
            width={coreW - 8}
            height={50}
            rx={9}
            className="ade-sb-arch-inner-bezel"
          />
          <ChamberCorners x={coreX} y={14} w={coreW} h={58} />
          <SvgAgentMedallion x={coreX + 28} y={43} size={26} variant="queen" tone="accent" />
          <text x={coreX + 48} y={36} className="ade-sb-arch-title">
            主控编排核心 · Lead
          </text>
          <text x={coreX + 48} y={51} className="ade-sb-arch-sub mono">
            {truncateLabel(profile?.lead?.provider_id || "agy-acp", 14)} · 并发 ≤
            {profile?.max_concurrency || 4}
            {profile?.warm_pool ? " · 热池就绪" : ""}
          </text>
        </g>

        {/* Bottom Row: Rich Specialist Chambers */}
        {roles.map(([rname, rcfg], idx) => {
          const rx = startX + idx * (cardW + gap);
          const ry = 124;
          const isW = rcfg.supervision_mode === "dev";
          const stLive = roleDelegationStatus(rname, delegations);
          const isHl = highlightedRole === rname;
          const isDim = highlightedRole !== null && !isHl;
          const modelShort = formatModelChipLabel(rcfg.model || "");
          return (
            <g
              key={rname}
              className={`ade-sb-arch-node ${isHl ? "is-highlighted" : ""} ${
                isDim ? "is-dimmed" : ""
              }`}
              data-testid={`arch-role-node-${rname}`}
              role="button"
              tabIndex={0}
              onMouseEnter={() => onHoverRole?.(rname)}
              onMouseLeave={() => onHoverRole?.(null)}
              onClick={() => onSelectRole?.(rname)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelectRole?.(rname);
                }
              }}
            >
              <rect
                x={rx}
                y={ry}
                width={cardW}
                height={88}
                rx={11}
                className={`ade-sb-arch-card ${isW ? "is-writer" : "is-reader"} ${
                  stLive === "running" ? "is-live-running" : ""
                }`}
              />
              <rect
                x={rx + 4}
                y={ry + 4}
                width={cardW - 8}
                height={80}
                rx={8}
                className="ade-sb-arch-inner-bezel"
              />
              <ChamberCorners x={rx} y={ry} w={cardW} h={88} />

              <SvgAgentMedallion
                x={rx + 22}
                y={ry + 24}
                size={21}
                variant="worker"
                tone={getMemberBeeTone(rname, rname, idx)}
                role={rname}
                name={rname}
              />
              <circle
                cx={rx + cardW - 12}
                cy={ry + 15}
                r={3.2}
                className={`ade-sb-svg-dot ${memberDotClass(stLive)}`}
              />
              <text x={rx + 37} y={ry + 22} className="ade-sb-arch-node-name">
                {truncateLabel(roleShortDisplay(rname, rcfg.label), 6)}
              </text>
              <text x={rx + 37} y={ry + 34} className="ade-sb-arch-node-meta mono">
                @{truncateLabel(rname, 9)}
              </text>
              <text x={rx + 12} y={ry + 53} className="ade-sb-arch-node-meta mono">
                {truncateLabel(
                  `${shortProviderBadge(rcfg.provider_id)}${modelShort ? ` · ${modelShort}` : ""}`,
                  15
                )}
              </text>
              <g transform={`translate(${rx + 10}, ${ry + 62})`}>
                <rect
                  x={0}
                  y={0}
                  width={cardW - 20}
                  height={17}
                  rx={5.5}
                  className={`ade-sb-arch-pill ${isW ? "is-writer" : "is-reader"}`}
                />
                <text
                  x={(cardW - 20) / 2}
                  y={11.5}
                  textAnchor="middle"
                  className={`ade-sb-arch-pill-txt mono ${isW ? "is-writer" : "is-reader"}`}
                >
                  {isW ? "可写 · WT" : "只读 · 盾牌"}
                </text>
              </g>
            </g>
          );
        })}
      </svg>
    );
  }

  // 5. Single Direct Engine: Refined Direct Core Chamber
  const directFwd = "M 168 58 L 268 58";
  const directRev = "M 268 78 L 168 78";
  return (
    <svg
      className={`ade-sb-svg ade-sb-arch-svg ${compact ? "is-compact" : ""}`}
      data-testid={compact ? "overview-arch-svg" : "swarm-arch-svg"}
      viewBox="0 0 436 136"
      role="img"
      aria-label="单引擎直连核心架构图"
    >
      {renderSharedDefs()}
      <rect x={0} y={0} width={436} height={136} rx={10} fill={`url(#${uid}-grid)`} />

      {/* Bidirectional Low-Latency Direct Conduits */}
      <path d={directFwd} className="ade-sb-arc-glow is-sent" />
      <path d={directFwd} className="ade-sb-arc-path is-sent" markerEnd={`url(#${uid}-arr-sent)`} />
      <path d={directRev} className="ade-sb-arch-conduit" markerEnd={`url(#${uid}-arr-ok)`} />
      {allowMotion && (
        <circle r="2.5" className="ade-sb-arc-photon">
          <animateMotion dur="1.5s" repeatCount="indefinite" path={directFwd} />
        </circle>
      )}
      <g transform="translate(218, 68)">
        <rect x={-38} y={-9} width={76} height={18} rx={9} className="ade-sb-arch-pill is-accent" />
        <text textAnchor="middle" y={3.5} className="ade-sb-arch-pill-txt is-accent">
          零开销直连
        </text>
      </g>

      {/* Left Chamber: Main Session Context */}
      <g>
        <rect x={16} y={24} width={152} height={88} rx={12} className="ade-sb-arch-bus" />
        <rect x={21} y={29} width={142} height={78} rx={9} className="ade-sb-arch-inner-bezel" />
        <ChamberCorners x={16} y={24} w={152} h={88} />
        <SvgAgentMedallion x={42} y={53} size={24} variant="worker" tone="cyan" role="planner" />
        <text x={60} y={50} className="ade-sb-arch-title">
          主会话上下文
        </text>
        <text x={60} y={63} className="ade-sb-arch-node-meta mono">
          完整历史 · 工具直调
        </text>
        <g transform="translate(28, 79)">
          <rect x={0} y={0} width={128} height={19} rx={5.5} className="ade-sb-arch-pill is-accent" />
          <text x={64} y={12.5} textAnchor="middle" className="ade-sb-arch-pill-txt mono is-accent">
            无子会话委派开销
          </text>
        </g>
      </g>

      {/* Right Chamber: Primary ACP Engine Core */}
      <g>
        <rect x={268} y={24} width={152} height={88} rx={12} className="ade-sb-arch-card is-reader" />
        <rect x={273} y={29} width={142} height={78} rx={9} className="ade-sb-arch-inner-bezel" />
        <ChamberCorners x={268} y={24} w={152} h={88} />
        <SvgAgentMedallion x={294} y={53} size={24} variant="queen" tone="emerald" />
        <circle cx={406} cy={40} r={3.4} className="ade-sb-svg-dot is-ok" />
        <text x={312} y={50} className="ade-sb-arch-title">
          主控 ACP 核心
        </text>
        <text x={312} y={63} className="ade-sb-arch-node-meta mono">
          {truncateLabel(profile?.lead?.provider_id || "当前选定引擎", 14)}
        </text>
        <g transform="translate(280, 79)">
          <rect x={0} y={0} width={128} height={19} rx={5.5} className="ade-sb-arch-pill is-reader" />
          <text x={64} y={12.5} textAnchor="middle" className="ade-sb-arch-pill-txt mono is-reader">
            低延迟 · 直接响应
          </text>
        </g>
      </g>
    </svg>
  );
};

// ============================================================================
// Dedicated Mode Overview Tab (`总视图`, works across ALL orchestration modes!)
// ============================================================================

export interface SwarmOverviewPanelProps {
  profile?: OrchestratorProfile | null;
  snapshot?: SwarmBoardSnapshot | null;
  /** True when user explicitly opted into replaying a historical SwarmBoard from a non-swarm mode */
  historicalReplay?: boolean;
  hasHistoricalBoard?: boolean;
  historicalBoardTitle?: string;
  historicalBoardMessageCount?: number;
  onOpenHistoricalReplay?: () => void;
  onExitHistoricalReplay?: () => void;
  delegations?: DelegationItem[];
  bgTasks?: BackgroundTaskItem[];
  readOnly?: boolean;
  onJumpToView?: (view: "graph" | "board" | "roster") => void;
  onOpenSubSession?: (subSessionId: string) => void;
  quickSpawnSlot?: React.ReactNode;
}

export const SwarmOverviewPanel: React.FC<SwarmOverviewPanelProps> = ({
  profile,
  snapshot,
  historicalReplay = false,
  hasHistoricalBoard = false,
  historicalBoardTitle,
  historicalBoardMessageCount = 0,
  onOpenHistoricalReplay,
  onExitHistoricalReplay,
  delegations = [],
  bgTasks = [],
  readOnly = false,
  onJumpToView,
  onOpenSubSession,
  quickSpawnSlot,
}) => {
  // Always key off the active profile's mode first so switching away from swarm_board
  // immediately updates Overview, unless user explicitly entered historical replay
  // (or profile is absent in standalone ProgramsView L2 replay).
  const hasSnapshot = Boolean(snapshot && snapshot.exists !== false);
  const effectiveMode = historicalReplay
    ? "swarm_board"
    : profile?.mode || (hasSnapshot ? "swarm_board" : "single");
  const modeMeta = getOrchestratorModeMeta(effectiveMode);
  const showLiveBoard = effectiveMode === "swarm_board" && hasSnapshot;

  const [hoveredRole, setHoveredRole] = useState<string | null>(null);
  const [pinnedRole, setPinnedRole] = useState<string | null>(null);
  const activeRoleKey = hoveredRole || pinnedRole;

  useEffect(() => {
    setHoveredRole(null);
    setPinnedRole(null);
  }, [profile?.id, effectiveMode]);

  const handleTogglePinRole = (roleKey: string) => {
    setPinnedRole((prev) => (prev === roleKey ? null : roleKey));
  };

  const frameData = useMemo(() => {
    if (!showLiveBoard || !snapshot) return null;
    const lastIdx = Math.max(0, (snapshot.messages || []).length - 1);
    return deriveBoardClustersAtFrame(snapshot, lastIdx);
  }, [showLiveBoard, snapshot]);

  const roleEntries = Object.entries(profile?.roles || {});
  const initialBrief = showLiveBoard
    ? snapshot?.messages?.[0]?.body || snapshot?.title || ""
    : profile?.description || modeMeta.shortDesc;

  return (
    <div
      className="ade-sb-overview"
      role="tabpanel"
      aria-label="编排模式总视图"
      data-testid="swarm-overview-panel"
      data-orch-mode={effectiveMode}
    >
      {/* 1. Active Orchestration Mode Identity Card */}
      <section className="ade-sb-ov-hero">
        <div className="ade-sb-ov-hero-head">
          <div className="ade-sb-ov-identity">
            <span className={`orch-mode-icon ${modeMeta.tone}`} aria-hidden="true">
              <OrchestratorProfileIcon
                icon={historicalReplay ? undefined : profile?.icon}
                mode={effectiveMode}
                size={17}
              />
            </span>
            <div className="ade-sb-ov-titles">
              <div className="ade-sb-ov-title-row">
                <h3 className="ade-sb-ov-title">
                  {showLiveBoard
                    ? snapshot?.title || profile?.name || "异构蜂群协作"
                    : profile?.name || modeMeta.label}
                </h3>
                <span className="ade-sb-subtle-tag">
                  {historicalReplay ? "历史蜂群复盘" : modeMeta.label}
                </span>
              </div>
              {initialBrief && (
                <p className="ade-sb-ov-desc" title={initialBrief}>
                  {truncateLabel(initialBrief.replace(/\s+/g, " "), 130)}
                </p>
              )}
            </div>
          </div>

          {showLiveBoard && onJumpToView && (
            <div className="ade-sb-ov-hero-actions">
              <button
                type="button"
                className="btn btn-xs btn-primary"
                data-testid="overview-open-graph-btn"
                onClick={() => onJumpToView("graph")}
              >
                <span>蜂巢图谱</span>
                <ArrowRight size={12} />
              </button>
              <button
                type="button"
                className="btn btn-xs btn-secondary"
                onClick={() => onJumpToView("board")}
              >
                <span>留言板</span>
              </button>
              {historicalReplay && onExitHistoricalReplay && (
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  data-testid="overview-exit-replay-btn"
                  onClick={onExitHistoricalReplay}
                >
                  <span>退出复盘</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Live Mode Architectural Schematic */}
        <div className="ade-sb-ov-blueprint">
          <div className="ade-sb-ov-bp-head">
            <span className="ade-sb-ov-section-label">当前编排架构拓扑</span>
            {showLiveBoard && frameData ? (
              <span className="ade-sb-ov-bp-stat mono">
                {frameData.totalDone}/{frameData.totalEmerged} 已完成 · 唤醒{" "}
                {snapshot?.wakeups_used ?? 0}/{snapshot?.policy?.max_wakeups_total ?? 24}
              </span>
            ) : pinnedRole ? (
              <button
                type="button"
                className="ade-sb-ov-clear-pin mono"
                onClick={() => setPinnedRole(null)}
              >
                已聚焦 @{pinnedRole} · 清除
              </button>
            ) : roleEntries.length > 0 ? (
              <span className="ade-sb-ov-bp-stat">悬停或点击节点联动查看角色路由</span>
            ) : null}
          </div>
          <div className="ade-sb-ov-bp-canvas">
            <ModeArchitectureSvg
              mode={effectiveMode}
              profile={profile}
              snapshot={showLiveBoard ? snapshot : null}
              emerged={showLiveBoard ? frameData?.emerged : undefined}
              delegations={delegations}
              highlightedRole={activeRoleKey}
              onHoverRole={setHoveredRole}
              onSelectRole={handleTogglePinRole}
              compact
            />
          </div>
        </div>
      </section>

      {/* 2. Active SwarmBoard Work Clusters Summary */}
      {showLiveBoard && frameData ? (
        <section className="ade-sb-ov-section">
          <div className="ade-sb-ov-sec-head">
            <span className="ade-sb-ov-section-label">
              工作簇进展（{frameData.clusters.length} 个集群 · {snapshot?.members.length || 0}{" "}
              名成员）
            </span>
            {onJumpToView && (
              <button
                type="button"
                className="ade-sb-ctrl-btn"
                onClick={() => onJumpToView("roster")}
              >
                <span>管理成员</span>
                <ArrowRight size={11} />
              </button>
            )}
          </div>

          {frameData.clusters.length === 0 ? (
            <div className="ade-sb-empty-inline">
              成员已就绪（{snapshot?.members.length || 0} 名），发送首条 @mention
              后将自动展开动态工作簇。
            </div>
          ) : (
            <div className="ade-sb-ov-cluster-grid">
              {frameData.clusters.map((cl) => (
                <article
                  key={cl.id}
                  className="ade-sb-ov-cluster-card"
                  data-testid={`overview-cluster-${cl.id}`}
                >
                  <div className="ade-sb-ov-cl-head">
                    <strong className="ade-sb-ov-cl-title">{cl.title}</strong>
                    <span className="ade-sb-ov-cl-ratio mono">
                      {cl.doneCount}/{cl.totalCount}
                    </span>
                  </div>
                  <div className="ade-sb-ov-bar-track" aria-hidden="true">
                    <div
                      className={`ade-sb-ov-bar-fill ${cl.progressPct === 100 ? "is-ok" : ""}`}
                      style={{ width: `${cl.progressPct}%` }}
                    />
                  </div>
                  <div className="ade-sb-ov-cl-members">
                    {cl.members.map((em) => (
                      <div key={em.member.member_name} className="ade-sb-ov-cl-member">
                        <AgentMedallion
                          variant="worker"
                          tone={em.tone}
                          role={em.member.role}
                          name={em.member.member_name}
                          size={19}
                        />
                        <span className="mono ade-sb-ov-cl-mname">@{em.member.member_name}</span>
                        <span className="ade-sb-ov-cl-meng mono">
                          {shortProviderBadge(em.member.provider_id)}
                        </span>
                        {em.member.worktree_branch && (
                          <span
                            className="ade-sb-ov-cl-wt mono"
                            title={em.member.worktree_path || em.member.worktree_branch}
                          >
                            <GitBranch size={10} aria-hidden="true" />
                            <span>{truncateLabel(em.member.worktree_branch, 18)}</span>
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                  {cl.latestSummary && (
                    <p className="ade-sb-ov-cl-summary">{cl.latestSummary}</p>
                  )}
                </article>
              ))}
            </div>
          )}
        </section>
      ) : (
        <>
          {/* Non-board / Pre-spawn Mode Roles (Bidirectional Cross-Highlighted!) */}
          {roleEntries.length > 0 && (
            <section className="ade-sb-ov-section">
              <div className="ade-sb-ov-sec-head">
                <span className="ade-sb-ov-section-label">角色路由配置（{roleEntries.length}）</span>
              </div>
              <div className="ade-sb-ov-role-list">
                {roleEntries.map(([rname, rcfg], idx) => {
                  const isW = rcfg.supervision_mode === "dev";
                  const modelShort = formatModelChipLabel(rcfg.model || "");
                  const isHl = activeRoleKey === rname;
                  const isDim = activeRoleKey !== null && !isHl;
                  const stLive = roleDelegationStatus(rname, delegations);
                  return (
                    <div
                      key={rname}
                      role="button"
                      tabIndex={0}
                      data-testid={`overview-role-row-${rname}`}
                      className={`ade-sb-ov-role-row is-interactive ${isHl ? "is-highlighted" : ""} ${
                        isDim ? "is-dimmed" : ""
                      }`}
                      onMouseEnter={() => setHoveredRole(rname)}
                      onMouseLeave={() => setHoveredRole(null)}
                      onClick={() => handleTogglePinRole(rname)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          handleTogglePinRole(rname);
                        }
                      }}
                    >
                      <span className="ade-sb-ov-role-name">
                        <AgentMedallion
                          variant="worker"
                          tone={getMemberBeeTone(rname, rname, idx)}
                          role={rname}
                          name={rname}
                          size={18}
                        />
                        <span>{rcfg.label || rname}</span>
                        <span className="mono ade-sb-ov-role-id">@{rname}</span>
                        {stLive !== "idle" && (
                          <span
                            className={`ade-sb-dot ${memberDotClass(stLive)}`}
                            aria-hidden="true"
                          />
                        )}
                      </span>
                      <div className="ade-sb-ov-role-target">
                        <HarnessAvatar providerId={rcfg.provider_id} size={12} />
                        <span className="mono ade-sb-ov-role-pid">
                          {rcfg.provider_id}
                          {modelShort ? ` · ${modelShort}` : ""}
                        </span>
                        <span
                          className={`ade-sb-member-perm ${isW ? "is-writable" : "is-readonly"}`}
                        >
                          {isW ? "可写" : "只读"}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {(delegations.length > 0 || bgTasks.length > 0) && (
            <section className="ade-sb-ov-section">
              <div className="ade-sb-ov-sec-head">
                <span className="ade-sb-ov-section-label">
                  当前会话协作动态（{delegations.length} 子任务 · {bgTasks.length} 后台进程）
                </span>
              </div>
              <div className="ade-sb-ov-role-list">
                {delegations.slice(0, 5).map((d) => (
                  <div key={d.delegation_id} className="ade-sb-ov-role-row">
                    <span className="ade-sb-ov-role-name">
                      <span
                        className={`ade-sb-dot ${
                          d.status === "running"
                            ? "is-working"
                            : d.status === "completed"
                              ? "is-ok"
                              : "is-danger"
                        }`}
                      />
                      <span className="mono">@{String(d.role || "").replace(/^@+/, "")}</span>
                    </span>
                    <div className="ade-sb-ov-role-target">
                      <span className="mono ade-sb-ov-role-pid">{d.provider_id}</span>
                      {d.sub_session_id && onOpenSubSession && (
                        <button
                          type="button"
                          className="ade-sb-ctrl-btn"
                          onClick={() => onOpenSubSession(d.sub_session_id!)}
                        >
                          <ArrowUpRight size={11} />
                          <span>查看</span>
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {!readOnly && effectiveMode === "swarm_board" && quickSpawnSlot}

          {!showLiveBoard && hasHistoricalBoard && onOpenHistoricalReplay && (
            <div
              className="ade-sb-ov-hist-bar"
              data-testid="overview-historical-board-link"
            >
              <span className="ade-sb-ov-hist-text">
                本会话包含历史蜂群记录
                {historicalBoardTitle ? `（${truncateLabel(historicalBoardTitle, 24)}` : ""}
                {historicalBoardTitle && historicalBoardMessageCount > 0
                  ? ` · ${historicalBoardMessageCount} 条消息）`
                  : historicalBoardTitle
                    ? "）"
                    : historicalBoardMessageCount > 0
                      ? `（${historicalBoardMessageCount} 条消息）`
                      : ""}
              </span>
              <button
                type="button"
                className="ade-sb-ov-hist-btn"
                data-testid="overview-historical-replay-btn"
                onClick={onOpenHistoricalReplay}
              >
                <span>查看复盘</span>
                <ArrowRight size={11.5} />
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
};

// ============================================================================
// Interactive Precision Hex Hive + Architecture + Mentions Graph View
// ============================================================================

const SPEED_OPTIONS: SelectOption[] = [
  { value: "0.5", label: "0.5×", subtitle: "慢速逐条回放", statusDot: "none" },
  { value: "1", label: "1×", subtitle: "标准节奏回放", statusDot: "none" },
  { value: "2", label: "2×", subtitle: "快速巡检回放", statusDot: "none" },
];

export interface SwarmGraphViewProps {
  snapshot: SwarmBoardSnapshot;
  activeProfile?: OrchestratorProfile | null;
  readOnly?: boolean;
  busyControlKey?: string | null;
  focusSeqRequest?: number | null;
  onClearFocusSeqRequest?: () => void;
  onMentionMember?: (memberName: string) => void;
  onControlMember?: (action: SwarmBoardControlAction, memberName: string) => void;
  onOpenSubSession?: (subSessionId: string) => void;
  composerSlot?: React.ReactNode;
}

export const SwarmGraphView: React.FC<SwarmGraphViewProps> = ({
  snapshot,
  activeProfile,
  readOnly = false,
  busyControlKey = null,
  focusSeqRequest,
  onClearFocusSeqRequest,
  onMentionMember,
  onControlMember,
  onOpenSubSession,
  composerSlot,
}) => {
  const { pick } = useI18n();
  const hiveUid = `hive-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const allowMotion = useAllowMotion();
  const messages = snapshot.messages || [];
  const members = snapshot.members || [];
  const [graphMode, setGraphMode] = useState<"hive" | "arch" | "mentions">("hive");
  const [cursorIndex, setCursorIndex] = useState<number>(() => Math.max(0, messages.length - 1));
  const [livePinned, setLivePinned] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<string>("1");
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);

  useEffect(() => {
    if (messages.length === 0) {
      setCursorIndex(0);
      setPlaying(false);
      return;
    }
    if (livePinned) {
      setCursorIndex(messages.length - 1);
    } else if (cursorIndex >= messages.length) {
      setCursorIndex(messages.length - 1);
    }
  }, [messages.length, livePinned, cursorIndex]);

  useEffect(() => {
    if (focusSeqRequest == null || messages.length === 0) return;
    const idx = messages.findIndex((m) => m.seq === focusSeqRequest);
    if (idx >= 0) {
      setLivePinned(idx === messages.length - 1);
      setPlaying(false);
      setCursorIndex(idx);
    }
    onClearFocusSeqRequest?.();
  }, [focusSeqRequest, messages, onClearFocusSeqRequest]);

  useEffect(() => {
    if (!playing || messages.length <= 1) return;
    const mult = Number(speed) || 1;
    const intervalMs = Math.max(450, Math.round(1600 / mult));
    const id = window.setInterval(() => {
      setCursorIndex((prev) => {
        if (prev >= messages.length - 1) {
          setPlaying(false);
          setLivePinned(true);
          return messages.length - 1;
        }
        return prev + 1;
      });
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [playing, speed, messages.length]);

  const safeIdx = Math.min(Math.max(0, cursorIndex), Math.max(0, messages.length - 1));
  const focusedMsg: SwarmBoardMessage | null = messages.length > 0 ? messages[safeIdx] : null;
  const firstMsg = messages.length > 0 ? messages[0] : null;

  const frameState = useMemo(
    () => deriveBoardClustersAtFrame(snapshot, safeIdx),
    [snapshot, safeIdx]
  );

  const emergedNameSet = useMemo(
    () => new Set(frameState.emerged.map((e) => e.member.member_name)),
    [frameState.emerged]
  );

  const selectedMemberEntry = useMemo(() => {
    if (!selectedNodeId || selectedNodeId === "coordinator") return null;
    const idx = members.findIndex((m) => m.member_name === selectedNodeId);
    if (idx < 0) return null;
    return { member: members[idx], idx };
  }, [selectedNodeId, members]);

  const hiveLayout = useMemo(() => {
    const coords = computeOrganicClusterPositions(frameState.clusters.length);
    const beeAnchors = new Map<
      string,
      { cx: number; cy: number; hexCx: number; hexCy: number; isCoordinator: boolean }
    >();
    beeAnchors.set("coordinator", { cx: 0, cy: -14, hexCx: 0, hexCy: 0, isCoordinator: true });

    const placedClusters = frameState.clusters.map((cluster, idx) => {
      const [cx, cy] = coords[idx] || [0, -HEX_D];
      const count = cluster.members.length;
      const beeOffsets =
        count === 1
          ? [0]
          : count === 2
            ? [-36, 36]
            : count === 3
              ? [-48, 0, 48]
              : cluster.members.map(
                  (_, j) => ((j - (count - 1) / 2) * 100) / Math.max(1, count - 1)
                );
      const medSize = count === 1 ? 32 : count === 2 ? 25 : 21;

      const bees = cluster.members.map((em, j) => {
        const bx = cx + (beeOffsets[j] || 0);
        const by = cy + (count === 1 ? -4 : -2);
        beeAnchors.set(em.member.member_name, {
          cx: bx,
          cy: by,
          hexCx: cx,
          hexCy: cy,
          isCoordinator: false,
        });
        return { em, bx, by, medSize };
      });

      return { cluster, cx, cy, bees };
    });

    let minX = -HEX_R;
    let maxX = HEX_R;
    let minY = -((HEX_R * SQRT3) / 2);
    let maxY = (HEX_R * SQRT3) / 2;
    for (const pc of placedClusters) {
      minX = Math.min(minX, pc.cx - HEX_R);
      maxX = Math.max(maxX, pc.cx + HEX_R);
      minY = Math.min(minY, pc.cy - (HEX_R * SQRT3) / 2);
      maxY = Math.max(maxY, pc.cy + (HEX_R * SQRT3) / 2);
    }
    const padX = 34;
    const padY = 30;
    const rawW = maxX - minX + padX * 2;
    const vh = maxY - minY + padY * 2;
    const vw = Math.max(rawW, vh * 1.48);
    const midX = (minX + maxX) / 2;
    const vx = midX - vw / 2;
    const vy = minY - padY;

    return {
      placedClusters,
      beeAnchors,
      viewBox: `${vx.toFixed(1)} ${vy.toFixed(1)} ${vw.toFixed(1)} ${vh.toFixed(1)}`,
    };
  }, [frameState.clusters]);

  const mentionsLayout = useMemo(() => {
    const ringR = frameState.emerged.length <= 4 ? 140 : 158;
    const nodes: Array<{
      id: string;
      cx: number;
      cy: number;
      isCoordinator: boolean;
      em?: EmergedMemberFrame;
      tone: BeeTone;
    }> = [
      {
        id: "coordinator",
        cx: 0,
        cy: 0,
        isCoordinator: true,
        tone: "amber",
      },
    ];
    frameState.emerged.forEach((em, idx) => {
      const angle = -Math.PI / 2 + (2 * Math.PI * idx) / Math.max(1, frameState.emerged.length);
      nodes.push({
        id: em.member.member_name,
        cx: Math.cos(angle) * ringR,
        cy: Math.sin(angle) * ringR,
        isCoordinator: false,
        em,
        tone: em.tone,
      });
    });
    const map = new Map(nodes.map((n) => [n.id, n]));
    const pad = 78;
    const extent = frameState.emerged.length > 0 ? ringR + pad : 132;
    return {
      nodes,
      map,
      viewBox: `${-extent} ${-extent} ${extent * 2} ${extent * 2}`,
    };
  }, [frameState.emerged]);

  const resolveNodeId = (rawHandle: string): string => {
    const h = (rawHandle || "").trim().replace(/^@/, "").toLowerCase();
    if (!h || h === "coordinator" || h === "human" || h === "system") return "coordinator";
    return emergedNameSet.has(h) ? h : "coordinator";
  };

  const activeMessageArcs = useMemo(() => {
    if (!focusedMsg) return [] as Array<{ from: string; to: string; kind: "sent" | "warn" }>;
    const srcId = resolveNodeId(focusedMsg.author);
    const rawMentions =
      focusedMsg.mentions && focusedMsg.mentions.length > 0
        ? focusedMsg.mentions
        : extractBoardMentions(focusedMsg.body || "");

    const targetIds: string[] = [];
    const seen = new Set<string>();
    for (const mt of rawMentions) {
      const clean = mt.toLowerCase();
      if (clean === "all") {
        for (const em of frameState.emerged) {
          if (em.member.member_name !== srcId && !seen.has(em.member.member_name)) {
            seen.add(em.member.member_name);
            targetIds.push(em.member.member_name);
          }
        }
      } else {
        const tid = resolveNodeId(clean);
        if (tid !== srcId && !seen.has(tid)) {
          seen.add(tid);
          targetIds.push(tid);
        }
      }
    }
    const isWarn = focusedMsg.kind === "system" || focusedMsg.author === "system";
    return targetIds.map((to) => ({
      from: srcId,
      to,
      kind: isWarn ? ("warn" as const) : ("sent" as const),
    }));
  }, [focusedMsg, frameState.emerged, emergedNameSet]);

  const waitingOnArcs = useMemo(() => {
    const activePairSet = new Set(activeMessageArcs.map((a) => `${a.from}->${a.to}`));
    const out: Array<{ from: string; to: string }> = [];
    for (const em of frameState.emerged) {
      if (!em.pendingFrom) continue;
      const key = `${em.pendingFrom}->${em.member.member_name}`;
      if (activePairSet.has(key)) continue;
      out.push({ from: em.pendingFrom, to: em.member.member_name });
    }
    return out;
  }, [frameState.emerged, activeMessageArcs]);

  const cumulativeEdges = useMemo(() => {
    const edgeMap = new Map<
      string,
      { from: string; to: string; count: number; hasSystem: boolean }
    >();
    const upto = messages.slice(0, safeIdx + 1);
    for (const msg of upto) {
      const src = resolveNodeId(msg.author);
      const mts =
        msg.mentions && msg.mentions.length > 0
          ? msg.mentions
          : extractBoardMentions(msg.body || "");
      for (const mt of mts) {
        const clean = mt.toLowerCase();
        const targets =
          clean === "all"
            ? frameState.emerged.map((e) => e.member.member_name)
            : [resolveNodeId(clean)];
        for (const dst of targets) {
          if (dst === src) continue;
          const key = `${src}->${dst}`;
          const prev = edgeMap.get(key);
          if (prev) {
            prev.count += 1;
            if (msg.kind === "system") prev.hasSystem = true;
          } else {
            edgeMap.set(key, {
              from: src,
              to: dst,
              count: 1,
              hasSystem: msg.kind === "system",
            });
          }
        }
      }
    }
    return Array.from(edgeMap.values());
  }, [messages, safeIdx, frameState.emerged, emergedNameSet]);

  const selectedNeighborSet = useMemo(() => {
    if (!selectedNodeId) return null;
    const set = new Set<string>([selectedNodeId]);
    for (const e of cumulativeEdges) {
      if (e.from === selectedNodeId) set.add(e.to);
      if (e.to === selectedNodeId) set.add(e.from);
    }
    for (const a of activeMessageArcs) {
      if (a.from === selectedNodeId) set.add(a.to);
      if (a.to === selectedNodeId) set.add(a.from);
    }
    return set;
  }, [selectedNodeId, cumulativeEdges, activeMessageArcs]);

  const distinctProviders = useMemo(() => {
    const set = new Set(
      frameState.emerged.map((e) => shortProviderBadge(e.member.provider_id)).filter(Boolean)
    );
    return Array.from(set);
  }, [frameState.emerged]);

  const anyWorkingAtFrame = useMemo(
    () => frameState.emerged.some((e) => e.workingAtFrame),
    [frameState.emerged]
  );

  const coordSubLabel =
    frameState.totalEmerged === 0
      ? members.length > 0
        ? `${members.length} 名待命 · 等待简报`
        : "等待首条简报"
      : `${frameState.totalDone} / ${frameState.totalEmerged} 已完成`;

  const activeSourceId = focusedMsg ? resolveNodeId(focusedMsg.author) : null;
  const activeTargetSet = useMemo(
    () => new Set(activeMessageArcs.map((a) => a.to)),
    [activeMessageArcs]
  );

  const scrubberPct =
    messages.length <= 1 ? 100 : Math.round((safeIdx / (messages.length - 1)) * 100);

  const jumpToSeq = (seqNum: number) => {
    const idx = messages.findIndex((m) => m.seq === seqNum);
    if (idx >= 0) {
      setPlaying(false);
      setLivePinned(idx === messages.length - 1);
      setCursorIndex(idx);
    }
  };

  const handleTogglePlay = () => {
    if (messages.length <= 1) return;
    if (playing) {
      setPlaying(false);
      return;
    }
    if (safeIdx >= messages.length - 1) {
      setCursorIndex(0);
    }
    setLivePinned(false);
    setPlaying(true);
  };

  const handleNodeClick = (nodeId: string) => {
    if (nodeId === "coordinator") {
      setSelectedNodeId(null);
      return;
    }
    setSelectedNodeId((prev) => (prev === nodeId ? null : nodeId));
  };

  const focusedTargets = useMemo(() => {
    if (!focusedMsg) return [] as string[];
    return focusedMsg.mentions && focusedMsg.mentions.length > 0
      ? focusedMsg.mentions
      : extractBoardMentions(focusedMsg.body || "");
  }, [focusedMsg]);

  const coordOuterPath = flatTopHexPathClockwise(0, 0, HEX_R);
  const coordInnerPath = flatTopHexPathClockwise(0, 0, HEX_INNER_R);
  const coordVertices = flatTopHexVertices(0, 0, HEX_R);
  const coordTicks = hexCalibrationTicks(0, 0, HEX_INNER_R);
  const coordProgressTip =
    frameState.coordPct > 0 && frameState.coordPct < 100
      ? hexPerimeterPointAtPct(0, 0, HEX_R, frameState.coordPct)
      : null;

  return (
    <div className="ade-sb-graph-view" data-testid="swarm-graph-view">
      {/* Ultra-Slim Responsive Timeline Scrubber Bar */}
      <div className="ade-sb-scrubber-bar">
        <div className="ade-sb-scrubber-row">
          <div className="ade-sb-scrubber-btns">
            <button
              type="button"
              className="ade-sb-scrub-btn"
              title="跳到首条消息"
              aria-label="跳到首条消息"
              disabled={messages.length === 0 || safeIdx === 0}
              onClick={() => {
                setPlaying(false);
                setLivePinned(false);
                setCursorIndex(0);
              }}
            >
              <SkipBack size={12} />
            </button>
            <button
              type="button"
              className="ade-sb-scrub-btn"
              title="上一条"
              aria-label="上一条消息"
              disabled={messages.length === 0 || safeIdx <= 0}
              onClick={() => {
                setPlaying(false);
                setLivePinned(false);
                setCursorIndex((i) => Math.max(0, i - 1));
              }}
            >
              <ChevronLeft size={13} />
            </button>
            <button
              type="button"
              className={`ade-sb-scrub-btn is-play ${playing ? "is-active" : ""}`}
              data-testid="swarm-scrubber-play"
              title={playing ? "暂停回放" : "自动回放协作轨迹"}
              aria-label={playing ? "暂停回放" : "播放协作轨迹"}
              disabled={messages.length <= 1}
              onClick={handleTogglePlay}
            >
              {playing ? <Pause size={11.5} /> : <Play size={11.5} />}
            </button>
            <button
              type="button"
              className="ade-sb-scrub-btn"
              title="下一条"
              aria-label="下一条消息"
              disabled={messages.length === 0 || safeIdx >= messages.length - 1}
              onClick={() => {
                setPlaying(false);
                const next = Math.min(messages.length - 1, safeIdx + 1);
                setCursorIndex(next);
                setLivePinned(next === messages.length - 1);
              }}
            >
              <ChevronRight size={13} />
            </button>
          </div>

          <input
            type="range"
            className="ade-sb-scrubber-range"
            data-testid="swarm-scrubber-range"
            aria-label="蜂群消息时间轴"
            min={1}
            max={Math.max(1, messages.length)}
            value={messages.length > 0 ? safeIdx + 1 : 1}
            disabled={messages.length <= 1}
            style={{ "--scrubber-pct": `${scrubberPct}%` } as React.CSSProperties}
            onChange={(e) => {
              const nextIdx = Math.max(
                0,
                Math.min(messages.length - 1, Number(e.target.value) - 1)
              );
              setPlaying(false);
              setCursorIndex(nextIdx);
              setLivePinned(nextIdx === messages.length - 1);
            }}
          />

          <button
            type="button"
            className={`ade-sb-live-btn ${livePinned && !snapshot.closed ? "is-live" : ""}`}
            data-testid="swarm-scrubber-live"
            aria-pressed={livePinned}
            title={livePinned ? "已锁定最新实时消息" : "点击跳回最新实时消息"}
            onClick={() => {
              setPlaying(false);
              setLivePinned(true);
              setCursorIndex(Math.max(0, messages.length - 1));
            }}
          >
            <span
              className={`ade-sb-dot ${
                snapshot.closed ? "is-ok" : livePinned ? "is-ok" : "is-muted"
              }`}
              aria-hidden="true"
            />
            <span>{snapshot.closed ? pick("收官", "Closed") : pick("实时", "Live")}</span>
          </button>
        </div>

        <div className="ade-sb-scrubber-meta">
          <div className="ade-sb-scrubber-counter mono">
            {focusedMsg ? (
              <>
                <strong className="ade-sb-counter-cur">{safeIdx + 1}</strong>
                <span>/{messages.length}</span>
                <span className="ade-sb-meta-sep">·</span>
                <span>#{focusedMsg.seq}</span>
                <span>{formatClockHHMM(focusedMsg.created_at)}</span>
                <span className="ade-sb-delta-tag">
                  ({formatOffsetDelta(firstMsg?.created_at, focusedMsg.created_at)})
                </span>
              </>
            ) : (
              <span>等待首条协作消息</span>
            )}
          </div>

          <div className="ade-sb-scrubber-right">
            <div className="ade-sb-mode-seg" role="tablist" aria-label="图谱架构视图">
              <button
                type="button"
                role="tab"
                aria-selected={graphMode === "hive"}
                data-testid="swarm-graph-mode-hive"
                className={`ade-sb-mode-btn ${graphMode === "hive" ? "active" : ""}`}
                onClick={() => setGraphMode("hive")}
              >
                蜂巢
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={graphMode === "arch"}
                data-testid="swarm-graph-mode-arch"
                className={`ade-sb-mode-btn ${graphMode === "arch" ? "active" : ""}`}
                onClick={() => setGraphMode("arch")}
              >
                架构
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={graphMode === "mentions"}
                data-testid="swarm-graph-mode-mentions"
                className={`ade-sb-mode-btn ${graphMode === "mentions" ? "active" : ""}`}
                onClick={() => setGraphMode("mentions")}
              >
                拓扑
              </button>
            </div>

            <SelectPopover
              size="xs"
              testId="swarm-scrubber-speed"
              value={speed}
              options={SPEED_OPTIONS}
              minMenuWidth={128}
              maxMenuWidth={180}
              ariaLabel="回放倍速"
              className="ade-sb-speed-select"
              onChange={(val) => setSpeed(val)}
            />
          </div>
        </div>
      </div>

      {/* Main Scrollable Graph + Contextual Bar + Legend + Focused Message */}
      <div className="ade-sb-graph-scroll">
        <div
          className="ade-sb-canvas-stage"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSelectedNodeId(null);
          }}
        >
          {graphMode === "hive" ? (
            <svg
              className="ade-sb-svg"
              data-testid="swarm-hive-svg"
              viewBox={hiveLayout.viewBox}
              role="img"
              aria-label="精密几何动态异构蜂巢图谱"
            >
              <defs>
                {/* Architectural micro-dot wafer fill inside emerged hex chambers */}
                <pattern
                  id={`${hiveUid}-hex-dots`}
                  width="7"
                  height="7"
                  patternUnits="userSpaceOnUse"
                >
                  <circle cx="3.5" cy="3.5" r="0.55" className="ade-sb-hex-pattern-dot" />
                </pattern>
                <marker
                  id={`${hiveUid}-arr-sent`}
                  viewBox="0 0 8 8"
                  refX="6.5"
                  refY="4"
                  markerWidth="5.5"
                  markerHeight="5.5"
                  orient="auto-start-reverse"
                >
                  <path d="M 1 1.2 L 7 4 L 1 6.8 L 2.4 4 Z" className="ade-sb-arc-marker-sent" />
                </marker>
                <marker
                  id={`${hiveUid}-arr-warn`}
                  viewBox="0 0 8 8"
                  refX="6.5"
                  refY="4"
                  markerWidth="5.5"
                  markerHeight="5.5"
                  orient="auto-start-reverse"
                >
                  <path d="M 1 1.2 L 7 4 L 1 6.8 L 2.4 4 Z" className="ade-sb-arc-marker-warn" />
                </marker>
              </defs>

              <g className="ade-sb-hex-layer">
                {/* Center Coordinator Precision Core Hexagon */}
                <g
                  className={`ade-sb-hex-node is-coord ${
                    frameState.coordPct === 100 && frameState.totalEmerged > 0 ? "is-complete" : ""
                  } ${
                    activeSourceId === "coordinator" || activeTargetSet.has("coordinator")
                      ? "is-highlighted"
                      : ""
                  } ${
                    selectedNeighborSet && !selectedNeighborSet.has("coordinator")
                      ? "is-dimmed"
                      : ""
                  }`}
                  data-testid="swarm-hex-coordinator"
                  role="button"
                  tabIndex={0}
                  onClick={() => handleNodeClick("coordinator")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      handleNodeClick("coordinator");
                    }
                  }}
                >
                  <title>Coordinator · {coordSubLabel}</title>
                  {/* Orbiting pulse ring when any worker is active */}
                  {anyWorkingAtFrame && (
                    <circle cx={0} cy={-14} r={24} className="ade-sb-coord-orbit" />
                  )}
                  <path d={coordOuterPath} className="ade-sb-hex-base is-coord-base" />
                  <path
                    d={coordInnerPath}
                    fill={`url(#${hiveUid}-hex-dots)`}
                    className="ade-sb-hex-inner-bezel"
                    pointerEvents="none"
                  />
                  {/* Delicate radial calibration ticks */}
                  <g className="ade-sb-hex-ticks" pointerEvents="none">
                    {coordTicks.map((tk, i) => (
                      <line
                        key={i}
                        x1={tk.x1.toFixed(1)}
                        y1={tk.y1.toFixed(1)}
                        x2={tk.x2.toFixed(1)}
                        y2={tk.y2.toFixed(1)}
                      />
                    ))}
                  </g>
                  {/* 6 Corner Vertex Anchor Pins */}
                  <g className="ade-sb-hex-pins" pointerEvents="none">
                    {coordVertices.map(([vx, vy], i) => (
                      <circle key={i} cx={vx.toFixed(1)} cy={vy.toFixed(1)} r={1.85} />
                    ))}
                  </g>
                  {frameState.coordPct > 0 && (
                    <path
                      d={coordOuterPath}
                      pathLength={100}
                      strokeDasharray={`${frameState.coordPct} 100`}
                      className="ade-sb-hex-progress"
                      pointerEvents="none"
                    />
                  )}
                  {coordProgressTip && (
                    <g pointerEvents="none">
                      <circle
                        cx={coordProgressTip.x}
                        cy={coordProgressTip.y}
                        r={4.2}
                        className="ade-sb-hex-tip-halo"
                      />
                      <circle
                        cx={coordProgressTip.x}
                        cy={coordProgressTip.y}
                        r={2}
                        className="ade-sb-hex-tip-core"
                      />
                    </g>
                  )}

                  {focusedMsg?.author === "human" && (
                    <g transform="translate(0, -54)">
                      <rect
                        x={-26}
                        y={-8.5}
                        width={52}
                        height={16}
                        rx={8}
                        className="ade-sb-human-tag-bg"
                      />
                      <text textAnchor="middle" y={2.5} className="ade-sb-human-tag-txt">
                        人工插话
                      </text>
                    </g>
                  )}

                  <SvgAgentMedallion x={0} y={-16} size={36} variant="queen" tone="amber" />
                  <text x={0} y={17} textAnchor="middle" className="ade-sb-hex-coord-cap mono">
                    {pick("主协调器", "COORDINATOR")}
                  </text>
                  <text x={0} y={32} textAnchor="middle" className="ade-sb-hex-sub mono">
                    {coordSubLabel}
                  </text>
                  {distinctProviders.length > 0 && (
                    <g transform="translate(0, 50)">
                      <rect
                        x={-50}
                        y={-8.5}
                        width={100}
                        height={16}
                        rx={8}
                        className="ade-sb-hex-eng-bg"
                      />
                      <text textAnchor="middle" y={2.5} className="ade-sb-hex-eng-txt mono">
                        {truncateLabel(distinctProviders.join(" · "), 16)}
                      </text>
                    </g>
                  )}
                </g>

                {/* Dynamically Emerged Precision Work Cluster Hexagons */}
                {hiveLayout.placedClusters.map(({ cluster, cx, cy, bees }) => {
                  const hexPath = flatTopHexPathClockwise(cx, cy, HEX_R);
                  const innerPath = flatTopHexPathClockwise(cx, cy, HEX_INNER_R);
                  const haloOuterPath = flatTopHexPathClockwise(cx, cy, HEX_R + 5);
                  const haloOuter2Path = flatTopHexPathClockwise(cx, cy, HEX_R + 10);
                  const vertices = flatTopHexVertices(cx, cy, HEX_R);
                  const progressTip =
                    cluster.progressPct > 0 &&
                    cluster.progressPct < 100 &&
                    !cluster.hasDanger &&
                    !cluster.hasWarn
                      ? hexPerimeterPointAtPct(cx, cy, HEX_R, cluster.progressPct)
                      : null;

                  const isSingle = bees.length === 1;
                  const singleMember = isSingle ? bees[0].em.member : null;
                  const clusterMemberNames = cluster.members.map((x) => x.member.member_name);
                  const isClusterSelected = Boolean(
                    selectedNodeId && clusterMemberNames.includes(selectedNodeId)
                  );
                  const isClusterDimmed = Boolean(
                    selectedNeighborSet &&
                      !clusterMemberNames.some((n) => selectedNeighborSet.has(n))
                  );
                  const isClusterHighlighted = clusterMemberNames.some(
                    (n) => activeSourceId === n || activeTargetSet.has(n)
                  );
                  const stateCls = cluster.hasDanger
                    ? "is-danger"
                    : cluster.hasWarn
                      ? "is-warn"
                      : cluster.progressPct === 100
                        ? "is-complete"
                        : cluster.hasWorking
                          ? "is-working"
                          : "";

                  const clusterEngineSummary =
                    isSingle && singleMember
                      ? `${truncateLabel(shortProviderBadge(singleMember.provider_id), 9)} · ${
                          singleMember.worktree_branch
                            ? "隔离"
                            : singleMember.supervision_mode === "dev"
                              ? "可写"
                              : "只读"
                        }`
                      : truncateLabel(
                          Array.from(
                            new Set(
                              cluster.members.map((x) => shortProviderBadge(x.member.provider_id))
                            )
                          ).join(" · "),
                          16
                        );

                  return (
                    <g
                      key={cluster.id}
                      className={`ade-sb-hex-node is-emerged ${stateCls} ${
                        isClusterHighlighted ? "is-highlighted" : ""
                      } ${isClusterSelected ? "is-selected" : ""} ${
                        isClusterDimmed ? "is-dimmed" : ""
                      }`}
                      data-testid={
                        isSingle && singleMember
                          ? `swarm-hex-${singleMember.member_name}`
                          : `swarm-hex-cluster-${cluster.id}`
                      }
                    >
                      {/* Concentric Sonar Pulse Halos when actively working */}
                      {cluster.hasWorking && !cluster.hasDanger && (
                        <>
                          <path d={haloOuterPath} className="ade-sb-hex-halo" />
                          <path d={haloOuter2Path} className="ade-sb-hex-halo is-outer" />
                        </>
                      )}

                      <path
                        d={hexPath}
                        className="ade-sb-hex-base"
                        onClick={() => {
                          if (singleMember) handleNodeClick(singleMember.member_name);
                          else if (bees[0]) handleNodeClick(bees[0].em.member.member_name);
                        }}
                      />
                      {/* Inner Architectural Chamfered Frame + Micro-Dot Wafer Fill */}
                      <path
                        d={innerPath}
                        fill={`url(#${hiveUid}-hex-dots)`}
                        className="ade-sb-hex-inner-bezel"
                        pointerEvents="none"
                      />
                      {/* 6 Micro Corner Vertex Anchor Pins */}
                      <g className="ade-sb-hex-pins" pointerEvents="none">
                        {vertices.map(([vx, vy], i) => (
                          <circle key={i} cx={vx.toFixed(1)} cy={vy.toFixed(1)} r={1.7} />
                        ))}
                      </g>

                      {/* Clockwise Progressive Perimeter Ring + Glowing Leading Tip Bead */}
                      {cluster.progressPct > 0 && !cluster.hasDanger && !cluster.hasWarn && (
                        <path
                          d={hexPath}
                          pathLength={100}
                          strokeDasharray={`${cluster.progressPct} 100`}
                          className="ade-sb-hex-progress"
                          pointerEvents="none"
                        />
                      )}
                      {progressTip && (
                        <g pointerEvents="none">
                          <circle
                            cx={progressTip.x}
                            cy={progressTip.y}
                            r={4.2}
                            className="ade-sb-hex-tip-halo"
                          />
                          <circle
                            cx={progressTip.x}
                            cy={progressTip.y}
                            r={2}
                            className="ade-sb-hex-tip-core"
                          />
                        </g>
                      )}

                      {/* Cluster Title + Tabular Progress Fraction */}
                      <text
                        x={cx}
                        y={cy - 48}
                        textAnchor="middle"
                        className="ade-sb-hex-title"
                        pointerEvents="none"
                      >
                        {truncateLabel(cluster.title, 13)}
                      </text>
                      <text
                        x={cx}
                        y={cy - 33}
                        textAnchor="middle"
                        className="ade-sb-hex-sub mono"
                        pointerEvents="none"
                      >
                        {cluster.doneCount}/{cluster.totalCount}
                      </text>

                      {/* 1 to N Precision Geometric Agent Medallions Inside This Hex */}
                      {bees.map(({ em, bx, by, medSize }) => {
                        const m = em.member;
                        const beeSelected = selectedNodeId === m.member_name;
                        const engMicro = shortProviderBadge(m.provider_id);
                        return (
                          <g
                            key={m.member_name}
                            className={`ade-sb-hex-bee-slot ${beeSelected ? "is-selected" : ""}`}
                            data-testid={!isSingle ? `swarm-hex-${m.member_name}` : undefined}
                            role="button"
                            tabIndex={0}
                            aria-pressed={beeSelected}
                            aria-label={`@${m.member_name} · ${m.provider_id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleNodeClick(m.member_name);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                handleNodeClick(m.member_name);
                              }
                            }}
                          >
                            <title>
                              @{m.member_name} · {m.role} · {m.provider_id}
                              {m.model ? ` / ${formatModelChipLabel(m.model)}` : ""}
                              {m.worktree_branch ? ` · ${m.worktree_branch}` : ""} · {m.state}
                            </title>
                            <SvgAgentMedallion
                              x={bx}
                              y={by}
                              size={medSize}
                              variant="worker"
                              tone={em.tone}
                              role={m.role}
                              name={m.member_name}
                            />
                            <circle
                              cx={bx + medSize * 0.44}
                              cy={by - medSize * 0.42}
                              r={isSingle ? 3.5 : 2.9}
                              className={`ade-sb-svg-dot ${
                                em.workingAtFrame
                                  ? "is-working"
                                  : em.doneAtFrame
                                    ? "is-ok"
                                    : memberDotClass(m.state)
                              }`}
                            />
                            <text
                              x={bx}
                              y={by + (isSingle ? 26 : 21)}
                              textAnchor="middle"
                              className={isSingle ? "ade-sb-hex-handle" : "ade-sb-hex-handle-sm"}
                            >
                              {isSingle
                                ? `@${truncateLabel(m.member_name, 16)}`
                                : truncateLabel(m.member_name, 9)}
                            </text>
                            {!isSingle && (
                              <text
                                x={bx}
                                y={by + 31}
                                textAnchor="middle"
                                className="ade-sb-hex-sub-micro mono"
                              >
                                {truncateLabel(engMicro, 8)}
                              </text>
                            )}
                          </g>
                        );
                      })}

                      {/* Heterogeneous Engine + Safety Pill at Bottom of Hexagon */}
                      <g transform={`translate(${cx}, ${cy + 51})`} pointerEvents="none">
                        <rect
                          x={-50}
                          y={-8.5}
                          width={100}
                          height={16}
                          rx={8}
                          className={`ade-sb-hex-eng-bg ${
                            isSingle && singleMember
                              ? singleMember.supervision_mode === "dev"
                                ? "is-writer"
                                : "is-reader"
                              : ""
                          }`}
                        />
                        <text
                          textAnchor="middle"
                          y={2.5}
                          className={`ade-sb-hex-eng-txt mono ${
                            isSingle && singleMember
                              ? singleMember.supervision_mode === "dev"
                                ? "is-writer"
                                : "is-reader"
                              : ""
                          }`}
                        >
                          {clusterEngineSummary}
                        </text>
                      </g>
                    </g>
                  );
                })}
              </g>

              {/* Dashed Amber Waiting-On Arrows + Layered Telemetry Message Beams */}
              <g className="ade-sb-arc-layer" pointerEvents="none">
                {waitingOnArcs.map((wa, idx) => {
                  const src = hiveLayout.beeAnchors.get(wa.from);
                  const dst = hiveLayout.beeAnchors.get(wa.to);
                  if (!src || !dst) return null;
                  const arcDimmed = Boolean(
                    selectedNodeId && wa.from !== selectedNodeId && wa.to !== selectedNodeId
                  );
                  const { bendSign, bendRatio } = resolveArcBend(
                    { cx: src.hexCx, cy: src.hexCy, isCoordinator: src.isCoordinator },
                    { cx: dst.hexCx, cy: dst.hexCy, isCoordinator: dst.isCoordinator },
                    idx % 2 === 0 ? 1 : -1
                  );
                  const geom = computeQuadraticArc(
                    src.cx,
                    src.cy,
                    dst.cx,
                    dst.cy,
                    20,
                    24,
                    bendSign,
                    bendRatio
                  );
                  return (
                    <path
                      key={`wait-${wa.from}-${wa.to}-${idx}`}
                      d={geom.d}
                      className={`ade-sb-arc-path is-warn ${arcDimmed ? "is-dimmed" : ""}`}
                      markerEnd={`url(#${hiveUid}-arr-warn)`}
                    />
                  );
                })}

                {(() => {
                  const placedPillCenters: Array<[number, number]> = [];
                  return activeMessageArcs.map((arc, idx) => {
                    const src = hiveLayout.beeAnchors.get(arc.from);
                    const dst = hiveLayout.beeAnchors.get(arc.to);
                    if (!src || !dst) return null;
                    const arcDimmed = Boolean(
                      selectedNodeId && arc.from !== selectedNodeId && arc.to !== selectedNodeId
                    );
                    const sameHex =
                      !src.isCoordinator &&
                      !dst.isCoordinator &&
                      src.hexCx === dst.hexCx &&
                      src.hexCy === dst.hexCy;
                    const { bendSign, bendRatio } = sameHex
                      ? { bendSign: -1, bendRatio: 0.3 }
                      : resolveArcBend(
                          { cx: src.hexCx, cy: src.hexCy, isCoordinator: src.isCoordinator },
                          { cx: dst.hexCx, cy: dst.hexCy, isCoordinator: dst.isCoordinator },
                          idx % 2 === 0 ? 1 : -1
                        );
                    const geom = computeQuadraticArc(
                      src.cx,
                      src.cy,
                      dst.cx,
                      dst.cy,
                      sameHex ? 14 : 24,
                      sameHex ? 14 : 24,
                      bendSign,
                      bendRatio
                    );
                    const intent = deriveMessageIntent(focusedMsg, arc.to);
                    const canPlacePill =
                      !sameHex &&
                      placedPillCenters.length < 2 &&
                      placedPillCenters.every(
                        ([px, py]) => Math.hypot(px - geom.midX, py - geom.midY) >= 52
                      );
                    if (canPlacePill) placedPillCenters.push([geom.midX, geom.midY]);

                    return (
                      <g
                        key={`${arc.from}-${arc.to}-${focusedMsg?.seq}-${idx}`}
                        className={arcDimmed ? "is-dimmed" : ""}
                      >
                        <path
                          d={geom.d}
                          className={`ade-sb-arc-glow ${arc.kind === "warn" ? "is-warn" : "is-sent"}`}
                        />
                        <path
                          d={geom.d}
                          className={`ade-sb-arc-path ${arc.kind === "warn" ? "is-warn" : "is-sent"}`}
                          markerEnd={
                            arc.kind === "warn"
                              ? `url(#${hiveUid}-arr-warn)`
                              : `url(#${hiveUid}-arr-sent)`
                          }
                        />
                        {arc.kind !== "warn" && (
                          <>
                            <path d={geom.d} className="ade-sb-arc-flow" />
                            {allowMotion && (
                              <circle r="2.8" className="ade-sb-arc-photon">
                                <animateMotion
                                  dur="1.7s"
                                  repeatCount="indefinite"
                                  path={geom.d}
                                />
                              </circle>
                            )}
                          </>
                        )}
                        {canPlacePill && (
                          <g
                            transform={`translate(${geom.midX.toFixed(1)}, ${geom.midY.toFixed(1)})`}
                            className="ade-sb-beam-pill-group"
                          >
                            <rect
                              x={-18}
                              y={-9}
                              width={36}
                              height={17}
                              rx={8.5}
                              className={`ade-sb-beam-pill-bg is-${intent.tone}`}
                            />
                            <text
                              textAnchor="middle"
                              y={2.5}
                              className={`ade-sb-beam-pill-txt is-${intent.tone}`}
                            >
                              {intent.label}
                            </text>
                          </g>
                        )}
                      </g>
                    );
                  });
                })()}
              </g>
            </svg>
          ) : graphMode === "arch" ? (
            <ModeArchitectureSvg
              mode={
                snapshot.members.length > 0 ? "swarm_board" : activeProfile?.mode || "swarm_board"
              }
              profile={activeProfile}
              snapshot={snapshot}
              emerged={frameState.emerged}
              activeArcs={activeMessageArcs}
              onSelectMember={(name) => handleNodeClick(name)}
            />
          ) : (
            <svg
              className="ade-sb-svg"
              data-testid="swarm-mentions-svg"
              viewBox={mentionsLayout.viewBox}
              role="img"
              aria-label="异构蜂群 @mention 交互拓扑图"
            >
              <defs>
                <marker
                  id={`${hiveUid}-topo-arrow`}
                  viewBox="0 0 8 8"
                  refX="6.5"
                  refY="4"
                  markerWidth="5.5"
                  markerHeight="5.5"
                  orient="auto-start-reverse"
                >
                  <path d="M 1 1.2 L 7 4 L 1 6.8 L 2.4 4 Z" className="ade-sb-arc-marker-sent" />
                </marker>
              </defs>

              <g className="ade-sb-topo-edges">
                {cumulativeEdges.map((edge) => {
                  const src = mentionsLayout.map.get(edge.from);
                  const dst = mentionsLayout.map.get(edge.to);
                  if (!src || !dst) return null;
                  const isCurrent = activeMessageArcs.some(
                    (a) => a.from === edge.from && a.to === edge.to
                  );
                  const edgeDimmed = Boolean(
                    selectedNodeId && edge.from !== selectedNodeId && edge.to !== selectedNodeId
                  );
                  const { bendSign, bendRatio } = resolveArcBend(
                    src,
                    dst,
                    edge.from < edge.to ? 1 : -1
                  );
                  const geom = computeQuadraticArc(
                    src.cx,
                    src.cy,
                    dst.cx,
                    dst.cy,
                    32,
                    34,
                    bendSign,
                    bendRatio
                  );
                  const strokeW = Math.min(3.2, 1.2 + edge.count * 0.35);
                  return (
                    <g key={`${edge.from}->${edge.to}`} className={edgeDimmed ? "is-dimmed" : ""}>
                      {isCurrent && <path d={geom.d} className="ade-sb-arc-glow is-sent" />}
                      <path
                        d={geom.d}
                        strokeWidth={isCurrent ? Math.max(2, strokeW) : strokeW}
                        className={`ade-sb-topo-edge ${
                          isCurrent ? "is-current" : edge.hasSystem ? "is-warn" : ""
                        }`}
                        markerEnd={isCurrent ? `url(#${hiveUid}-topo-arrow)` : undefined}
                      />
                      <g transform={`translate(${geom.midX.toFixed(1)}, ${geom.midY.toFixed(1)})`}>
                        <rect
                          x={-11}
                          y={-8}
                          width={22}
                          height={15}
                          rx={7.5}
                          className={`ade-sb-topo-pill-bg ${isCurrent ? "is-current" : ""}`}
                        />
                        <text
                          textAnchor="middle"
                          y={3}
                          className={`ade-sb-topo-pill-txt mono ${isCurrent ? "is-current" : ""}`}
                        >
                          ×{edge.count}
                        </text>
                      </g>
                    </g>
                  );
                })}
              </g>

              <g className="ade-sb-topo-nodes">
                {mentionsLayout.nodes.map((node) => {
                  const isSelected = selectedNodeId === node.id;
                  const isDimmed = Boolean(
                    selectedNeighborSet && !selectedNeighborSet.has(node.id)
                  );
                  const isComplete = node.isCoordinator
                    ? frameState.coordPct === 100 && frameState.totalEmerged > 0
                    : Boolean(node.em?.doneAtFrame);
                  const isWorking = !node.isCoordinator && Boolean(node.em?.workingAtFrame);
                  const isHighlighted =
                    activeSourceId === node.id || activeTargetSet.has(node.id);
                  const r = node.isCoordinator ? 32 : 26;
                  return (
                    <g
                      key={node.id}
                      className={`ade-sb-topo-node ${
                        isComplete ? "is-ok" : isWorking ? "is-working" : ""
                      } ${isHighlighted ? "is-highlighted" : ""} ${
                        isSelected ? "is-selected" : ""
                      } ${isDimmed ? "is-dimmed" : ""}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => handleNodeClick(node.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          handleNodeClick(node.id);
                        }
                      }}
                    >
                      <circle cx={node.cx} cy={node.cy} r={r} className="ade-sb-topo-circle" />
                      <SvgAgentMedallion
                        x={node.cx}
                        y={node.cy}
                        size={node.isCoordinator ? 32 : 25}
                        variant={node.isCoordinator ? "queen" : "worker"}
                        tone={node.tone}
                        role={node.em?.member.role}
                        name={node.em?.member.member_name}
                      />
                      <text
                        x={node.cx}
                        y={node.cy + r + 15}
                        textAnchor="middle"
                        className="ade-sb-hex-handle"
                      >
                        {node.isCoordinator ? pick("主协调器", "Coordinator") : `@${truncateLabel(node.id, 15)}`}
                      </text>
                      {!node.isCoordinator && node.em && (
                        <text
                          x={node.cx}
                          y={node.cy + r + 27}
                          textAnchor="middle"
                          className="ade-sb-hex-eng-txt mono"
                        >
                          {shortProviderBadge(node.em.member.provider_id)}
                        </text>
                      )}
                    </g>
                  );
                })}
              </g>
            </svg>
          )}
        </div>

        {/* Directly Steerable Member Contextual Action Bar */}
        {selectedMemberEntry && (() => {
          const m = selectedMemberEntry.member;
          const isPaused = m.state === "paused";
          const isQuarantined = m.state === "quarantined";
          const isTerminal = m.state === "pruned" || m.state === "done";
          const modelShort = formatModelChipLabel(m.model);
          return (
            <div
              className="ade-sb-ctx-bar"
              data-testid="swarm-graph-member-bar"
              role="region"
              aria-label={`@${m.member_name} 快捷操作`}
            >
              <div className="ade-sb-ctx-info">
                <AgentMedallion
                  variant="worker"
                  tone={getMemberBeeTone(m.member_name, m.role, selectedMemberEntry.idx)}
                  role={m.role}
                  name={m.member_name}
                  size={20}
                />
                <strong className="ade-sb-ctx-name mono">@{m.member_name}</strong>
                <div
                  className="ade-sb-ctx-meta mono"
                  title={`${m.provider_id}${m.model ? ` · ${m.model}` : ""}${
                    m.worktree_branch ? ` · ${m.worktree_branch}` : ""
                  }`}
                >
                  <HarnessAvatar providerId={m.provider_id} size={11} />
                  <span className="ade-sb-ctx-meta-text">
                    {m.provider_id}
                    {modelShort ? ` · ${modelShort}` : ""}
                  </span>
                  {m.worktree_branch && (
                    <span className="ade-sb-ctx-branch" title={m.worktree_path || m.worktree_branch}>
                      <GitBranch size={10.5} aria-hidden="true" />
                      <span className="ade-sb-ctx-branch-text">{m.worktree_branch}</span>
                    </span>
                  )}
                </div>
              </div>
              <div className="ade-sb-ctx-actions">
                {!readOnly && onMentionMember && !snapshot.closed && (
                  <button
                    type="button"
                    className="ade-sb-ctrl-btn is-accent-tint"
                    data-testid="swarm-ctx-mention"
                    onClick={() => onMentionMember(m.member_name)}
                  >
                    <MessageSquarePlus size={11.5} />
                    <span>@它发言</span>
                  </button>
                )}
                {m.sub_session_id && onOpenSubSession && (
                  <button
                    type="button"
                    className="ade-sb-ctrl-btn"
                    data-testid="swarm-ctx-subsession"
                    onClick={() => onOpenSubSession(m.sub_session_id)}
                  >
                    <ArrowUpRight size={11.5} />
                    <span>看子会话</span>
                  </button>
                )}
                {!readOnly && !isTerminal && onControlMember && (
                  <>
                    <button
                      type="button"
                      className="ade-sb-ctrl-btn"
                      data-testid="swarm-ctx-pause"
                      disabled={busyControlKey !== null}
                      onClick={() => onControlMember(isPaused ? "resume" : "pause", m.member_name)}
                    >
                      {isPaused ? <Play size={11} /> : <Pause size={11} />}
                      <span>{isPaused ? "恢复" : "暂停"}</span>
                    </button>
                    <button
                      type="button"
                      className="ade-sb-ctrl-btn is-warn-hover"
                      data-testid="swarm-ctx-quarantine"
                      disabled={busyControlKey !== null}
                      onClick={() =>
                        onControlMember(
                          isQuarantined ? "unquarantine" : "quarantine",
                          m.member_name
                        )
                      }
                    >
                      <ShieldAlert size={11} />
                      <span>{isQuarantined ? "解隔" : "隔离"}</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="ade-sb-ghost-ico"
                  title="取消选中"
                  aria-label="取消选中"
                  onClick={() => setSelectedNodeId(null)}
                >
                  <X size={12} />
                </button>
              </div>
            </div>
          );
        })()}

        {/* Crystal-Clear 4-State Semantic Legend */}
        <div className="ade-sb-legend" data-testid="swarm-graph-legend" aria-label="图谱状态图例">
          <span className="ade-sb-legend-item">
            <span className="ade-sb-legend-line is-ok" aria-hidden="true" />
            <span>已完成 / 就绪</span>
          </span>
          <span className="ade-sb-legend-item">
            <span className="ade-sb-legend-line is-sent" aria-hidden="true" />
            <span>执行中 / 消息流向</span>
          </span>
          <span className="ade-sb-legend-item">
            <span className="ade-sb-legend-line is-warn" aria-hidden="true" />
            <span>等待回应 / 暂停</span>
          </span>
          <span className="ade-sb-legend-item">
            <span className="ade-sb-legend-line is-danger" aria-hidden="true" />
            <span>熔断 / 已隔离</span>
          </span>
          <span className="ade-sb-legend-hint">拖动时间轴可回放蜂巢动态展开</span>
        </div>

        {/* Focused Editorial Message Card */}
        {focusedMsg ? (
          <article
            className={`ade-sb-focus-card ${
              focusedMsg.kind === "system" || focusedMsg.author === "system"
                ? "is-system"
                : focusedMsg.kind === "human" || focusedMsg.author === "human"
                  ? "is-human"
                  : ""
            }`}
            data-testid="swarm-graph-focused-msg"
          >
            <header className="ade-sb-focus-head">
              <div className="ade-sb-focus-route">
                <strong className="ade-sb-focus-author">{authorDisplayName(focusedMsg.author)}</strong>
                {focusedTargets.length > 0 && (
                  <>
                    <span className="ade-sb-focus-arrow" aria-hidden="true">
                      →
                    </span>
                    <span className="ade-sb-focus-targets mono">
                      {focusedTargets.map((t) => `@${t}`).join(" ")}
                    </span>
                  </>
                )}
                {(focusedMsg.kind === "system" ||
                  focusedMsg.kind === "human" ||
                  focusedMsg.kind === "verdict") && (
                  <span className={`ade-sb-kind-tag is-${focusedMsg.kind}`}>
                    {focusedMsg.kind === "system"
                      ? "熔断"
                      : focusedMsg.kind === "human"
                        ? "人工"
                        : "验收"}
                  </span>
                )}
              </div>
              <time className="ade-sb-focus-time mono" dateTime={focusedMsg.created_at}>
                #{focusedMsg.seq} · {formatClockHHMM(focusedMsg.created_at)}
              </time>
            </header>

            <div className="ade-sb-focus-body">
              <SwarmMarkdownBody body={focusedMsg.body || ""} onClickSeqRef={jumpToSeq} />
            </div>

            {focusedMsg.artifacts && focusedMsg.artifacts.length > 0 && (
              <footer className="ade-sb-focus-foot">
                <span className="ade-sb-foot-label">产物</span>
                {focusedMsg.artifacts.map((art, i) => (
                  <span key={`${art}-${i}`} className="ade-sb-foot-chip mono" title={art}>
                    {art}
                  </span>
                ))}
              </footer>
            )}
          </article>
        ) : (
          <div className="ade-sb-empty-inline">
            蜂群成员已就位，发布首条消息或点击成员蜂巢即可开始协作追踪。
          </div>
        )}
      </div>

      {composerSlot}
    </div>
  );
};
