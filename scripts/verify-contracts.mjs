#!/usr/bin/env node
/**
 * Zero-maintenance static contract & UI hygiene radar for Orlo.
 *
 * Replaces stale openapi.json / Python scripts with live source cross-checks:
 *   1. CSS token single-source-of-truth guard (no :root/[data-theme] token blocks outside tokens.css/theme-presets.css)
 *   2. Card thick border-left stripe ban (>= 3px)
 *   3. Zero native <select> ban across web/src/**.{tsx,jsx}
 *   4. Frontend <-> Rust Axum /api/* route contract radar
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const WEB_SRC = path.join(REPO_ROOT, "web", "src");
const STYLES_DIR = path.join(WEB_SRC, "styles");
const SERVER_LIB = path.join(REPO_ROOT, "crates", "orlo-server", "src", "lib.rs");

function walkFiles(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (exts.some((e) => entry.name.endsWith(e))) {
      out.push(full);
    }
  }
  return out;
}

function rel(p) {
  return path.relative(REPO_ROOT, p).replace(/\\/g, "/");
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

/**
 * Strip JS/TS comments while preserving strings and newlines so line numbers stay exact.
 */
function stripJsCommentsPreserveLines(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      while (i < n && src[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        out += src[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < n) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = src[i];
        out += c;
        i++;
        if (c === "\\") {
          if (i < n) {
            out += src[i];
            i++;
          }
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Extract string & template literals containing "/api/" with exact 1-based line numbers.
 * Template interpolations `${...}` become `__PARAM__` (handling nested braces).
 */
function extractApiLiterals(src) {
  const results = [];
  let i = 0;
  let line = 1;
  const n = src.length;

  const advance = (count = 1) => {
    for (let k = 0; k < count && i < n; k++, i++) {
      if (src[i] === "\n") line++;
    }
  };

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      while (i < n && src[i] !== "\n") advance();
      continue;
    }
    if (ch === "/" && next === "*") {
      advance(2);
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) advance();
      if (i < n) advance(2);
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      const startLine = line;
      advance();
      let buf = "";
      while (i < n) {
        const c = src[i];
        if (c === "\\") {
          advance();
          if (i < n) {
            buf += src[i];
            advance();
          }
          continue;
        }
        if (quote === "`" && c === "$" && src[i + 1] === "{") {
          advance(2);
          let depth = 1;
          let expr = "";
          while (i < n && depth > 0) {
            const ec = src[i];
            if (ec === "'" || ec === '"' || ec === "`") {
              const eq = ec;
              expr += ec;
              advance();
              while (i < n) {
                const sc = src[i];
                expr += sc;
                advance();
                if (sc === "\\" && i < n) {
                  expr += src[i];
                  advance();
                  continue;
                }
                if (sc === eq) break;
              }
              continue;
            }
            if (ec === "{") depth++;
            else if (ec === "}") depth--;
            if (depth > 0) expr += ec;
            advance();
          }
          buf += "__PARAM__";
          void expr;
          continue;
        }
        if (c === quote) {
          advance();
          break;
        }
        buf += c;
        advance();
      }
      if (buf.includes("/api/")) {
        results.push({ value: buf, line: startLine, isTemplate: quote === "`" });
      }
      continue;
    }
    advance();
  }
  return results;
}

function parseServerRoutes(rustSrc) {
  const cleaned = rustSrc.replace(/\/\/[^\n]*/g, "");
  const routeRe = /\.route\s*\(\s*"([^"]+)"/g;
  const routes = [];
  let m;
  while ((m = routeRe.exec(cleaned)) !== null) {
    const pattern = m[1];
    if (pattern.startsWith("/api/")) {
      routes.push(pattern);
    }
  }
  return Array.from(new Set(routes));
}

function axumPatternToRegex(pattern) {
  let reStr = "^";
  const parts = pattern.split("/");
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i];
    if (seg.startsWith("{*") && seg.endsWith("}")) {
      reStr += "/.*";
    } else if (seg.startsWith("{") && seg.endsWith("}")) {
      reStr += "/[^/]+";
    } else {
      reStr += "/" + seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  reStr += "$";
  return new RegExp(reStr);
}

function normalizeFrontendApiPath(raw) {
  // Ignore relative ES module imports like "../api/client" or "./api/client"
  if (/^\.\.?\/api\/client(?:\.[jt]sx?)?$/.test(raw.trim())) return null;
  // Strip query strings, hashes, and leading host/prefix before /api/
  const idx = raw.indexOf("/api/");
  if (idx < 0) return null;
  // Ignore relative module paths like "../api/..." when preceded by "."
  if (idx > 0 && raw[idx - 1] === ".") return null;
  let sub = raw.slice(idx);
  // Stop at whitespace, quotes, parens, comma, semicolon, or non-ASCII / fullwidth punctuation
  sub = sub.split(/[?#\s"'`),;<>\\（）【】、，。；：]/)[0];
  // If path starts with /api/ followed by nothing or just a param placeholder, it's a prefix helper
  if (sub === "/api/" || sub === "/api" || sub === "/api/__PARAM__") return null;
  // Strip trailing slash except when checking /proxy/
  if (sub.length > 1 && sub.endsWith("/") && !sub.endsWith("/proxy/") && !sub.endsWith("/frame/__PARAM__/")) {
    sub = sub.slice(0, -1);
  }
  // Ignore trailing __PARAM__ glued directly to a route name (e.g. `/api/threads${qs}`)
  sub = sub.replace(/([a-zA-Z0-9_-])__PARAM__$/g, "$1");
  // Ignore trailing ellipsis or wildcard doc examples
  if (sub.includes("...") || sub.includes("*")) return null;
  // Convert remaining __PARAM__ tokens into concrete dummy segments for regex matching
  const concrete = sub.replace(/__PARAM__/g, "param_x");
  return { display: sub.replace(/__PARAM__/g, "{param}"), concrete };
}

let failures = 0;

// ---------------------------------------------------------------------------
// Check 1: CSS Token Single-Source-of-Truth
// ---------------------------------------------------------------------------
const cssFiles = walkFiles(STYLES_DIR, [".css"]);
const tokenViolations = [];
const allowedTokenFiles = new Set(["tokens.css", "theme-presets.css"]);
for (const file of cssFiles) {
  const base = path.basename(file);
  if (allowedTokenFiles.has(base)) continue;
  const clean = stripCssComments(fs.readFileSync(file, "utf8"));
  const lines = clean.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(:root|\[data-theme=[^\]]+\])\s*\{/.test(lines[i])) {
      tokenViolations.push(`${rel(file)}:${i + 1}: ${lines[i].trim()}`);
    }
  }
}
if (tokenViolations.length > 0) {
  failures++;
  console.error("[FAIL] CSS token boundary violations (must live only in tokens.css / theme-presets.css):");
  for (const v of tokenViolations) console.error("  " + v);
} else {
  console.log(`[OK] Check 1: CSS token boundary clean (${cssFiles.length} CSS files scanned)`);
}

// ---------------------------------------------------------------------------
// Check 2: Card Thick Left-Border Stripe Ban (>= 3px)
// ---------------------------------------------------------------------------
const stripeViolations = [];
for (const file of cssFiles) {
  const clean = stripCssComments(fs.readFileSync(file, "utf8"));
  const lines = clean.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (/border-left(?:-width)?\s*:\s*([3-9]|\d{2,})(?:\.\d+)?px\b/.test(lines[i])) {
      stripeViolations.push(`${rel(file)}:${i + 1}: ${lines[i].trim()}`);
    }
  }
}
if (stripeViolations.length > 0) {
  failures++;
  console.error("[FAIL] Thick border-left stripe violations (>= 3px forbidden by AGENTS.md Rule 6):");
  for (const v of stripeViolations) console.error("  " + v);
} else {
  console.log(`[OK] Check 2: Zero thick border-left stripes (${cssFiles.length} CSS files scanned)`);
}

// ---------------------------------------------------------------------------
// Check 3: Zero Native <select> Ban
// ---------------------------------------------------------------------------
const jsxFiles = walkFiles(WEB_SRC, [".tsx", ".jsx"]);
const selectViolations = [];
for (const file of jsxFiles) {
  const clean = stripJsCommentsPreserveLines(fs.readFileSync(file, "utf8"));
  const lines = clean.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (/<select(?=[\s/>])/.test(lines[i])) {
      selectViolations.push(`${rel(file)}:${i + 1}: ${lines[i].trim()}`);
    }
  }
}
if (selectViolations.length > 0) {
  failures++;
  console.error("[FAIL] Native <select> violations (must use SelectPopover):");
  for (const v of selectViolations) console.error("  " + v);
} else {
  console.log(`[OK] Check 3: Zero native <select> elements (${jsxFiles.length} JSX/TSX files scanned)`);
}

// ---------------------------------------------------------------------------
// Check 4: Frontend <-> Rust /api/* Route Contract Radar
// ---------------------------------------------------------------------------
const serverSrc = fs.readFileSync(SERVER_LIB, "utf8");
const serverRoutes = parseServerRoutes(serverSrc);
const serverMatchers = serverRoutes.map((pattern) => ({
  pattern,
  re: axumPatternToRegex(pattern),
}));

const tsFiles = walkFiles(WEB_SRC, [".ts", ".tsx"]);
const seenRefs = new Map();
let totalChecks = 0;
const routeMismatches = [];

for (const file of tsFiles) {
  const src = fs.readFileSync(file, "utf8");
  const literals = extractApiLiterals(src);
  for (const lit of literals) {
    // Skip obvious UI hint/placeholder strings containing Chinese punctuation or prose
    const trimmedVal = lit.value.trim();
    if (/[，。；：]/.test(trimmedVal) && !trimmedVal.startsWith("/api/")) continue;
    // Skip example URLs in UI copy (e.g. "http://127.0.0.1:8765/api/...")
    if (/^https?:\/\//i.test(trimmedVal)) continue;

    // Extract every /api/... token inside the literal
    const norm = normalizeFrontendApiPath(lit.value);
    if (!norm) continue;
    totalChecks++;
    const key = norm.display;
    if (!seenRefs.has(key)) {
      seenRefs.set(key, `${rel(file)}:${lit.line}`);
    }
    const matched = serverMatchers.some((m) => m.re.test(norm.concrete));
    if (!matched) {
      routeMismatches.push(`${rel(file)}:${lit.line}: ${norm.display}`);
    }
  }
}

if (routeMismatches.length > 0) {
  failures++;
  console.error(`[FAIL] Check 4: Frontend /api/* calls not found in crates/orlo-server/src/lib.rs (${routeMismatches.length}):`);
  for (const m of routeMismatches) console.error("  " + m);
} else {
  console.log(
    `[OK] Check 4: Frontend <-> Rust route radar clean (${seenRefs.size} unique frontend endpoints / ${totalChecks} refs matched against ${serverRoutes.length} registered Axum routes)`
  );
}

if (failures > 0) {
  process.exit(1);
}
console.log("[OK] All static contract & UI hygiene checks passed");
