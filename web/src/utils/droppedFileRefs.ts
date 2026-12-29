export const WF_FILE_REF_MIME = "application/x-wf-file-ref";

export interface DroppedFileRef {
  path: string;
  label?: string;
  lineTag?: string;
}

export interface DataTransferLike {
  types?: Iterable<string> | ArrayLike<string>;
  getData(format: string): string;
}

export interface MutableDataTransferLike {
  setData(format: string, data: string): void;
  effectAllowed?: string;
}

function decodeSafe(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function cleanLabelText(raw?: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/^`(.+)`$/, "$1").replace(/\s+/g, " ").trim();
  return cleaned || undefined;
}

function splitLineHash(raw: string): { base: string; lineTag?: string } {
  const hashIdx = raw.indexOf("#");
  if (hashIdx < 0) return { base: raw };
  const base = raw.slice(0, hashIdx);
  const frag = raw.slice(hashIdx + 1).trim();
  const m = frag.match(/^(L\d+(?:-L?\d+)?)$/i);
  return m ? { base, lineTag: m[1] } : { base: raw };
}

function normalizeLocalPath(rawPath: string): string {
  let p = rawPath.trim();
  if (/^\/[A-Za-z]:[\\/]/.test(p)) {
    p = p.slice(1);
  }
  return p.replace(/\\/g, "/");
}

/**
 * Parses a single `file://` URI (including Windows `file:///c:/...`, `file://localhost/c:/...`,
 * UNC `file://server/share/...`, percent-encoded CJK paths, and `#L10-L20` line anchors).
 */
export function parseFileUriToRef(rawUri: string, label?: string): DroppedFileRef | null {
  const trimmed = rawUri.trim();
  if (!/^file:\/\//i.test(trimmed)) return null;
  const { base, lineTag } = splitLineHash(trimmed);
  let rest = base.replace(/^file:\/\//i, "");
  if (/^localhost\//i.test(rest)) {
    rest = rest.slice("localhost".length);
  } else if (/^[^/\\]+\//.test(rest) && !/^\/[A-Za-z]:/.test(rest)) {
    // UNC path: file://server/share/path -> //server/share/path
    const decodedUnc = decodeSafe(rest).replace(/\\/g, "/");
    return {
      path: `//${decodedUnc}`,
      label: cleanLabelText(label),
      lineTag,
    };
  }
  const decoded = decodeSafe(rest);
  const norm = normalizeLocalPath(decoded);
  if (!norm) return null;
  return {
    path: norm,
    label: cleanLabelText(label),
    lineTag,
  };
}

/**
 * Converts a local filesystem path into a canonical `file://` URI for cross-app drag interoperability.
 */
export function localPathToFileUri(rawPath: string, lineTag?: string): string {
  const norm = normalizeLocalPath(rawPath);
  const encoded = norm
    .split("/")
    .map((seg, idx) => (idx === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join("/");
  const prefix = encoded.startsWith("/") ? "file://" : "file:///";
  return `${prefix}${encoded}${lineTag ? `#${lineTag}` : ""}`;
}

/**
 * Populates HTML5 DataTransfer for an in-app draggable file link/chip so it can be dropped
 * both into Orlo's composer and into external apps.
 */
export function setFileRefDragData(
  dt: MutableDataTransferLike,
  ref: DroppedFileRef,
  rawHref?: string
): void {
  const normPath = normalizeLocalPath(ref.path);
  const payload: DroppedFileRef = {
    path: normPath,
    ...(cleanLabelText(ref.label) ? { label: cleanLabelText(ref.label) } : {}),
    ...(ref.lineTag ? { lineTag: ref.lineTag } : {}),
  };
  try {
    dt.setData(WF_FILE_REF_MIME, JSON.stringify(payload));
  } catch {
    // ignore
  }
  const uri = rawHref && /^file:\/\//i.test(rawHref) ? rawHref : localPathToFileUri(normPath, ref.lineTag);
  try {
    dt.setData("text/uri-list", uri);
  } catch {
    // ignore
  }
  try {
    const plain = ref.lineTag ? `${normPath}#${ref.lineTag}` : normPath;
    dt.setData("text/plain", plain);
  } catch {
    // ignore
  }
  if ("effectAllowed" in dt) {
    try {
      dt.effectAllowed = "copyLink";
    } catch {
      // ignore
    }
  }
}

/**
 * Fast check safe to run during `dragover` (where `getData()` is blocked by browsers).
 * Returns true for OS file drops, internal Orlo file refs, and dragged URI links.
 */
export function hasDroppableFileTransfer(dt: { types?: Iterable<string> | ArrayLike<string> } | null | undefined): boolean {
  if (!dt?.types) return false;
  const types = Array.from(dt.types);
  return (
    types.includes("Files") ||
    types.includes(WF_FILE_REF_MIME) ||
    types.includes("text/uri-list")
  );
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function extractHtmlFileAnchors(html: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!html) return map;
  const re = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const href = (match[1] || match[2] || "").replace(/&amp;/gi, "&").trim();
    if (!/^file:\/\//i.test(href)) continue;
    const text = cleanLabelText(stripHtmlTags(match[3] || ""));
    if (text) {
      map.set(href, text);
      map.set(decodeSafe(href), text);
    }
  }
  return map;
}

function parsePlainLocalPathLine(rawLine: string): DroppedFileRef | null {
  let line = rawLine.trim();
  if (!line) return null;
  if (
    (line.startsWith('"') && line.endsWith('"')) ||
    (line.startsWith("'") && line.endsWith("'")) ||
    (line.startsWith("`") && line.endsWith("`"))
  ) {
    line = line.slice(1, -1).trim();
  }
  if (!line) return null;

  if (/^file:\/\//i.test(line)) {
    return parseFileUriToRef(line);
  }

  // Unambiguous absolute Windows path (C:\... or C:/...) or UNC path (\\server\share\...)
  const { base, lineTag } = splitLineHash(line);
  if (/^[A-Za-z]:[\\/][^\r\n]+$/.test(base) || /^\\\\[^\\/\s]+\\[^\\/\s]+/.test(base)) {
    // Reject obvious multi-sentence prose that happens to start with a path
    if (/\s{2,}|[。！？；，]/.test(base)) return null;
    return { path: normalizeLocalPath(base), lineTag };
  }

  // Unambiguous absolute POSIX path (e.g. /Users/..., /home/..., /etc/..., /tmp/...) with no spaces or single path token
  if (/^\/(?:Users|home|var|tmp|etc|opt|mnt|Volumes|workspace|srv|root)\/[^\r\n]+$/.test(base)) {
    if (/\s{2,}|[。！？；，]/.test(base)) return null;
    return { path: base, lineTag };
  }

  return null;
}

function dedupeRefs(refs: DroppedFileRef[]): DroppedFileRef[] {
  const seen = new Set<string>();
  const out: DroppedFileRef[] = [];
  for (const r of refs) {
    const normPath = normalizeLocalPath(r.path);
    if (!normPath) continue;
    const key = `${normPath.toLowerCase()}#${(r.lineTag || "").toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      path: normPath,
      ...(cleanLabelText(r.label) ? { label: cleanLabelText(r.label) } : {}),
      ...(r.lineTag ? { lineTag: r.lineTag } : {}),
    });
  }
  return out;
}

/**
 * Extracts local file references from an HTML5 drop DataTransfer:
 * 1. Internal `application/x-wf-file-ref` payload (from in-app markdown file links, diff rows, user chips)
 * 2. Cross-app `text/uri-list` `file://` URIs (enriched with anchor label from `text/html` when available)
 * 3. `text/html` `<a href="file://...">` anchors
 * 4. `text/plain` lines that are strictly `file://` URIs or unambiguous absolute local paths
 *
 * Returns `[]` for ordinary plain-text or `https://` web drags so native textarea drop is untouched.
 */
export function extractDroppedFileRefs(dt: DataTransferLike | null | undefined): DroppedFileRef[] {
  if (!dt) return [];

  // 1. Internal structured file ref payload
  const rawInternal = dt.getData(WF_FILE_REF_MIME);
  if (rawInternal) {
    try {
      const parsed = JSON.parse(rawInternal);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const refs: DroppedFileRef[] = [];
      for (const item of list) {
        if (item && typeof item.path === "string" && item.path.trim()) {
          refs.push({
            path: item.path,
            label: typeof item.label === "string" ? item.label : undefined,
            lineTag: typeof item.lineTag === "string" ? item.lineTag : undefined,
          });
        }
      }
      if (refs.length > 0) return dedupeRefs(refs);
    } catch {
      // fall through
    }
  }

  const html = dt.getData("text/html") || "";
  const htmlLabels = extractHtmlFileAnchors(html);

  // 2. Standard RFC 2483 `text/uri-list`
  const uriList = dt.getData("text/uri-list") || "";
  if (uriList.trim()) {
    const refs: DroppedFileRef[] = [];
    for (const rawLine of uriList.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const label = htmlLabels.get(line) || htmlLabels.get(decodeSafe(line));
      const parsed = parseFileUriToRef(line, label);
      if (parsed) refs.push(parsed);
    }
    if (refs.length > 0) return dedupeRefs(refs);
  }

  // 3. HTML anchor fallback (`<a href="file://...">label</a>`)
  if (htmlLabels.size > 0) {
    const refs: DroppedFileRef[] = [];
    const re = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(html)) !== null) {
      const href = (match[1] || match[2] || "").replace(/&amp;/gi, "&").trim();
      const label = cleanLabelText(stripHtmlTags(match[3] || ""));
      const parsed = parseFileUriToRef(href, label);
      if (parsed) refs.push(parsed);
    }
    if (refs.length > 0) return dedupeRefs(refs);
  }

  // 4. Plain-text fallback: only accept when EVERY non-empty line is a file:// URI or absolute local path
  const plain = (dt.getData("text/plain") || "").trim();
  if (plain) {
    const lines = plain
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length > 0 && lines.length <= 20) {
      const refs: DroppedFileRef[] = [];
      let allMatched = true;
      for (const line of lines) {
        const parsed = parsePlainLocalPathLine(line);
        if (!parsed) {
          allMatched = false;
          break;
        }
        refs.push(parsed);
      }
      if (allMatched && refs.length > 0) return dedupeRefs(refs);
    }
  }

  return [];
}
