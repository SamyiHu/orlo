import React from "react";
import {
  File,
  FileCode2,
  FileJson,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Globe,
  MessageSquare,
  Sparkles,
  Workflow,
  Wrench,
} from "lucide-react";
import type { ParsedUserContextItem } from "../utils/userMessageContext";
import { setFileRefDragData } from "../utils/droppedFileRefs";
import { openFileRefContextMenu } from "./FileRefContextMenuHost";
import { useWorkbenchStore } from "../stores/workbenchStore";
import { useI18n } from "../i18n";

const CODE_EXTS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "rs",
  "py",
  "c",
  "h",
  "cpp",
  "hpp",
  "go",
  "java",
  "cs",
  "sh",
  "ps1",
  "css",
  "scss",
  "html",
  "vue",
  "svelte",
  "sql",
  "toml",
  "yaml",
  "yml",
  "xml",
  "ini",
]);

const SHEET_EXTS = new Set(["csv", "tsv", "xls", "xlsx", "ods"]);
const TEXT_EXTS = new Set(["md", "markdown", "txt", "log", "pdf", "doc", "docx", "rtf"]);

function renderItemIcon(item: ParsedUserContextItem) {
  if (item.kind === "skill") return <Sparkles size={14} />;
  if (item.kind === "workflow" || item.kind === "node") return <Workflow size={14} />;
  if (item.kind === "tool") return <Wrench size={14} />;
  if (item.kind === "browser") return <Globe size={14} />;
  if (item.kind === "thread") return <MessageSquare size={14} />;
  if (item.kind === "code") return <FileCode2 size={14} />;
  if (item.isDir) return <FolderOpen size={14} />;
  const ext = item.ext || "";
  if (ext === "json" || ext === "jsonl") return <FileJson size={14} />;
  if (SHEET_EXTS.has(ext)) return <FileSpreadsheet size={14} />;
  if (CODE_EXTS.has(ext)) return <FileCode2 size={14} />;
  if (TEXT_EXTS.has(ext)) return <FileText size={14} />;
  return <File size={14} />;
}

function itemBadgeLabel(
  item: ParsedUserContextItem,
  pick: (zh: string, en: string) => string
): string {
  if (item.kind === "skill") return "Skill";
  if (item.kind === "workflow") return pick("工作流", "Workflow");
  if (item.kind === "node") return pick("节点", "Node");
  if (item.kind === "tool") return pick("工具", "Tool");
  if (item.kind === "browser") return pick("网页", "Web");
  if (item.kind === "thread") return pick("会话", "Thread");
  if (item.kind === "code") return item.lineRange || pick("代码", "Code");
  if (item.isDir) return pick("文件夹", "Folder");
  if (item.ext) return item.ext.toUpperCase().slice(0, 6);
  return pick("文件", "File");
}

export interface UserMessageContextChipsProps {
  items: ParsedUserContextItem[];
  onShowToast?: (msg: string, tone?: "ok" | "error" | "info") => void;
}

export const UserMessageContextChips: React.FC<UserMessageContextChipsProps> = ({
  items,
  onShowToast,
}) => {
  const { pick } = useI18n();
  if (!items || items.length === 0) return null;

  const handleOpenItem = (item: ParsedUserContextItem) => {
    if (item.kind === "thread") {
      if (!item.value) return;
      useWorkbenchStore.getState().selectThread(item.value);
      return;
    }
    if (item.kind === "code") {
      if (!item.path) return;
      window.dispatchEvent(
        new CustomEvent("wf:preview-local-file", {
          detail: {
            path: item.path,
            label: item.label,
            lineTag: item.lineRange,
          },
        })
      );
      return;
    }
    if (item.kind !== "file") return;
    if (item.isDir) {
      void navigator.clipboard?.writeText(item.value);
      onShowToast?.(pick(`已复制目录路径：${item.label}`, `Copied folder path: ${item.label}`), "info");
      return;
    }
    window.dispatchEvent(
      new CustomEvent("wf:preview-local-file", {
        detail: {
          path: item.path || item.value,
          label: item.label,
          lineTag: item.lineRange,
        },
      })
    );
  };

  return (
    <div className="ade-msg-user-files" data-testid="user-msg-file-cards">
      {items.map((item, idx) => {
        const clickable =
          item.kind === "file" ||
          item.kind === "thread" ||
          (item.kind === "code" && Boolean(item.path));
        const tag = itemBadgeLabel(item, pick);
        const displayName =
          item.kind === "node"
            ? `@${item.value}`
            : item.kind === "code" && item.lineRange
              ? item.label.replace(new RegExp(`\\s*[·•]\\s*${item.lineRange.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), "")
              : item.label;
        const snippetPreview = item.snippet
          ? `\n${item.snippet.split(/\r?\n/).slice(0, 4).join("\n")}`
          : "";
        const tooltip =
          item.kind === "code" || item.kind === "browser"
            ? `${item.value}${snippetPreview}`
            : item.kind === "thread"
              ? `${item.label} (${item.value})`
              : item.value;
        const testId =
          item.kind === "code"
            ? "user-msg-code-card"
            : item.kind === "browser"
              ? "user-msg-browser-card"
              : item.kind === "thread"
                ? "user-msg-thread-card"
                : "user-msg-file-card";
        if (clickable) {
          const dragPath = item.kind === "thread" ? "" : item.path || item.value;
          return (
            <button
              key={`${item.kind}:${item.value}:${idx}`}
              type="button"
              className={`ade-msg-user-file-card is-clickable ${item.kind === "code" ? "is-code-quote" : ""}`}
              data-testid={testId}
              draggable={Boolean(dragPath)}
              onDragStart={(e) => {
                if (!dragPath) return;
                setFileRefDragData(e.dataTransfer, {
                  path: dragPath,
                  label: displayName,
                  lineTag: item.lineRange,
                });
              }}
              onContextMenu={(e) => {
                if (!dragPath) return;
                openFileRefContextMenu(e, {
                  path: dragPath,
                  label: displayName,
                  lineTag: item.lineRange,
                  isDir: Boolean(item.isDir),
                });
              }}
              title={
                item.kind === "thread"
                  ? `${tooltip}\n${pick("点击跳转到该历史会话", "Click to open referenced thread")}`
                  : `${tooltip}\n${pick("点击预览 · 拖拽至输入框引用", "Click to preview · Drag to composer to reference")}`
              }
              onClick={() => handleOpenItem(item)}
            >
              <span className="ade-msg-user-file-ico">{renderItemIcon(item)}</span>
              <span className="ade-msg-user-file-name">{displayName}</span>
              <span className="ade-msg-user-file-ext mono">{tag}</span>
            </button>
          );
        }
        return (
          <span
            key={`${item.kind}:${item.value}:${idx}`}
            className={`ade-msg-user-file-card ${item.kind === "code" ? "is-code-quote" : ""}`}
            data-testid={testId}
            title={tooltip}
          >
            <span className="ade-msg-user-file-ico">{renderItemIcon(item)}</span>
            <span className="ade-msg-user-file-name">{displayName}</span>
            <span className="ade-msg-user-file-ext mono">{tag}</span>
          </span>
        );
      })}
    </div>
  );
};
