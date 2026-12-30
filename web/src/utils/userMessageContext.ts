import type { ContextChip } from "../components/AgentComposer";

export const FILE_ONLY_PROMPT_SENTINEL =
  "（用户发送了上述文件，请读取并结合上下文进行分析）";
export const CODE_ONLY_PROMPT_SENTINEL =
  "请结合上述引用内容进行分析。";

export interface ParsedUserContextItem {
  kind: "file" | "skill" | "workflow" | "node" | "tool" | "code" | "browser" | "thread";
  label: string;
  value: string;
  ext?: string;
  isDir?: boolean;
  path?: string;
  lineRange?: string;
  language?: string;
  snippet?: string;
  /** Browser quote flavour: picked page element (default) or captured console/network log. */
  browserKind?: "element" | "console";
}

export interface ParsedUserMessage {
  items: ParsedUserContextItem[];
  body: string;
}

function basenameOfPath(raw: string): string {
  const cleaned = raw.replace(/[\\/]+$/, "");
  const seg = cleaned.split(/[\\/]/).pop();
  return seg || raw;
}

function extOfName(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

function parseContextBullet(line: string): ParsedUserContextItem | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("- ")) return null;

  // - 关联本地路径: `path` (supports optional `#L10` / `#L10-L20` line range suffix)
  const fileMatch = trimmed.match(/^-\s*关联本地路径:\s*`([^`]+)`$/);
  if (fileMatch) {
    const val = fileMatch[1].trim();
    const hashIdx = val.lastIndexOf("#L");
    const hasLineTag = hashIdx > 0 && /^L\d+(?:-L?\d+)?$/i.test(val.slice(hashIdx + 1));
    const rawPath = hasLineTag ? val.slice(0, hashIdx) : val;
    const lineRange = hasLineTag ? val.slice(hashIdx + 1) : undefined;
    const isDir = !hasLineTag && /[\\/]$/.test(rawPath);
    const label = basenameOfPath(rawPath);
    const ext = isDir ? "" : extOfName(label);
    return {
      kind: "file",
      label,
      value: val,
      path: rawPath,
      lineRange,
      ext,
      isDir,
    };
  }

  // - 挂载/参考本地 Skill: `val`
  const skillMatch = trimmed.match(/^-\s*挂载\/参考本地\s*Skill:\s*`([^`]+)`$/);
  if (skillMatch) {
    const val = skillMatch[1].trim();
    return { kind: "skill", label: val, value: val };
  }

  // - 关联工作流: `val` (label)
  // Labels may legitimately contain parentheses (CSS `:nth-child(2)`, `浏览器日志 (15 条)`),
  // so the optional `(label)` suffix greedily matches up to the LAST closing paren.
  const wfMatch = trimmed.match(/^-\s*关联工作流:\s*`([^`]+)`(?:\s*\((.+)\))?$/);
  if (wfMatch) {
    const val = wfMatch[1].trim();
    const label = (wfMatch[2] || val).trim();
    return { kind: "workflow", label, value: val };
  }

  // - 聚焦画布节点: `val` (label)
  const nodeMatch = trimmed.match(/^-\s*聚焦画布节点:\s*`([^`]+)`(?:\s*\((.+)\))?$/);
  if (nodeMatch) {
    const val = nodeMatch[1].trim();
    const label = (nodeMatch[2] || val).trim();
    return { kind: "node", label, value: val };
  }

  // - 关联插件工具: `val`
  const toolMatch = trimmed.match(/^-\s*关联插件工具:\s*`([^`]+)`$/);
  if (toolMatch) {
    const val = toolMatch[1].trim();
    return { kind: "tool", label: val, value: val };
  }

  // - 引用代码片段: `path#L30` (Config.h · L30)
  const codeMatch = trimmed.match(/^-\s*引用代码片段:\s*`([^`]+)`(?:\s*\((.+)\))?$/);
  if (codeMatch) {
    const val = codeMatch[1].trim();
    const hashIdx = val.lastIndexOf("#L");
    const rawPath = hashIdx > 0 ? val.slice(0, hashIdx) : val;
    const lineRange = hashIdx > 0 ? val.slice(hashIdx + 1) : undefined;
    const label = (codeMatch[2] || basenameOfPath(rawPath)).trim();
    const looksLikeFile =
      rawPath.includes("/") ||
      rawPath.includes("\\") ||
      /^[A-Za-z]:/.test(rawPath);
    return {
      kind: "code",
      label,
      value: val,
      path: looksLikeFile && rawPath !== "terminal" ? rawPath : undefined,
      lineRange,
      ext: looksLikeFile ? extOfName(basenameOfPath(rawPath)) : undefined,
    };
  }

  // - 引用历史会话: `thr_abc` (会话标题)
  const threadMatch = trimmed.match(/^-\s*引用(?:历史)?会话:\s*`([^`]+)`(?:\s*\((.+)\))?$/);
  if (threadMatch) {
    const val = threadMatch[1].trim();
    const label = (threadMatch[2] || val).trim();
    return { kind: "thread", label, value: val };
  }

  // - 引用网页元素: `https://...` (button#submit)
  // - 引用浏览器日志: `https://...` (浏览器日志 (15 条))
  const browserMatch = trimmed.match(
    /^-\s*引用(网页元素|浏览器日志):\s*`([^`]+)`(?:\s*\((.+)\))?$/
  );
  if (browserMatch) {
    const val = browserMatch[2].trim();
    const label = (browserMatch[3] || val).trim();
    return {
      kind: "browser",
      label,
      value: val,
      browserKind: browserMatch[1] === "浏览器日志" ? "console" : "element",
    };
  }

  return null;
}

/**
 * Separates the structured `【附加聚焦上下文】` file/context prefix from the user's
 * actual message body so chat bubbles display interactive file/code cards instead of raw
 * path prompts while keeping full local paths and snippets available to the ACP agent.
 */
export function parseUserMessageContent(raw: string): ParsedUserMessage {
  const text = raw || "";
  const headerRe = /^【附加聚焦上下文】\r?\n/;
  if (!headerRe.test(text)) {
    return { items: [], body: text };
  }

  const lines = text.split(/\r?\n/);
  const items: ParsedUserContextItem[] = [];
  let idx = 1;
  while (idx < lines.length) {
    const parsed = parseContextBullet(lines[idx]);
    if (!parsed) break;
    idx += 1;
    // Consume optional 2-space-indented fenced snippet attached strictly to a code/browser quote bullet
    if ((parsed.kind === "code" || parsed.kind === "browser") && idx < lines.length) {
      const fenceOpen = lines[idx].match(/^  ```([^\s`]*)\s*$/);
      if (fenceOpen) {
        parsed.language = fenceOpen[1] || undefined;
        idx += 1;
        const snippetLines: string[] = [];
        let closed = false;
        while (idx < lines.length) {
          if (/^  ```\s*$/.test(lines[idx])) {
            idx += 1;
            closed = true;
            break;
          }
          snippetLines.push(lines[idx].startsWith("  ") ? lines[idx].slice(2) : lines[idx]);
          idx += 1;
        }
        if (closed || snippetLines.length > 0) {
          parsed.snippet = snippetLines.join("\n");
        }
      }
    }
    items.push(parsed);
  }

  if (items.length === 0) {
    return { items: [], body: text };
  }

  while (idx < lines.length && lines[idx].trim() === "") {
    idx += 1;
  }

  let body = lines.slice(idx).join("\n").trim();
  if (body === FILE_ONLY_PROMPT_SENTINEL || body === CODE_ONLY_PROMPT_SENTINEL) {
    body = "";
  }
  return { items, body };
}

export function contextItemsToChips(items: ParsedUserContextItem[]): ContextChip[] {
  return items.map((it) => ({
    id:
      it.kind === "browser" && it.browserKind === "console"
        ? `browser:console:${it.value}`
        : `${it.kind}:${it.value}`,
    kind: it.kind,
    label: it.label,
    value: it.value,
    ...(it.path ? { path: it.path } : {}),
    ...(it.lineRange ? { lineRange: it.lineRange } : {}),
    ...(it.language ? { language: it.language } : {}),
    ...(it.snippet !== undefined ? { snippet: it.snippet } : {}),
  }));
}
