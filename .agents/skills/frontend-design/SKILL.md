---
name: frontend-design
description: Orlo frontend design system & Modern Web Guidance engineering skill. Use when building, refining, or auditing views, modals, tables, dashboards, or plugins under web/ or plugins/.
---

# Orlo Frontend Design Skill

Use this skill alongside `docs/DESIGN_SYSTEM.md` whenever creating or modifying Studio views (`web/`) or native workbench plugins (`plugins/*/client.js`).

## 1. Two-Tier Aesthetic Standard

- **Editorial / Onboarding Surfaces** (`QuickGuideModal`, `EditorialPosterStage`):
  - Full-bleed split poster + flat hairline typography ledger.
  - Reserve `<kbd>` strictly for real keyboard shortcuts (`Ctrl+K`, `Alt+Z`, `/`, `@`); render non-shortcut concept nouns with `.ade-guide-concept-tag`.
  - Keep SVG poster geometry crisp and uncluttered (no unreadable 8px micro-labels).
- **Operational Engineering Surfaces** (Programs, Project Mode, Inbox, History, Plugins, Settings):
  - Strictly inherit host semantic tokens (`--font-heading`, `--font-sans`, `--font-mono`, `--radius-card`, `--radius-control`, `--border`, `--surface-card`, `--accent`, etc.) across **all 4 orthogonal `[data-style]` presets** (`apple`, `google`, `soft`, `graphite`), Dark/Light modes, and custom wallpapers.
  - Never hardcode hex business colors, never add `:root` / `[data-theme]` blocks outside `tokens.css` / `theme-presets.css`, and never override themes with `!important`.
  - **De-slop & Hard Visual Bans**:
    - **NEVER use colored thick `border-left` accent stripes (`2px`/`3px`/`4px solid <color>`) on rounded cards** (they bend awkwardly around `border-radius` corners). Keep uniform `1px solid var(--border)` hairline card borders and convey priority via semantic badges, status dots, and button hierarchy (max 1 `.btn-primary` per card).
    - Avoid busy multi-radial hero glows, redundant nested badge pills, and 4 disconnected KPI boxes when a single hairline-divided `tabular-nums` telemetry bar conveys the same metrics more calmly.

## 2. Modern Web Guidance Baseline Primitives

- **Native Top-Layer Modals & Popovers**:
  - Use `<ModalDialog>` (`web/src/components/ModalDialog.tsx`, native `<dialog>.showModal()`) with separate `transition-property` + `transition-behavior: allow-discrete` + `@starting-style`.
  - Use `SelectPopover` (`popover="manual"`) for all selects (zero native `<select>`) and `ToastHost` (`popover="manual"`) so dropdowns and notifications always stack above open `<dialog>` modals.
- **Named Container Queries (`@container`)**:
  - Split-pane and sidebar-adjacent views MUST adapt to their own panel width (`container: <name> / inline-size`), not global viewport `@media`, so collapsing the sidebar or opening the Diff drawer refits grids cleanly.
- **Accessible Responsive Tables**:
  - Data tables MUST provide `<caption className="sr-only">`, a focusable scroll region (`role="region"`, `aria-labelledby`, `tabIndex={0}`), `scope="col"` / `scope="row"`, sticky headers, and narrow-container stacked card morph (`data-label` + `::before`).
- **Typography & Overflow Discipline**:
  - Primary headings (`h1`–`h3`): `text-wrap: balance;` — NEVER clip primary page/modal/card headings with `ellipsis`.
  - Prose (`p`, `li`, `blockquote`): `text-wrap: pretty;`.
  - Dense 1-line row names adjacent to inline badges: keep `min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;` + `title={fullText}`.
  - Badges/pills/tabs/toggles: ALWAYS `white-space: nowrap; flex-shrink: 0; line-height: 1;`.
  - Long URLs, tokens, paths, and code diffs: `overflow-wrap: anywhere;` (never `word-break: break-all` on prose) with focusable scrollable `<pre>` (`tabIndex={0}`, `role="region"`).
- **Performance & Layout Stability**:
  - Add `scrollbar-gutter: stable;` to scroll panes whose content height switches between tabs (e.g., modal guides, split panels).
  - Apply `content-visibility: auto; contain-intrinsic-size: auto none auto 64px;` strictly to **below-the-fold** rows (e.g. `:nth-child(n + 12)`), never above the fold.
  - Always honor `html[data-perf-mode="lite"]` and `@media (prefers-reduced-motion: reduce)`.
- **Responsive & Touch Ergonomics**:
  - Maintain `viewport-fit=cover` + `env(safe-area-inset-*)` clearance on fixed/edge containers and `>=44px` hit targets (`@media (pointer: coarse)`).

## 3. Verification Checklist Before Finishing

1. Run CSS token boundary check + `npm run build` in `web/` + `cargo test --workspace`.
2. Launch `orlo serve --test-mode --port 8766` and inspect live screenshots across Dark & Light modes, `[data-style]` presets, opened `<ModalDialog>` + nested `SelectPopover` + `ToastHost`, and narrow container widths.
3. Confirm 0 native `<select>`, 0 clipped/wrapped badges, 0 console errors, and 0 unexpected HTTP errors.
