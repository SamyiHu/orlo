export interface ParsedWebTarget {
  /** Exact matched display slice in text (excluding trimmed trailing punctuation). */
  display: string;
  /** Normalized navigable http(s) URL. */
  url: string;
  /** "url" for explicit http(s):// or www., "address" for localhost/IP host:port. */
  kind: "url" | "address";
}

export type InlineLinkSegment =
  | { type: "text"; text: string }
  | { type: "link"; target: ParsedWebTarget };

const TRAILING_PUNCT_RE = /[.,;:!?。，、；：！？）】》」』”’'"]+$/;

function isValidIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  return parts.every((seg) => {
    if (!/^\d{1,3}$/.test(seg)) return false;
    const n = Number(seg);
    return n >= 0 && n <= 255;
  });
}

function isValidPort(portStr: string): boolean {
  if (!/^\d{1,5}$/.test(portStr)) return false;
  const n = Number(portStr);
  return n >= 1 && n <= 65535;
}

/**
 * Strips trailing sentence punctuation & unbalanced closing brackets from a bare URL/address.
 * Preserves balanced parentheses such as Wikipedia links `.../Rust_(language)`.
 */
function trimTrailingDelimiters(raw: string): string {
  let s = raw;
  let changed = true;
  while (changed && s.length > 0) {
    changed = false;
    const punctTrimmed = s.replace(TRAILING_PUNCT_RE, "");
    if (punctTrimmed !== s) {
      s = punctTrimmed;
      changed = true;
    }
    for (const [open, close] of [
      ["(", ")"],
      ["[", "]"],
      ["{", "}"],
    ] as const) {
      if (s.endsWith(close)) {
        let opens = 0;
        let closes = 0;
        for (let k = 0; k < s.length; k++) {
          if (s[k] === open) opens++;
          else if (s[k] === close) closes++;
        }
        if (closes > opens) {
          s = s.slice(0, -1);
          changed = true;
        }
      }
    }
  }
  return s;
}

/**
 * Validates and normalizes an entire string (e.g. inline code `` `127.0.0.1:55467` `` or a URL)
 * into a safe `http://` or `https://` target. Returns `null` for non-web strings, file paths,
 * version numbers, or code line references like `AgentMarkdown.tsx:42`.
 */
export function parseWebAddressCandidate(raw: string): ParsedWebTarget | null {
  const clean = (raw || "").trim();
  if (!clean || clean.length > 8192 || /\s/.test(clean)) return null;

  // 1. Explicit http(s):// URL
  if (/^https?:\/\//i.test(clean)) {
    try {
      const parsed = new URL(clean);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      if (!parsed.hostname) return null;
      return { display: clean, url: clean, kind: "url" };
    } catch {
      return null;
    }
  }

  // 2. Bare www.<domain>.<tld>(:port)?(/path)?
  if (/^www\.[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?::\d{1,5})?(?:[/?#].*)?$/i.test(clean)) {
    const candidate = `https://${clean}`;
    try {
      const parsed = new URL(candidate);
      if (!parsed.hostname) return null;
      return { display: clean, url: candidate, kind: "url" };
    } catch {
      return null;
    }
  }

  // 3. Bare localhost:port(/path)?
  const localhostMatch = clean.match(/^localhost:(\d{1,5})([/?#].*)?$/i);
  if (localhostMatch && isValidPort(localhostMatch[1])) {
    return { display: clean, url: `http://${clean}`, kind: "address" };
  }

  // 4. Bare [::1]:port(/path)?
  const ipv6Match = clean.match(/^\[::1\]:(\d{1,5})([/?#].*)?$/);
  if (ipv6Match && isValidPort(ipv6Match[1])) {
    return { display: clean, url: `http://${clean}`, kind: "address" };
  }

  // 5. Bare IPv4:port(/path)? — e.g. 127.0.0.1:55467 or 192.168.1.10:8080/dashboard
  const ipv4Match = clean.match(/^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})([/?#].*)?$/);
  if (ipv4Match && isValidIpv4(ipv4Match[1]) && isValidPort(ipv4Match[2])) {
    const targetHost = ipv4Match[1] === "0.0.0.0" ? "127.0.0.1" : ipv4Match[1];
    const suffix = ipv4Match[3] || "";
    return {
      display: clean,
      url: `http://${targetHost}:${ipv4Match[2]}${suffix}`,
      kind: "address",
    };
  }

  return null;
}

// Combined scanner for bare URLs & local/IP host:port addresses in Markdown prose.
// Intentionally excludes generic `foo.ext:123` file:line references.
const BARE_WEB_TOKEN_RE =
  /(https?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef]+|(?<![\w/.-])www\.[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?::\d{1,5})?(?:[/?#][^\s<>"'`\u3000-\u303f\uff00-\uffef]*)?|(?<![\w/.-])localhost:\d{1,5}(?:[/?#][^\s<>"'`\u3000-\u303f\uff00-\uffef]*)?|(?<![\w/.-])\[::1\]:\d{1,5}(?:[/?#][^\s<>"'`\u3000-\u303f\uff00-\uffef]*)?|(?<![\w/.-])\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}(?:[/?#][^\s<>"'`\u3000-\u303f\uff00-\uffef]*)?)/gi;

/**
 * Splits a plain text fragment into plain text and clickable web URL / address segments.
 */
export function splitInlineTextLinks(text: string): InlineLinkSegment[] {
  if (!text) return [];
  const out: InlineLinkSegment[] = [];
  let lastIndex = 0;
  BARE_WEB_TOKEN_RE.lastIndex = 0;

  let m: RegExpExecArray | null;
  while ((m = BARE_WEB_TOKEN_RE.exec(text)) !== null) {
    const rawMatch = m[0];
    const start = m.index;
    const cleaned = trimTrailingDelimiters(rawMatch);
    const parsed = parseWebAddressCandidate(cleaned);
    if (!parsed) continue;

    if (start > lastIndex) {
      out.push({ type: "text", text: text.slice(lastIndex, start) });
    }
    out.push({ type: "link", target: parsed });
    lastIndex = start + cleaned.length;
    if (lastIndex > BARE_WEB_TOKEN_RE.lastIndex) {
      BARE_WEB_TOKEN_RE.lastIndex = lastIndex;
    }
  }

  if (lastIndex < text.length) {
    out.push({ type: "text", text: text.slice(lastIndex) });
  }
  return out;
}
