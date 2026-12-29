import React, { useEffect, useId, useState } from "react";

export type PosterFlavor = "codex" | "zed" | "field";
export type PosterMotif = "threads" | "graphs" | "workbench" | "keys" | "current_view" | "keymap" | "welcome";

export interface EditorialPosterStageProps {
  variant: "split" | "banner";
  motif: PosterMotif;
  chapterNum?: string;
  chapterTag?: string;
  headline?: string;
  subtitle?: string;
  colophon?: string;
  footerNote?: string;
  flavor?: PosterFlavor;
  className?: string;
}

interface PosterPalette {
  bgStart: string;
  bgMid: string;
  bgEnd: string;
  ink: string;
  inkMuted: string;
  inkFaint: string;
  line: string;
  lineStrong: string;
  primary: string;
  secondary: string;
  tertiary: string;
  glowA: string;
  glowB: string;
  glowC: string;
  watermark: string;
  grainOpacity: number;
}

function mapStyleToFlavor(style: string | null | undefined): PosterFlavor {
  if (style === "graphite") return "zed";
  if (style === "google") return "field";
  return "codex";
}

function readDocTheme(): { theme: "dark" | "light"; style: string } {
  if (typeof document === "undefined") {
    return { theme: "dark", style: "apple" };
  }
  const el = document.documentElement;
  const theme = el.getAttribute("data-theme") === "light" ? "light" : "dark";
  const style = el.getAttribute("data-style") || "apple";
  return { theme, style };
}

function getPalette(flavor: PosterFlavor, theme: "dark" | "light"): PosterPalette {
  const isLight = theme === "light";
  if (flavor === "codex") {
    return isLight
      ? {
          bgStart: "#f7f2e9",
          bgMid: "#efe6d8",
          bgEnd: "#f4ede2",
          ink: "#1e1a16",
          inkMuted: "rgba(30, 26, 22, 0.66)",
          inkFaint: "rgba(30, 26, 22, 0.34)",
          line: "rgba(30, 26, 22, 0.14)",
          lineStrong: "rgba(30, 26, 22, 0.28)",
          primary: "#c45b39",
          secondary: "#3e7d5d",
          tertiary: "#3f62a8",
          glowA: "rgba(196, 91, 57, 0.16)",
          glowB: "rgba(62, 125, 93, 0.14)",
          glowC: "rgba(63, 98, 168, 0.12)",
          watermark: "rgba(30, 26, 22, 0.065)",
          grainOpacity: 0.045,
        }
      : {
          bgStart: "#181412",
          bgMid: "#1e1814",
          bgEnd: "#12141a",
          ink: "#f3ece1",
          inkMuted: "rgba(243, 236, 225, 0.66)",
          inkFaint: "rgba(243, 236, 225, 0.34)",
          line: "rgba(243, 236, 225, 0.14)",
          lineStrong: "rgba(243, 236, 225, 0.28)",
          primary: "#de7c5a",
          secondary: "#78ae8e",
          tertiary: "#7498dc",
          glowA: "rgba(222, 124, 90, 0.22)",
          glowB: "rgba(120, 174, 142, 0.16)",
          glowC: "rgba(116, 152, 220, 0.16)",
          watermark: "rgba(243, 236, 225, 0.065)",
          grainOpacity: 0.06,
        };
  }
  if (flavor === "zed") {
    return isLight
      ? {
          bgStart: "#eef4fb",
          bgMid: "#e5eef9",
          bgEnd: "#f3f7fc",
          ink: "#0f213a",
          inkMuted: "rgba(15, 33, 58, 0.66)",
          inkFaint: "rgba(15, 33, 58, 0.34)",
          line: "rgba(29, 95, 214, 0.14)",
          lineStrong: "rgba(29, 95, 214, 0.3)",
          primary: "#1d5fd6",
          secondary: "#0891b2",
          tertiary: "#4f46e5",
          glowA: "rgba(29, 95, 214, 0.15)",
          glowB: "rgba(8, 145, 178, 0.14)",
          glowC: "rgba(79, 70, 229, 0.1)",
          watermark: "rgba(15, 33, 58, 0.06)",
          grainOpacity: 0.03,
        }
      : {
          bgStart: "#0c1421",
          bgMid: "#101d31",
          bgEnd: "#09101a",
          ink: "#e6f0ff",
          inkMuted: "rgba(202, 222, 249, 0.68)",
          inkFaint: "rgba(202, 222, 249, 0.36)",
          line: "rgba(91, 156, 246, 0.16)",
          lineStrong: "rgba(91, 156, 246, 0.34)",
          primary: "#5b9cf6",
          secondary: "#22d3ee",
          tertiary: "#818cf8",
          glowA: "rgba(91, 156, 246, 0.24)",
          glowB: "rgba(34, 211, 238, 0.18)",
          glowC: "rgba(129, 140, 248, 0.16)",
          watermark: "rgba(230, 240, 255, 0.065)",
          grainOpacity: 0.04,
        };
  }
  // "field" — minimal color-field light aura + serif numeral watermark
  return isLight
    ? {
        bgStart: "#f6f7fb",
        bgMid: "#f2f4fa",
        bgEnd: "#f9f7f4",
        ink: "#121826",
        inkMuted: "rgba(18, 24, 38, 0.64)",
        inkFaint: "rgba(18, 24, 38, 0.34)",
        line: "rgba(18, 24, 38, 0.12)",
        lineStrong: "rgba(18, 24, 38, 0.24)",
        primary: "#2563eb",
        secondary: "#7c3aed",
        tertiary: "#0d9488",
        glowA: "rgba(59, 130, 246, 0.17)",
        glowB: "rgba(139, 92, 246, 0.14)",
        glowC: "rgba(13, 148, 136, 0.12)",
        watermark: "rgba(18, 24, 38, 0.065)",
        grainOpacity: 0.035,
      }
    : {
        bgStart: "#10121b",
        bgMid: "#141826",
        bgEnd: "#10141c",
        ink: "#eff2f8",
        inkMuted: "rgba(239, 242, 248, 0.66)",
        inkFaint: "rgba(239, 242, 248, 0.34)",
        line: "rgba(239, 242, 248, 0.13)",
        lineStrong: "rgba(239, 242, 248, 0.26)",
        primary: "#60a5fa",
        secondary: "#a78bfa",
        tertiary: "#2dd4bf",
        glowA: "rgba(96, 165, 250, 0.24)",
        glowB: "rgba(167, 139, 250, 0.2)",
        glowC: "rgba(45, 212, 191, 0.16)",
        watermark: "rgba(239, 242, 248, 0.075)",
        grainOpacity: 0.045,
      };
}

const SplitMotifArtwork: React.FC<{
  motif: PosterMotif;
  flavor: PosterFlavor;
  p: PosterPalette;
  uid: string;
}> = ({ motif, flavor, p, uid }) => {
  const animKey = `${flavor}-${motif}`;
  if (motif === "threads") {
    return (
      <g className="ade-poster-motif-group" key={animKey}>
        {/* Coordinate hairlines */}
        <line x1="56" y1="26" x2="56" y2="236" stroke={p.line} strokeWidth="1" strokeDasharray="2 4" />
        <line x1="264" y1="26" x2="264" y2="236" stroke={p.line} strokeWidth="1" strokeDasharray="2 4" />
        <line x1="36" y1="132" x2="284" y2="132" stroke={p.line} strokeWidth="0.9" />

        {/* Main trunk */}
        <path
          d="M 92 226 L 92 44"
          fill="none"
          stroke={p.lineStrong}
          strokeWidth="1.8"
          strokeLinecap="round"
        />

        {/* Isolated worktree branch A */}
        <path
          d="M 92 198 C 92 162, 168 164, 168 128 C 168 94, 132 88, 92 66"
          fill="none"
          stroke={p.primary}
          strokeWidth="1.9"
          strokeLinecap="round"
        />

        {/* Isolated worktree branch B */}
        <path
          d="M 92 178 C 122 174, 224 166, 224 118 C 224 76, 166 70, 92 66"
          fill="none"
          stroke={p.secondary}
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeDasharray="5 4"
        />

        {/* Subtle review arc */}
        <path
          d="M 168 128 C 194 128, 206 122, 224 118"
          fill="none"
          stroke={p.tertiary}
          strokeWidth="1.1"
          strokeDasharray="2 3"
        />

        {/* Commit dots */}
        <circle cx="92" cy="198" r="4" fill={p.bgStart} stroke={p.lineStrong} strokeWidth="1.5" />
        <circle cx="92" cy="178" r="3.5" fill={p.bgStart} stroke={p.secondary} strokeWidth="1.4" />
        <circle cx="92" cy="132" r="3.2" fill={p.inkMuted} />
        <circle cx="168" cy="128" r="4.5" fill={p.bgStart} stroke={p.primary} strokeWidth="1.8" />
        <circle cx="224" cy="118" r="4" fill={p.bgStart} stroke={p.secondary} strokeWidth="1.6" />

        {/* Highlighted Merge Aperture */}
        <circle cx="92" cy="66" r="20" fill={`url(#${uid}-merge-halo)`} />
        <circle cx="92" cy="66" r="11" fill="none" stroke={p.primary} strokeWidth="1.1" strokeDasharray="3 2.5" />
        <circle cx="92" cy="66" r="5.5" fill={p.primary} />
        <circle cx="92" cy="66" r="2.2" fill={p.bgStart} />

        {/* Clean registration ticks */}
        <path d="M 180 128 L 194 128 M 234 118 L 246 118" stroke={p.lineStrong} strokeWidth="1" strokeLinecap="round" />
        <path d="M 106 66 L 122 66" stroke={p.primary} strokeWidth="1.1" strokeLinecap="round" opacity="0.65" />
      </g>
    );
  }

  if (motif === "graphs") {
    return (
      <g className="ade-poster-motif-group" key={animKey}>
        {/* Stepped deterministic orthogonal routes */}
        <path
          d="M 76 62 L 138 62 Q 146 62 146 70 L 146 116 Q 146 124 154 124 L 182 124"
          fill="none"
          stroke={p.lineStrong}
          strokeWidth="1.6"
        />
        <path
          d="M 76 124 L 182 124"
          fill="none"
          stroke={p.primary}
          strokeWidth="1.7"
        />
        <path
          d="M 218 124 L 246 124 Q 254 124 254 132 L 254 180 Q 254 188 246 188 L 194 188"
          fill="none"
          stroke={p.secondary}
          strokeWidth="1.6"
        />

        {/* Rework dashed feedback arc */}
        <path
          d="M 200 144 C 200 184, 108 206, 76 144"
          fill="none"
          stroke={p.tertiary}
          strokeWidth="1.3"
          strokeDasharray="4 4"
        />
        <polygon points="73,146 77,139 81,146" fill={p.tertiary} />

        {/* Node 1: Script / Deterministic */}
        <rect x="44" y="48" width="32" height="28" rx="6" fill={p.bgStart} stroke={p.lineStrong} strokeWidth="1.4" />
        <line x1="53" y1="59" x2="67" y2="59" stroke={p.inkMuted} strokeWidth="1.4" strokeLinecap="round" />
        <line x1="53" y1="65" x2="62" y2="65" stroke={p.inkFaint} strokeWidth="1.4" strokeLinecap="round" />

        {/* Node 2: Tool / Check */}
        <rect x="44" y="110" width="32" height="28" rx="6" fill={p.bgStart} stroke={p.primary} strokeWidth="1.5" />
        <circle cx="60" cy="124" r="4.5" fill="none" stroke={p.primary} strokeWidth="1.4" />

        {/* Glowing L2 Hard Gate Aperture */}
        <circle cx="200" cy="124" r="28" fill={`url(#${uid}-merge-halo)`} />
        <circle cx="200" cy="124" r="18" fill={p.bgStart} stroke={p.primary} strokeWidth="1.6" />
        <circle cx="200" cy="124" r="13" fill="none" stroke={p.primary} strokeWidth="0.9" strokeDasharray="2.5 2.5" />
        {/* Gate aperture crosshairs */}
        <line x1="200" y1="98" x2="200" y2="105" stroke={p.lineStrong} strokeWidth="1.1" />
        <line x1="200" y1="143" x2="200" y2="150" stroke={p.lineStrong} strokeWidth="1.1" />
        <text
          x="200"
          y="127.5"
          textAnchor="middle"
          fill={p.ink}
          fontSize="9.5"
          fontWeight="600"
          fontFamily="var(--font-mono)"
          letterSpacing="0.06em"
        >
          L2
        </text>

        {/* Node 3: Verified Artifact Output */}
        <rect x="144" y="174" width="50" height="28" rx="6" fill={p.bgStart} stroke={p.secondary} strokeWidth="1.5" />
        <circle cx="158" cy="188" r="3" fill={p.secondary} />
        <path
          d="M 168 188.5 L 172.5 193 L 182 183"
          fill="none"
          stroke={p.secondary}
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    );
  }

  if (motif === "workbench") {
    return (
      <g className="ade-poster-motif-group" key={animKey}>
        {/* Subtle architectural alignment guides */}
        <line x1="46" y1="54" x2="274" y2="54" stroke={p.line} strokeWidth="0.9" strokeDasharray="2 4" />
        <line x1="46" y1="204" x2="274" y2="204" stroke={p.line} strokeWidth="0.9" strokeDasharray="2 4" />

        {/* Back plane: Multi-Project Program Matrix */}
        <rect x="52" y="64" width="128" height="96" rx="8" fill={p.bgStart} stroke={p.lineStrong} strokeWidth="1.3" />
        <line x1="52" y1="84" x2="180" y2="84" stroke={p.line} strokeWidth="1" />
        <circle cx="65" cy="74" r="2.4" fill={p.inkFaint} />
        <circle cx="74" cy="74" r="2.4" fill={p.inkFaint} />
        <line x1="66" y1="102" x2="144" y2="102" stroke={p.lineStrong} strokeWidth="1.4" strokeLinecap="round" />
        <line x1="66" y1="116" x2="122" y2="116" stroke={p.line} strokeWidth="1.4" strokeLinecap="round" />
        <line x1="66" y1="130" x2="132" y2="130" stroke={p.line} strokeWidth="1.4" strokeLinecap="round" />
        <line x1="66" y1="144" x2="104" y2="144" stroke={p.line} strokeWidth="1.2" strokeLinecap="round" opacity="0.7" />

        {/* Interlocking foreground plane: Project Mode & Extension Stage */}
        <rect x="136" y="100" width="134" height="96" rx="8" fill={p.bgMid} stroke={p.primary} strokeWidth="1.6" />
        <line x1="136" y1="120" x2="270" y2="120" stroke={p.line} strokeWidth="1" />
        <circle cx="150" cy="110" r="2.6" fill={p.primary} />
        <circle cx="160" cy="110" r="2.6" fill={p.secondary} />
        {/* Split view representation inside plane */}
        <rect x="148" y="130" width="38" height="52" rx="4" fill="none" stroke={p.lineStrong} strokeWidth="1.1" />
        <rect x="194" y="130" width="64" height="24" rx="4" fill="none" stroke={p.secondary} strokeWidth="1.2" />
        <rect x="194" y="160" width="64" height="22" rx="4" fill="none" stroke={p.line} strokeWidth="1.1" />

        {/* Sync vector bridge between interlocking planes */}
        <path
          d="M 118 160 C 118 182, 130 184, 146 184"
          fill="none"
          stroke={p.tertiary}
          strokeWidth="1.4"
          strokeDasharray="3 3"
        />
        <circle cx="118" cy="160" r="3.5" fill={p.tertiary} />
        <circle cx="148" cy="184" r="3.5" fill={p.primary} />
      </g>
    );
  }

  if (motif === "keys") {
    return (
      <g className="ade-poster-motif-group" key={animKey}>
        {/* Matrix baseline */}
        <line x1="42" y1="176" x2="278" y2="176" stroke={p.line} strokeWidth="0.9" />

        {/* Keycap 1: Ctrl */}
        <rect x="52" y="76" width="68" height="44" rx="8" fill={p.bgStart} stroke={p.lineStrong} strokeWidth="1.4" />
        <rect x="56" y="80" width="60" height="34" rx="5" fill="none" stroke={p.line} strokeWidth="0.9" />
        <text x="86" y="101" textAnchor="middle" fill={p.ink} fontSize="11" fontFamily="var(--font-mono)" fontWeight="600">
          Ctrl
        </text>

        {/* Plus connector */}
        <line x1="128" y1="98" x2="138" y2="98" stroke={p.inkFaint} strokeWidth="1.2" />
        <line x1="133" y1="93" x2="133" y2="103" stroke={p.inkFaint} strokeWidth="1.2" />

        {/* Keycap 2: K (accented) */}
        <rect x="146" y="76" width="46" height="44" rx="8" fill={p.bgMid} stroke={p.primary} strokeWidth="1.6" />
        <text x="169" y="102" textAnchor="middle" fill={p.primary} fontSize="13" fontFamily="var(--font-mono)" fontWeight="650">
          K
        </text>

        {/* Keycap 3: Z */}
        <rect x="204" y="76" width="46" height="44" rx="8" fill={p.bgStart} stroke={p.secondary} strokeWidth="1.5" />
        <text x="227" y="102" textAnchor="middle" fill={p.secondary} fontSize="13" fontFamily="var(--font-mono)" fontWeight="650">
          Z
        </text>

        {/* Bottom row: UNDO pill cap */}
        <rect x="104" y="136" width="112" height="32" rx="7" fill={p.bgStart} stroke={p.lineStrong} strokeWidth="1.3" />
        <text
          x="160"
          y="156"
          textAnchor="middle"
          fill={p.inkMuted}
          fontSize="9.5"
          fontFamily="var(--font-mono)"
          letterSpacing="0.16em"
        >
          UNDO · REDO
        </text>

        {/* Reversible undo return arc */}
        <path
          d="M 227 124 C 227 152, 232 196, 158 196 C 110 196, 86 174, 86 130"
          fill="none"
          stroke={p.tertiary}
          strokeWidth="1.3"
          strokeDasharray="4 3.5"
        />
        <polygon points="82.5,132 86,125 89.5,132" fill={p.tertiary} />
      </g>
    );
  }

  if (motif === "current_view") {
    return (
      <g className="ade-poster-motif-group" key={animKey}>
        {/* Blueprint alignment guides */}
        <line x1="28" y1="54" x2="292" y2="54" stroke={p.line} strokeWidth="0.9" strokeDasharray="2 4" />
        <line x1="28" y1="208" x2="292" y2="208" stroke={p.line} strokeWidth="0.9" strokeDasharray="2 4" />

        {/* Outer desktop studio shell frame */}
        <rect x="44" y="60" width="232" height="142" rx="10" fill={p.bgStart} stroke={p.lineStrong} strokeWidth="1.4" />
        {/* Window top bar */}
        <line x1="44" y1="82" x2="276" y2="82" stroke={p.line} strokeWidth="1" />
        <circle cx="58" cy="71" r="2.5" fill={p.inkFaint} />
        <circle cx="67" cy="71" r="2.5" fill={p.inkFaint} />
        <circle cx="76" cy="71" r="2.5" fill={p.inkFaint} />
        <rect x="218" y="67.5" width="44" height="7" rx="3.5" fill="none" stroke={p.lineStrong} strokeWidth="1" />

        {/* Left navigation rail with active item indicator */}
        <line x1="98" y1="82" x2="98" y2="202" stroke={p.line} strokeWidth="1" />
        <rect x="54" y="94" width="34" height="9" rx="3.5" fill={p.glowA} stroke={p.primary} strokeWidth="1.2" />
        <line x1="56" y1="115" x2="84" y2="115" stroke={p.lineStrong} strokeWidth="1.4" strokeLinecap="round" />
        <line x1="56" y1="127" x2="78" y2="127" stroke={p.line} strokeWidth="1.4" strokeLinecap="round" />
        <line x1="56" y1="139" x2="86" y2="139" stroke={p.line} strokeWidth="1.4" strokeLinecap="round" />
        <line x1="56" y1="184" x2="74" y2="184" stroke={p.line} strokeWidth="1.3" strokeLinecap="round" />

        {/* Active focal viewport panel + precision reticle */}
        <rect x="110" y="94" width="106" height="96" rx="7" fill={p.bgMid} stroke={p.primary} strokeWidth="1.5" />
        <circle cx="163" cy="134" r="26" fill={`url(#${uid}-merge-halo)`} />
        <circle cx="163" cy="134" r="15" fill="none" stroke={p.primary} strokeWidth="1.2" strokeDasharray="3 2.5" />
        <circle cx="163" cy="134" r="4.5" fill={p.primary} />
        <line x1="163" y1="108" x2="163" y2="116" stroke={p.secondary} strokeWidth="1.1" strokeLinecap="round" />
        <line x1="163" y1="152" x2="163" y2="160" stroke={p.secondary} strokeWidth="1.1" strokeLinecap="round" />
        <line x1="137" y1="134" x2="145" y2="134" stroke={p.secondary} strokeWidth="1.1" strokeLinecap="round" />
        <line x1="181" y1="134" x2="189" y2="134" stroke={p.secondary} strokeWidth="1.1" strokeLinecap="round" />
        {/* Bottom docked composer hint inside active viewport */}
        <rect x="120" y="168" width="86" height="14" rx="4" fill={p.bgStart} stroke={p.lineStrong} strokeWidth="1.1" />
        <circle cx="198" cy="175" r="2.8" fill={p.secondary} />

        {/* Right auxiliary drawer column */}
        <rect x="224" y="94" width="40" height="96" rx="6" fill="none" stroke={p.lineStrong} strokeWidth="1.1" strokeDasharray="3 3" />
        <line x1="232" y1="108" x2="256" y2="108" stroke={p.secondary} strokeWidth="1.3" strokeLinecap="round" />
        <line x1="232" y1="120" x2="252" y2="120" stroke={p.line} strokeWidth="1.3" strokeLinecap="round" />
        <line x1="232" y1="132" x2="254" y2="132" stroke={p.line} strokeWidth="1.3" strokeLinecap="round" />

        {/* Corner framing ticks */}
        <path d="M 34 60 L 34 72 M 34 60 L 42 60" stroke={p.secondary} strokeWidth="1.2" strokeLinecap="round" />
        <path d="M 286 202 L 286 190 M 286 202 L 278 202" stroke={p.primary} strokeWidth="1.2" strokeLinecap="round" />
      </g>
    );
  }

  if (motif === "keymap") {
    return (
      <g className="ade-poster-motif-group" key={animKey}>
        {/* Precision outer keybed deck */}
        <rect x="36" y="54" width="248" height="152" rx="14" fill={p.bgStart} stroke={p.lineStrong} strokeWidth="1.3" />
        <rect x="42" y="60" width="236" height="140" rx="10" fill="none" stroke={p.line} strokeWidth="0.9" />

        {/* Row 1: Global command row (Ctrl + K glowing + / + B) */}
        <circle cx="144" cy="92" r="34" fill={`url(#${uid}-merge-halo)`} />
        <rect x="54" y="74" width="58" height="34" rx="7" fill={p.bgMid} stroke={p.lineStrong} strokeWidth="1.3" />
        <text x="83" y="95" textAnchor="middle" fill={p.ink} fontSize="10.5" fontFamily="var(--font-mono)" fontWeight="600">
          Ctrl
        </text>
        <rect x="120" y="74" width="46" height="34" rx="7" fill={p.bgMid} stroke={p.primary} strokeWidth="1.65" />
        <text x="143" y="96" textAnchor="middle" fill={p.primary} fontSize="12.5" fontFamily="var(--font-mono)" fontWeight="650">
          K
        </text>
        <rect x="174" y="74" width="42" height="34" rx="7" fill={p.bgStart} stroke={p.secondary} strokeWidth="1.35" />
        <text x="195" y="95" textAnchor="middle" fill={p.secondary} fontSize="11.5" fontFamily="var(--font-mono)" fontWeight="600">
          /
        </text>
        <rect x="224" y="74" width="42" height="34" rx="7" fill={p.bgStart} stroke={p.lineStrong} strokeWidth="1.2" />
        <text x="245" y="95" textAnchor="middle" fill={p.inkMuted} fontSize="11" fontFamily="var(--font-mono)" fontWeight="550">
          B
        </text>

        {/* Row 2: Canvas & thread action caps */}
        <rect x="54" y="116" width="46" height="32" rx="7" fill={p.bgStart} stroke={p.lineStrong} strokeWidth="1.2" />
        <text x="77" y="136" textAnchor="middle" fill={p.inkMuted} fontSize="10" fontFamily="var(--font-mono)" fontWeight="550">
          Alt
        </text>
        <rect x="108" y="116" width="34" height="32" rx="7" fill={p.bgStart} stroke={p.tertiary} strokeWidth="1.35" />
        <text x="125" y="136" textAnchor="middle" fill={p.tertiary} fontSize="11" fontFamily="var(--font-mono)" fontWeight="600">
          Z
        </text>
        <rect x="150" y="116" width="34" height="32" rx="7" fill={p.bgStart} stroke={p.lineStrong} strokeWidth="1.2" />
        <text x="167" y="136" textAnchor="middle" fill={p.inkMuted} fontSize="11" fontFamily="var(--font-mono)">
          I
        </text>
        <rect x="192" y="116" width="34" height="32" rx="7" fill={p.bgStart} stroke={p.lineStrong} strokeWidth="1.2" />
        <text x="209" y="136" textAnchor="middle" fill={p.inkMuted} fontSize="11" fontFamily="var(--font-mono)">
          D
        </text>
        <rect x="234" y="116" width="32" height="32" rx="7" fill={p.bgStart} stroke={p.lineStrong} strokeWidth="1.2" />
        <text x="250" y="136" textAnchor="middle" fill={p.inkMuted} fontSize="11" fontFamily="var(--font-mono)">
          S
        </text>

        {/* Row 3: Command bar & Esc */}
        <rect x="54" y="156" width="52" height="28" rx="6.5" fill={p.bgStart} stroke={p.lineStrong} strokeWidth="1.2" />
        <text x="80" y="174" textAnchor="middle" fill={p.inkMuted} fontSize="9.5" fontFamily="var(--font-mono)" fontWeight="550">
          Esc
        </text>
        <rect x="114" y="156" width="106" height="28" rx="6.5" fill={p.bgMid} stroke={p.lineStrong} strokeWidth="1.2" />
        <line x1="146" y1="170" x2="188" y2="170" stroke={p.primary} strokeWidth="1.6" strokeLinecap="round" opacity="0.72" />
        <rect x="228" y="156" width="38" height="28" rx="6.5" fill={p.bgStart} stroke={p.secondary} strokeWidth="1.25" />
        <text x="247" y="174" textAnchor="middle" fill={p.secondary} fontSize="10" fontFamily="var(--font-mono)" fontWeight="600">
          ↵
        </text>

        {/* Top calibration ticks */}
        <line x1="56" y1="42" x2="108" y2="42" stroke={p.primary} strokeWidth="1.2" strokeLinecap="round" opacity="0.65" />
        <line x1="212" y1="218" x2="264" y2="218" stroke={p.secondary} strokeWidth="1.2" strokeLinecap="round" opacity="0.65" />
      </g>
    );
  }

  // Fallback "welcome" motif for split view
  return (
    <g className="ade-poster-motif-group" key={animKey}>
      <path
        d="M 42 184 C 102 184, 128 84, 210 84 C 244 84, 266 104, 282 126"
        fill="none"
        stroke={p.primary}
        strokeWidth="1.8"
      />
      <circle cx="210" cy="84" r="6" fill={p.primary} />
      <circle cx="210" cy="84" r="14" fill="none" stroke={p.primary} strokeWidth="1" strokeDasharray="3 3" />
    </g>
  );
};

export const EditorialPosterStage: React.FC<EditorialPosterStageProps> = ({
  variant,
  motif,
  chapterNum,
  chapterTag,
  headline,
  subtitle,
  colophon,
  footerNote,
  flavor: controlledFlavor,
  className = "",
}) => {
  const uid = useId().replace(/:/g, "");
  const [docMeta, setDocMeta] = useState<{ theme: "dark" | "light"; style: string }>(() => readDocTheme());

  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => setDocMeta(readDocTheme());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-style"],
    });
    return () => {
      observer.disconnect();
    };
  }, []);

  const activeFlavor: PosterFlavor = controlledFlavor ?? mapStyleToFlavor(docMeta.style);
  const p = getPalette(activeFlavor, docMeta.theme);

  if (variant === "banner") {
    return (
      <section
        className={`ade-editorial-poster is-banner is-flavor-${activeFlavor} ${className}`.trim()}
        data-poster-flavor={activeFlavor}
        data-poster-tone={docMeta.theme}
        style={{
          background: `linear-gradient(128deg, ${p.bgStart} 0%, ${p.bgMid} 54%, ${p.bgEnd} 100%)`,
          color: p.ink,
        }}
      >
        {/* Atmospheric full-bleed SVG backdrop & right-side geometric trajectory */}
        <svg
          className="ade-poster-banner-svg"
          viewBox="0 0 720 132"
          preserveAspectRatio="xMaxYMid slice"
          aria-hidden="true"
        >
          <defs>
            <radialGradient id={`${uid}-ba`} cx="82%" cy="22%" r="54%">
              <stop offset="0%" stopColor={p.glowA} />
              <stop offset="100%" stopColor="transparent" />
            </radialGradient>
            <radialGradient id={`${uid}-bb`} cx="64%" cy="94%" r="48%">
              <stop offset="0%" stopColor={p.glowB} />
              <stop offset="100%" stopColor="transparent" />
            </radialGradient>
            <pattern id={`${uid}-bgrid`} width="22" height="22" patternUnits="userSpaceOnUse">
              <path d="M 22 0 L 0 0 0 22" fill="none" stroke={p.line} strokeWidth="0.7" />
            </pattern>
            <filter id={`${uid}-bgrain`}>
              <feTurbulence type="fractalNoise" baseFrequency="0.82" numOctaves="2" stitchTiles="stitch" />
            </filter>
          </defs>

          <rect width="720" height="132" fill={`url(#${uid}-ba)`} />
          <rect width="720" height="132" fill={`url(#${uid}-bb)`} />

          {activeFlavor === "zed" && (
            <rect x="340" y="0" width="380" height="132" fill={`url(#${uid}-bgrid)`} opacity="0.72" />
          )}

          {activeFlavor === "codex" && (
            <g opacity="0.75">
              <circle cx="628" cy="66" r="88" fill="none" stroke={p.line} strokeWidth="0.9" />
              <circle cx="628" cy="66" r="56" fill="none" stroke={p.line} strokeWidth="0.85" strokeDasharray="3 4" />
            </g>
          )}

          {activeFlavor === "field" && (
            <text
              x="676"
              y="108"
              textAnchor="end"
              fill={p.watermark}
              fontSize="94"
              fontFamily='Georgia, "Times New Roman", serif'
              fontStyle="italic"
            >
              01
            </text>
          )}

          {/* Horizontal trajectory arc on the right */}
          <g className="ade-poster-banner-art-g">
            <line x1="420" y1="92" x2="696" y2="92" stroke={p.line} strokeWidth="0.9" strokeDasharray="2 4" />
            <path
              d="M 432 104 C 488 104, 514 40, 588 40 C 632 40, 658 58, 692 58"
              fill="none"
              stroke={p.primary}
              strokeWidth="1.6"
              strokeLinecap="round"
            />
            <path
              d="M 456 108 C 512 96, 542 70, 588 40 C 618 68, 650 82, 692 82"
              fill="none"
              stroke={p.secondary}
              strokeWidth="1.15"
              strokeDasharray="4 4"
            />
            {/* Calibration nodes */}
            <circle cx="486" cy="92" r="3" fill={p.bgStart} stroke={p.lineStrong} strokeWidth="1.2" />
            <circle cx="588" cy="40" r="11" fill="none" stroke={p.primary} strokeWidth="0.95" strokeDasharray="2.5 2.5" />
            <circle cx="588" cy="40" r="4.2" fill={p.primary} />
            <circle cx="660" cy="57" r="3" fill={p.secondary} />
            {/* Registration ticks */}
            <path d="M 678 20 L 686 20 M 682 16 L 682 24" stroke={p.lineStrong} strokeWidth="0.9" />
          </g>

          <rect
            className="ade-poster-grain-rect"
            width="720"
            height="132"
            filter={`url(#${uid}-bgrain)`}
            opacity={p.grainOpacity}
          />
        </svg>

        <div className="ade-poster-banner-copy">
          {colophon && (
            <div className="ade-poster-colophon" style={{ color: p.inkMuted }}>
              <span className="ade-poster-colophon-dot" style={{ background: p.primary }} aria-hidden="true" />
              <span className="ade-poster-colophon-text" title={colophon}>
                {colophon}
              </span>
            </div>
          )}
          {headline && (
            <h1 className="ade-poster-banner-title" style={{ color: p.ink }}>
              {headline}
            </h1>
          )}
          {subtitle && (
            <p className="ade-poster-banner-sub" style={{ color: p.inkMuted }}>
              {subtitle}
            </p>
          )}
        </div>
      </section>
    );
  }

  // variant === "split": Full-bleed vertical editorial poster for QuickGuideModal left 43%
  return (
    <aside
      className={`ade-editorial-poster is-split is-flavor-${activeFlavor} ${className}`.trim()}
      data-poster-flavor={activeFlavor}
      data-poster-tone={docMeta.theme}
      aria-label="概念导览视觉海报"
      style={{
        background: `linear-gradient(162deg, ${p.bgStart} 0%, ${p.bgMid} 52%, ${p.bgEnd} 100%)`,
        color: p.ink,
      }}
    >
      {/* Full-bleed atmospheric backdrop */}
      <svg
        className="ade-poster-bg-svg"
        viewBox="0 0 360 560"
        preserveAspectRatio="xMidYMid slice"
        aria-hidden="true"
      >
        <defs>
          <radialGradient id={`${uid}-ga`} cx="24%" cy="18%" r="62%">
            <stop offset="0%" stopColor={p.glowA} />
            <stop offset="100%" stopColor="transparent" />
          </radialGradient>
          <radialGradient id={`${uid}-gb`} cx="82%" cy="76%" r="58%">
            <stop offset="0%" stopColor={p.glowB} />
            <stop offset="100%" stopColor="transparent" />
          </radialGradient>
          <radialGradient id={`${uid}-gc`} cx="46%" cy="54%" r="50%">
            <stop offset="0%" stopColor={p.glowC} />
            <stop offset="100%" stopColor="transparent" />
          </radialGradient>
          <pattern id={`${uid}-grid`} width="24" height="24" patternUnits="userSpaceOnUse">
            <path d="M 24 0 L 0 0 0 24" fill="none" stroke={p.line} strokeWidth="0.75" />
          </pattern>
          <filter id={`${uid}-grain`}>
            <feTurbulence type="fractalNoise" baseFrequency="0.82" numOctaves="3" stitchTiles="stitch" />
          </filter>
        </defs>

        <rect width="360" height="560" fill={`url(#${uid}-ga)`} />
        <rect width="360" height="560" fill={`url(#${uid}-gb)`} />
        <rect width="360" height="560" fill={`url(#${uid}-gc)`} />

        {/* Codex: concentric orbital hairlines & registration marks */}
        {activeFlavor === "codex" && (
          <g className="ade-poster-bg-layer" key="bg-codex">
            <circle cx="180" cy="264" r="144" fill="none" stroke={p.line} strokeWidth="0.9" />
            <circle cx="180" cy="264" r="102" fill="none" stroke={p.line} strokeWidth="0.85" strokeDasharray="3 5" />
            <circle cx="180" cy="264" r="188" fill="none" stroke={p.line} strokeWidth="0.7" opacity="0.6" />
            <path d="M 24 264 L 36 264 M 324 264 L 336 264" stroke={p.lineStrong} strokeWidth="0.9" />
          </g>
        )}

        {/* Zed: 1px isometric & orthogonal drafting grid + prism diagonal */}
        {activeFlavor === "zed" && (
          <g className="ade-poster-bg-layer" key="bg-zed">
            <rect width="360" height="560" fill={`url(#${uid}-grid)`} opacity="0.82" />
            <line x1="0" y1="430" x2="360" y2="110" stroke={p.secondary} strokeWidth="0.9" opacity="0.34" />
            <line x1="0" y1="442" x2="360" y2="122" stroke={p.primary} strokeWidth="0.7" opacity="0.28" />
            <path d="M 24 44 L 34 44 M 29 39 L 29 49" stroke={p.lineStrong} strokeWidth="1" />
            <path d="M 326 512 L 336 512 M 331 507 L 331 517" stroke={p.lineStrong} strokeWidth="1" />
          </g>
        )}

        {/* Field: oversized serif chapter numeral watermark + floating nodes */}
        {activeFlavor === "field" && (
          <g className="ade-poster-bg-layer" key="bg-field">
            <text
              x="332"
              y="386"
              textAnchor="end"
              fill={p.watermark}
              fontSize={(chapterNum || "01").length > 2 ? 124 : 188}
              fontFamily='Georgia, "Times New Roman", serif'
              fontStyle="italic"
              letterSpacing="-0.04em"
            >
              {chapterNum || "01"}
            </text>
            <circle cx="64" cy="112" r="3" fill={p.primary} opacity="0.55" />
            <circle cx="294" cy="148" r="2.5" fill={p.secondary} opacity="0.55" />
            <circle cx="272" cy="430" r="3" fill={p.tertiary} opacity="0.55" />
            <line x1="64" y1="112" x2="294" y2="148" stroke={p.line} strokeWidth="0.8" />
          </g>
        )}

        <rect
          className="ade-poster-grain-rect"
          width="360"
          height="560"
          filter={`url(#${uid}-grain)`}
          opacity={p.grainOpacity}
        />
      </svg>

      {/* Top colophon strip */}
      <div className="ade-poster-topbar">
        <span className="ade-poster-colophon" style={{ color: p.inkMuted }}>
          <span className="ade-poster-colophon-dot" style={{ background: p.primary }} aria-hidden="true" />
          <span className="ade-poster-colophon-text" title={chapterTag || "WORKFLOW ADE"}>
            {chapterTag || "WORKFLOW ADE"}
          </span>
        </span>
        {chapterNum && (
          <span
            className="ade-poster-chapter-pill"
            style={{
              color: p.ink,
              borderColor: p.lineStrong,
            }}
          >
            {chapterNum}
          </span>
        )}
      </div>

      {/* Central motif composition */}
      <div className="ade-poster-artwork">
        <svg className="ade-poster-motif-svg" viewBox="0 0 320 260" aria-hidden="true">
          <defs>
            <radialGradient id={`${uid}-merge-halo`} cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor={p.glowA} />
              <stop offset="100%" stopColor="transparent" />
            </radialGradient>
          </defs>
          <SplitMotifArtwork motif={motif} flavor={activeFlavor} p={p} uid={uid} />
        </svg>
      </div>

      {/* Bottom caption */}
      <div className="ade-poster-bottom">
        <div className="ade-poster-caption">
          {headline && (
            <div className="ade-poster-headline" style={{ color: p.ink }} title={headline}>
              {headline}
            </div>
          )}
          {footerNote && (
            <div className="ade-poster-sub" style={{ color: p.inkMuted }}>
              {footerNote}
            </div>
          )}
        </div>
      </div>
    </aside>
  );
};
