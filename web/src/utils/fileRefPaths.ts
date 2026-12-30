/**
 * Shared local file path resolution and inline Markdown file-token recognition helpers.
 * Used by AgentMarkdown inline file pills, FileRefContextMenuHost, and path copy actions.
 */

export const BLOCKED_OPEN_EXTS = new Set([
  "exe",
  "msi",
  "msp",
  "mst",
  "bat",
  "cmd",
  "ps1",
  "psm1",
  "vbs",
  "vbe",
  "js",
  "jse",
  "wsf",
  "wsh",
  "scr",
  "com",
  "pif",
  "reg",
  "hta",
  "cpl",
  "msc",
  "jar",
  "dll",
  "sys",
  "drv",
  "ocx",
  "lnk",
  "url",
  "scf",
  "inf",
  "sh",
  "bash",
  "zsh",
  "command",
  "app",
  "dmg",
  "pkg",
  "run",
  "bin",
  "appimage",
  "deb",
  "rpm",
]);

export const BINARY_PREVIEW_BLOCKED_EXTS = new Set([
  "exe",
  "msi",
  "dll",
  "sys",
  "bin",
  "iso",
  "dmg",
  "app",
]);

export interface ResolvedFilePaths {
  absolutePath: string;
  relativePath: string;
  normalizedPath: string;
  basename: string;
  ext: string;
  isInsideWorkspace: boolean;
}

export interface InlineFileCodeCandidate {
  path: string;
  label: string;
  lineTag?: string;
}

function decodeUriSafe(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function stripFileUriAndHash(raw: string): string {
  let s = (raw || "").trim();
  if (!s) return "";
  const hashIdx = s.indexOf("#");
  if (hashIdx >= 0) {
    const frag = s.slice(hashIdx + 1).trim();
    if (/^L\d+(?:-L?\d+)?$/i.test(frag)) {
      s = s.slice(0, hashIdx);
    }
  }
  if (/^file:\/\//i.test(s)) {
    let rest = s.replace(/^file:\/\//i, "");
    if (/^localhost\//i.test(rest)) {
      rest = rest.slice("localhost".length);
    } else if (/^[^/\\]+\//.test(rest) && !/^\/[A-Za-z]:/.test(rest)) {
      return `//${decodeUriSafe(rest).replace(/\\/g, "/")}`;
    }
    s = decodeUriSafe(rest);
  }
  if (/^\/[A-Za-z]:[\\/]/.test(s)) {
    s = s.slice(1);
  }
  return s.replace(/\\/g, "/");
}

function isAbsoluteNormPath(p: string): boolean {
  return /^[A-Za-z]:(?:\/|$)/.test(p) || p.startsWith("//") || p.startsWith("/");
}

function collapseDotSegments(normPath: string): string {
  if (!normPath) return "";
  let prefix = "";
  let rest = normPath;
  const winDrive = rest.match(/^([A-Za-z]:)\/?(.*)$/);
  if (winDrive) {
    prefix = `${winDrive[1]}/`;
    rest = winDrive[2];
  } else if (rest.startsWith("//")) {
    prefix = "//";
    rest = rest.slice(2);
  } else if (rest.startsWith("/")) {
    prefix = "/";
    rest = rest.slice(1);
  }

  const stack: string[] = [];
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!prefix) {
        stack.push("..");
      }
      continue;
    }
    stack.push(seg);
  }
  if (prefix) {
    if (stack.length === 0) return prefix;
    return `${prefix}${stack.join("/")}`;
  }
  return stack.join("/") || ".";
}

function formatNativeDisplayPath(normPath: string): string {
  if (/^[A-Za-z]:(?:\/|$)/.test(normPath) || normPath.startsWith("//")) {
    return normPath.replace(/\//g, "\\");
  }
  return normPath;
}

export function extractFileExtension(filePath: string): string {
  const clean = (filePath || "").replace(/[\\/]+$/, "");
  const base = clean.split(/[\\/]/).pop() || "";
  const dotIdx = base.lastIndexOf(".");
  return dotIdx > 0 ? base.slice(dotIdx + 1).toLowerCase() : "";
}

/**
 * Resolves a local file reference (absolute path, `file:///` URI, or workspace-relative path)
 * into clean absolute & workspace-relative paths for copy actions, preview, and OS open.
 */
export function resolveAbsoluteAndRelativePaths(
  rawPath: string,
  activeCwd?: string | null
): ResolvedFilePaths {
  const strippedInput = stripFileUriAndHash(rawPath).replace(/\/+$/, "");
  const strippedCwd = activeCwd ? stripFileUriAndHash(activeCwd).replace(/\/+$/, "") : "";
  const normCwd = strippedCwd ? collapseDotSegments(strippedCwd).replace(/\/+$/, "") : "";

  let normalizedPath: string;
  if (!strippedInput) {
    normalizedPath = "";
  } else if (isAbsoluteNormPath(strippedInput)) {
    normalizedPath = collapseDotSegments(strippedInput);
  } else if (normCwd) {
    normalizedPath = collapseDotSegments(`${normCwd}/${strippedInput}`);
  } else {
    normalizedPath = collapseDotSegments(strippedInput);
  }

  const absolutePath = formatNativeDisplayPath(normalizedPath);
  const basename = normalizedPath.replace(/\/+$/, "").split("/").filter(Boolean).pop() || normalizedPath;
  const ext = extractFileExtension(basename);

  let relativePath = absolutePath;
  let isInsideWorkspace = false;

  if (normCwd && normalizedPath) {
    const winCompare = /^[A-Za-z]:\//.test(normCwd) || /^[A-Za-z]:\//.test(normalizedPath);
    const cmpTarget = winCompare ? normalizedPath.toLowerCase() : normalizedPath;
    const cmpCwd = winCompare ? normCwd.toLowerCase() : normCwd;
    if (cmpTarget === cmpCwd) {
      relativePath = ".";
      isInsideWorkspace = true;
    } else if (cmpTarget.startsWith(`${cmpCwd}/`)) {
      relativePath = normalizedPath.slice(normCwd.length + 1);
      isInsideWorkspace = true;
    }
  } else if (!isAbsoluteNormPath(strippedInput) && normalizedPath) {
    relativePath = normalizedPath;
  }

  return {
    absolutePath,
    relativePath,
    normalizedPath,
    basename,
    ext,
    isInsideWorkspace,
  };
}

// Extensions that never collide with ordinary member-access expressions (e.g. console.log)
const ALWAYS_FILE_EXTS = new Set([
  "md",
  "mdx",
  "markdown",
  "webp",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "svg",
  "bmp",
  "ico",
  "mp4",
  "webm",
  "mov",
  "mp3",
  "wav",
  "ogg",
  "pdf",
  "xlsx",
  "xls",
  "ods",
  "docx",
  "pptx",
  "zip",
  "tar",
  "gz",
  "tgz",
  "7z",
  "rar",
  "tsx",
  "jsx",
  "rs",
  "toml",
  "yaml",
  "yml",
  "ps1",
  "vue",
  "svelte",
  "scss",
  "less",
  "sql",
  "sqlite",
  "db",
  "svd",
  "eprj3",
  "enet",
]);

// Extensions that can collide with code expressions (res.json, console.log, req.html)
const MEMBER_COLLISION_EXTS = new Set([
  "json",
  "jsonl",
  "log",
  "txt",
  "html",
  "htm",
  "css",
  "js",
  "mjs",
  "cjs",
  "ts",
  "py",
  "sh",
  "c",
  "h",
  "cpp",
  "hpp",
  "go",
  "java",
  "csv",
  "tsv",
  "xml",
  "ini",
]);

const WELL_KNOWN_PROJECT_FILENAMES = new Set([
  "package.json",
  "tsconfig.json",
  "jsconfig.json",
  "manifest.json",
  "workflow.json",
  "tools.json",
  "themes.json",
  "index.html",
  "index.ts",
  "index.js",
  "index.css",
  "main.rs",
  "main.ts",
  "main.py",
  "main.go",
  "main.c",
  "lib.rs",
  "mod.rs",
  "build.rs",
  "tokens.css",
  "base.css",
  "client.ts",
  "types.ts",
]);

const DISALLOWED_BARE_MEMBER_PREFIXES = new Set([
  "this",
  "self",
  "window",
  "document",
  "process",
  "console",
  "math",
  "object",
  "array",
  "json",
  "string",
  "number",
  "error",
  "response",
  "request",
]);

const MIME_TYPE_RE = /^(?:application|text|image|audio|video|multipart|font)\/[a-z0-9.+-]+$/i;
const FORBIDDEN_CODE_CHARS_RE = /[*?=;|<>()[\]{}"'`]/;

/**
 * Recognizes unambiguous local file references written inside inline Markdown backticks
 * (such as `` `03.md` ``, `` `03.json` ``, `` `03-optics-vial-slider.webp` ``, `` `web/src/App.tsx#L10` ``)
 * while rejecting code identifiers (`console.log`, `res.json`), MIME types, CLI flags, and placeholders.
 */
export function parseInlineFileCodeCandidate(rawCode: string): InlineFileCodeCandidate | null {
  if (!rawCode || rawCode !== rawCode.trim()) return null;
  if (rawCode.length > 260) return null;
  if (/\s/.test(rawCode)) return null;
  if (/^[-$@]/.test(rawCode) || rawCode.toLowerCase().startsWith("/" + "api/")) return null;
  if (rawCode.includes("://") || /^mailto:/i.test(rawCode)) return null;
  if (rawCode.includes("...") || rawCode.includes("…")) return null;
  if (FORBIDDEN_CODE_CHARS_RE.test(rawCode)) return null;
  if (MIME_TYPE_RE.test(rawCode)) return null;

  let base = rawCode;
  let lineTag: string | undefined;

  const hashMatch = base.match(/^(.*)#(L\d+(?:-L?\d+)?)$/i);
  if (hashMatch && hashMatch[1]) {
    base = hashMatch[1];
    lineTag = hashMatch[2];
  } else {
    // Support compiler/agent `path/to/file.ts:42` or `file.ts:12-34` or `file.ts:42:5`
    // Guard index > 1 so Windows drive `C:` is never stripped.
    const colonMatch = base.match(/^(.{2,}?):(\d+)(?:-(\d+))?(?::\d+)?$/);
    if (colonMatch) {
      base = colonMatch[1];
      lineTag = colonMatch[3] ? `L${colonMatch[2]}-L${colonMatch[3]}` : `L${colonMatch[2]}`;
    }
  }

  if (!base || base.endsWith("/") || base.endsWith("\\")) return null;
  // Reject stray colons outside Windows drive letter at index 1
  const colonIdx = base.indexOf(":");
  if (colonIdx >= 0 && !(colonIdx === 1 && /^[A-Za-z]:[\\/]/.test(base))) {
    return null;
  }

  const hasPathSep = base.includes("/") || base.includes("\\");
  const cleanNorm = base.replace(/\\/g, "/");
  const basename = cleanNorm.split("/").pop() || "";
  const dotIdx = basename.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === basename.length - 1) return null;

  const stem = basename.slice(0, dotIdx);
  const ext = basename.slice(dotIdx + 1).toLowerCase();
  if (!ext || /^\d+$/.test(ext)) return null;

  if (!hasPathSep) {
    const firstPart = stem.split(".")[0].toLowerCase();
    if (DISALLOWED_BARE_MEMBER_PREFIXES.has(firstPart)) return null;
  }

  if (ALWAYS_FILE_EXTS.has(ext)) {
    return {
      path: cleanNorm,
      label: hasPathSep ? cleanNorm : basename,
      ...(lineTag ? { lineTag } : {}),
    };
  }

  if (MEMBER_COLLISION_EXTS.has(ext)) {
    const lowBase = basename.toLowerCase();
    const isDigitOrPunctStem = /^\d/.test(stem) || stem.includes("-") || stem.includes("_");
    const isWellKnown = WELL_KNOWN_PROJECT_FILENAMES.has(lowBase);
    const isMultiDotConfigOrSpec = /\.(?:config|test|spec|d|graph|bot|overrides)\.[a-z0-9]+$/i.test(
      lowBase
    );
    if (hasPathSep || isDigitOrPunctStem || isWellKnown || isMultiDotConfigOrSpec) {
      return {
        path: cleanNorm,
        label: hasPathSep ? cleanNorm : basename,
        ...(lineTag ? { lineTag } : {}),
      };
    }
  }

  return null;
}
