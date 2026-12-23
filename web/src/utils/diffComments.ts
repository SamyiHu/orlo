export interface DiffInlineComment {
  id: string;
  path: string;
  side: "old" | "new";
  startLine: number;
  endLine: number;
  language: string;
  snippet: string;
  comment: string;
}

export function formatDiffCommentsMarkdown(items: DiffInlineComment[]): string {
  if (items.length === 0) return "";
  const fence = "```";
  const header = `请根据以下 ${items.length} 条 Diff 行级批注意见进行修改或分析：\n`;
  const sections = items.map((it, idx) => {
    const lineLabel =
      it.startLine === it.endLine ? `L${it.startLine}` : `L${it.startLine}-L${it.endLine}`;
    const sideLabel = it.side === "old" ? "原代码" : "变更后";
    const lang = it.language && it.language !== "plaintext" ? it.language : "";
    const snippetBlock = it.snippet
      ? `\n${fence}${lang}\n${it.snippet}\n${fence}`
      : "";
    return `${idx + 1}. \`${it.path}\` (${sideLabel} ${lineLabel})\n> 批注：${it.comment.trim()}${snippetBlock}`;
  });
  return `${header}\n${sections.join("\n\n")}\n`;
}
