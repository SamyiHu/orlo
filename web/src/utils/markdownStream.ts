export type MarkdownSegment =
  | { type: "text"; text: string }
  | { type: "code"; lang: string; code: string; open: boolean };

/**
 * Splits Markdown into plain-text and fenced code blocks while ALSO recognizing an
 * in-progress unclosed trailing ```lang\n... block during streaming, so code blocks
 * stream cleanly inside <FencedCode> without popping/repainting on the closing ```.
 */
export function splitMarkdownFences(content: string): MarkdownSegment[] {
  if (!content) return [];
  const out: MarkdownSegment[] = [];
  const closedRe = /```([^\n]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = closedRe.exec(content)) !== null) {
    if (match.index > lastIndex) {
      out.push({ type: "text", text: content.slice(lastIndex, match.index) });
    }
    out.push({
      type: "code",
      lang: match[1].trim(),
      code: match[2].replace(/\n$/, ""),
      open: false,
    });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < content.length) {
    const tail = content.slice(lastIndex);
    // Detect an open trailing fenced code block (at start of tail or after a newline)
    const openMatch = tail.match(/(?:^|\n)```([^\n`]*)\n([\s\S]*)$/);
    if (openMatch && openMatch.index !== undefined) {
      const prefixEnd = openMatch[0].startsWith("\n") ? openMatch.index + 1 : openMatch.index;
      if (prefixEnd > 0) {
        out.push({ type: "text", text: tail.slice(0, prefixEnd) });
      }
      out.push({
        type: "code",
        lang: openMatch[1].trim(),
        code: openMatch[2].replace(/\n$/, ""),
        open: true,
      });
    } else {
      out.push({ type: "text", text: tail });
    }
  }

  return out;
}

/**
 * Splits a plain-text (non-fenced) Markdown segment on blank lines while keeping
 * multi-line `$$...$$` and `\[...\]` display math blocks intact.
 * Because lists, GFM pipe tables, headings, blockquotes, and paragraphs in AgentMarkdown
 * never span across blank lines, every returned block is an exact, lossless top-level unit.
 */
export function splitTextSegmentIntoBlocks(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  const blocks: string[] = [];
  let buf: string[] = [];
  let openMathCloseTok: "$$" | "\\]" | null = null;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (openMathCloseTok) {
      buf.push(raw);
      if (trimmed.indexOf(openMathCloseTok) >= 0) {
        openMathCloseTok = null;
      }
      continue;
    }

    if (!trimmed) {
      if (buf.length > 0) {
        blocks.push(buf.join("\n"));
        buf = [];
      }
      continue;
    }

    if (trimmed.startsWith("$$")) {
      if (trimmed.slice(2).indexOf("$$") < 0) {
        openMathCloseTok = "$$";
      }
    } else if (trimmed.startsWith("\\[")) {
      if (trimmed.slice(2).indexOf("\\]") < 0) {
        openMathCloseTok = "\\]";
      }
    }
    buf.push(raw);
  }

  if (buf.length > 0) {
    blocks.push(buf.join("\n"));
  }
  return blocks;
}

/**
 * Splits a full Markdown document into discrete, prefix-stable top-level segments
 * (closed/open code fences + blank-line-separated text blocks) so completed blocks
 * above the active streaming tail stay 100% memoized without re-parsing or DOM diffing.
 */
export function splitMarkdownStableBlocks(content: string): MarkdownSegment[] {
  const rawSegments = splitMarkdownFences(content);
  const out: MarkdownSegment[] = [];
  for (const seg of rawSegments) {
    if (seg.type === "code") {
      out.push(seg);
    } else {
      for (const blk of splitTextSegmentIntoBlocks(seg.text)) {
        out.push({ type: "text", text: blk });
      }
    }
  }
  return out;
}

export interface IncompleteTrailingLinkMatch {
  label: string;
  endIdx: number;
}

/**
 * Recognizes an unclosed trailing Markdown link `[label](partial_url_or_file_uri` at the end
 * of an actively streaming line so partial `file:///E:/...` or `https://...` targets never
 * leak into bare-URI chip matchers (avoiding `[CLK_Read](📁 E:` icon/width flicker mid-token).
 */
export function matchIncompleteTrailingLink(
  text: string,
  openBracketIdx: number
): IncompleteTrailingLinkMatch | null {
  if (!text || text[openBracketIdx] !== "[") return null;
  const closeBracket = text.indexOf("]", openBracketIdx + 1);
  if (closeBracket <= openBracketIdx + 1) return null;
  const rawLabel = text.slice(openBracketIdx + 1, closeBracket);
  if (rawLabel.includes("\n") || rawLabel.includes("[")) return null;
  if (text[closeBracket + 1] !== "(") return null;

  const partialTarget = text.slice(closeBracket + 2);
  if (partialTarget.includes("\n") || /\s/.test(partialTarget)) return null;

  // Verify there isn't already a balanced closing `)`
  let depth = 1;
  for (let k = closeBracket + 2; k < text.length; k++) {
    const ch = text[k];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return null;
    }
  }

  return {
    label: rawLabel,
    endIdx: text.length,
  };
}

export interface LiveProgressSnapshot {
  text: string;
  revealedLen: number;
}

export interface LiveHandoffSeed {
  seedLen: number;
  fromLive: boolean;
}

/**
 * Matches a newly finalized `assistant_message` against the live streaming buffer's
 * last revealed character progress so the finalized DOM node picks up seamlessly at
 * the exact same revealed character without resetting, flashing, or skipping text.
 */
export function computeLiveHandoffSeed(
  finalContent: string,
  live: LiveProgressSnapshot | null | undefined
): LiveHandoffSeed {
  if (!finalContent || !live || !live.text) {
    return { seedLen: 0, fromLive: false };
  }
  const cleanLive = live.text.trimEnd();
  const cleanFinal = finalContent.trimEnd();
  if (!cleanLive || !cleanFinal) {
    return { seedLen: 0, fromLive: false };
  }
  const probeLen = Math.min(24, cleanLive.length, cleanFinal.length);
  const matches =
    cleanFinal.startsWith(cleanLive) ||
    cleanLive.startsWith(cleanFinal) ||
    (probeLen >= 6 && cleanFinal.slice(0, probeLen) === cleanLive.slice(0, probeLen));
  if (!matches) {
    return { seedLen: 0, fromLive: false };
  }
  return {
    seedLen: Math.max(0, Math.min(finalContent.length, live.revealedLen)),
    fromLive: true,
  };
}

export interface InlineMathMatch {
  tex: string;
  endIdx: number;
}

const PURE_NUMBER_RE = /^\d[\d,._]*$/;
const SHELL_VAR_RE = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Matches inline math starting at `startIdx`:
 * - `\(...\)` (always treated as inline math when non-empty and single-line)
 * - `$...$` with strict anti-currency and anti-shell-variable guards so prices
 *   (`$5 and $10`, `$100`) and env vars (`$HOME`) stay literal prose.
 */
export function parseInlineMathSpan(text: string, startIdx: number): InlineMathMatch | null {
  if (!text || startIdx < 0 || startIdx >= text.length) return null;

  // 1. \(...\)
  if (text[startIdx] === "\\" && text[startIdx + 1] === "(") {
    if (startIdx > 0 && text[startIdx - 1] === "\\") return null;
    const close = text.indexOf("\\)", startIdx + 2);
    if (close > startIdx + 2) {
      const tex = text.slice(startIdx + 2, close).trim();
      if (tex && !tex.includes("\n")) {
        return { tex, endIdx: close + 2 };
      }
    }
    return null;
  }

  // 2. $...$
  if (text[startIdx] !== "$") return null;
  if (text[startIdx + 1] === "$") return null; // block $$...$$ handled at block level
  if (startIdx > 0 && text[startIdx - 1] === "\\") return null; // escaped \$
  const prev = startIdx > 0 ? text[startIdx - 1] : "";
  if (prev && /[A-Za-z0-9]/.test(prev)) return null; // foo$bar
  const firstAfter = text[startIdx + 1] || "";
  if (!firstAfter || /\s/.test(firstAfter)) return null; // "$ 100"

  let close = -1;
  for (let j = startIdx + 1; j < text.length; j++) {
    const ch = text[j];
    if (ch === "\n") return null;
    if (ch === "\\") {
      j += 1; // skip escaped char such as \$
      continue;
    }
    if (ch === "$") {
      close = j;
      break;
    }
  }
  if (close <= startIdx + 1) return null;
  if (text[close + 1] === "$") return null;
  const charBeforeClose = text[close - 1];
  if (!charBeforeClose || /\s/.test(charBeforeClose)) return null; // "$5 + $10"
  const charAfterClose = text[close + 1] || "";
  if (charAfterClose && /\d/.test(charAfterClose)) return null; // "$5~$10"

  const rawTex = text.slice(startIdx + 1, close);
  const trimmed = rawTex.trim();
  if (!trimmed) return null;
  if (PURE_NUMBER_RE.test(trimmed)) return null;
  if (SHELL_VAR_RE.test(trimmed) && trimmed.length >= 2) return null;
  // Require at least one math signal, function notation like S(N)/O(n), or single-variable symbol
  const hasMathSignal =
    /[=^_{}\\]/.test(trimmed) ||
    /[+\-*/<>≤≥≈≠±×÷∑∫√∞πΩαβγδθλμρσφω]/.test(trimmed) ||
    /^[A-Za-z]$/.test(trimmed) ||
    /^[A-Za-z][A-Za-z0-9]*\([^()]{1,24}\)$/.test(trimmed);
  if (!hasMathSignal) return null;

  return { tex: trimmed, endIdx: close + 1 };
}

export interface DisplayMathMatch {
  tex: string;
  endLineIdx: number;
}

/**
 * Matches block display math (`$$...$$` or `\[...\]`) starting at `lines[lineIdx]`.
 */
export function matchDisplayMathBlock(lines: string[], lineIdx: number): DisplayMathMatch | null {
  const firstRaw = lines[lineIdx];
  if (firstRaw === undefined) return null;
  const trimmed = firstRaw.trim();

  for (const [openTok, closeTok] of [
    ["$$", "$$"],
    ["\\[", "\\]"],
  ] as const) {
    if (!trimmed.startsWith(openTok)) continue;
    const afterOpen = trimmed.slice(openTok.length);
    // Single-line form: $$ E = mc^2 $$
    const sameLineClose = afterOpen.indexOf(closeTok);
    if (sameLineClose >= 0) {
      const restAfterClose = afterOpen.slice(sameLineClose + closeTok.length).trim();
      if (!restAfterClose) {
        const tex = afterOpen.slice(0, sameLineClose).trim();
        if (tex) return { tex, endLineIdx: lineIdx };
      }
      continue;
    }
    // Multi-line form
    const bodyLines: string[] = [];
    if (afterOpen.trim()) bodyLines.push(afterOpen);
    for (let j = lineIdx + 1; j < lines.length; j++) {
      const curTrim = lines[j].trim();
      const closePos = curTrim.indexOf(closeTok);
      if (closePos >= 0) {
        const beforeClose = curTrim.slice(0, closePos);
        const afterClose = curTrim.slice(closePos + closeTok.length).trim();
        if (afterClose) return null;
        if (beforeClose.trim()) bodyLines.push(beforeClose);
        const tex = bodyLines.join("\n").trim();
        if (tex) return { tex, endLineIdx: j };
        return null;
      }
      bodyLines.push(lines[j]);
    }
  }
  return null;
}
