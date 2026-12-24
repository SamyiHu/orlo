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
