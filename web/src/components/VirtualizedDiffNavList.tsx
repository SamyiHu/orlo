import React, { useMemo, useRef, useState } from "react";
import { Minus, Plus, RotateCcw, Search, X } from "lucide-react";
import { useI18n } from "../i18n";

export interface DiffNavFileItem {
  path: string;
  status: "M" | "A" | "D" | "R" | "?";
  staged?: boolean;
  unstaged?: boolean;
  language: string;
  additions: number;
  deletions: number;
  is_binary: boolean;
  is_lockfile: boolean;
  file_size: number;
}

interface VirtualizedDiffNavListProps {
  files: DiffNavFileItem[];
  selectedPath: string | null;
  onSelect: (path: string) => void;
  onRevert: (path: string) => void;
  onToggleStage?: (path: string, nextStaged: boolean) => void;
  onToggleStageAll?: (nextStaged: boolean) => void;
  stagingBusy?: boolean;
  commentCountsByPath?: Record<string, number>;
}

type DisplayRow =
  | { kind: "group"; id: "staged" | "unstaged"; title: string; count: number }
  | { kind: "file"; group: "staged" | "unstaged"; file: DiffNavFileItem };

const ROW_HEIGHT = 38;
const OVERSCAN = 10;
const VIRTUALIZE_THRESHOLD = 60;

export const VirtualizedDiffNavList: React.FC<VirtualizedDiffNavListProps> = React.memo(
  ({
    files,
    selectedPath,
    onSelect,
    onRevert,
    onToggleStage,
    onToggleStageAll,
    stagingBusy,
    commentCountsByPath,
  }) => {
    const { pick } = useI18n();
    const [query, setQuery] = useState("");
    const [scrollTop, setScrollTop] = useState(0);
    const [viewportHeight, setViewportHeight] = useState(520);
    const viewportRef = useRef<HTMLDivElement | null>(null);

    const filtered = useMemo(() => {
      const q = query.trim().toLowerCase();
      if (!q) return files;
      return files.filter((f) => f.path.toLowerCase().includes(q));
    }, [files, query]);

    const displayRows = useMemo<DisplayRow[]>(() => {
      if (!onToggleStage) {
        return filtered.map((file) => ({ kind: "file", group: "unstaged", file }));
      }
      const stagedFiles = filtered.filter((f) => Boolean(f.staged));
      const unstagedFiles = filtered.filter((f) => Boolean(f.unstaged) || !f.staged);

      // When nothing is staged, stay visually minimal without a redundant sub-header.
      if (stagedFiles.length === 0) {
        return unstagedFiles.map((file) => ({ kind: "file", group: "unstaged", file }));
      }

      const rows: DisplayRow[] = [
        { kind: "group", id: "staged", title: pick("已暂存", "Staged"), count: stagedFiles.length },
        ...stagedFiles.map((file) => ({ kind: "file" as const, group: "staged" as const, file })),
      ];
      if (unstagedFiles.length > 0) {
        rows.push({ kind: "group", id: "unstaged", title: pick("更改", "Changes"), count: unstagedFiles.length });
        rows.push(
          ...unstagedFiles.map((file) => ({ kind: "file" as const, group: "unstaged" as const, file }))
        );
      }
      return rows;
    }, [filtered, onToggleStage, pick]);

    const useVirtual = displayRows.length >= VIRTUALIZE_THRESHOLD;

    const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
      const el = e.currentTarget;
      setScrollTop(el.scrollTop);
      if (el.clientHeight > 0 && Math.abs(el.clientHeight - viewportHeight) > 24) {
        setViewportHeight(el.clientHeight);
      }
    };

    const startIdx = useVirtual
      ? Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN)
      : 0;
    const visibleCount = useVirtual
      ? Math.ceil(viewportHeight / ROW_HEIGHT) + OVERSCAN * 2
      : displayRows.length;
    const endIdx = useVirtual
      ? Math.min(displayRows.length, startIdx + visibleCount)
      : displayRows.length;

    const slice = displayRows.slice(startIdx, endIdx);
    const topPad = useVirtual ? startIdx * ROW_HEIGHT : 0;
    const bottomPad = useVirtual ? Math.max(0, (displayRows.length - endIdx) * ROW_HEIGHT) : 0;

    return (
      <div className="ade-diff-nav-wrap">
        {files.length > 20 && (
          <div className="ade-diff-nav-search">
            <Search size={12} style={{ color: "var(--text-subtle)", flexShrink: 0 }} />
            <input
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setScrollTop(0);
                if (viewportRef.current) viewportRef.current.scrollTop = 0;
              }}
              placeholder={pick(`筛选 ${files.length} 个变更文件...`, `Filter ${files.length} changed files…`)}
            />
            {query && (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                style={{ width: 18, height: 18, padding: 0 }}
                onClick={() => setQuery("")}
                title={pick("清空筛选", "Clear filter")}
              >
                <X size={11} />
              </button>
            )}
          </div>
        )}

        {displayRows.length === 0 ? (
          <div className="ade-diff-empty-nav">{pick("没有匹配的变更文件", "No matching changed files")}</div>
        ) : (
          <div
            ref={viewportRef}
            className={`ade-diff-nav-list ${useVirtual ? "is-virtual" : ""}`}
            onScroll={useVirtual ? handleScroll : undefined}
          >
            {topPad > 0 && <div style={{ height: topPad, flexShrink: 0 }} />}
            {slice.map((row) => {
              if (row.kind === "group") {
                const isStagedGroup = row.id === "staged";
                return (
                  <div
                    key={`group:${row.id}`}
                    className={`ade-diff-group-head ${isStagedGroup ? "is-staged" : ""}`}
                    style={useVirtual ? { height: ROW_HEIGHT - 6, boxSizing: "border-box" } : undefined}
                  >
                    <span className="ade-diff-group-title">
                      <span>{row.title}</span>
                      <span className="ade-diff-group-count mono">{row.count}</span>
                    </span>
                    {onToggleStageAll && (
                      <button
                        type="button"
                        className="ade-diff-group-action"
                        disabled={stagingBusy}
                        title={isStagedGroup ? "取消暂存全部文件" : "暂存全部更改"}
                        aria-label={isStagedGroup ? "取消暂存全部文件" : "暂存全部更改"}
                        onClick={() => onToggleStageAll(!isStagedGroup)}
                      >
                        {isStagedGroup ? <Minus size={11} /> : <Plus size={11} />}
                        <span>{isStagedGroup ? pick("全部撤回", "Unstage All") : pick("全部暂存", "Stage All")}</span>
                      </button>
                    )}
                  </div>
                );
              }

              const f = row.file;
              const isStagedRow = row.group === "staged";
              const isSel = selectedPath === f.path;
              const parts = f.path.split("/");
              const fname = parts.pop() || f.path;
              const dir = parts.join("/");
              const stCls =
                f.status === "A"
                  ? "diff-st-a"
                  : f.status === "D"
                  ? "diff-st-d"
                  : f.status === "?"
                  ? "diff-st-u"
                  : f.status === "R"
                  ? "diff-st-r"
                  : "diff-st-m";
              const commentCount = commentCountsByPath?.[f.path] || 0;
              return (
                <div
                  key={`${row.group}:${f.path}`}
                  className={`ade-diff-nav-item ${isSel ? "active" : ""}`}
                  style={useVirtual ? { height: ROW_HEIGHT - 2, boxSizing: "border-box" } : undefined}
                  onClick={() => onSelect(f.path)}
                >
                  <div className="ade-diff-nav-meta">
                    <div className="ade-diff-nav-name mono" title={f.path}>
                      {fname}
                    </div>
                    {dir && <div className="ade-diff-nav-dir mono">{dir}</div>}
                  </div>
                  {commentCount > 0 && (
                    <span
                      className="ade-diff-comment-pill mono"
                      title={`该文件有 ${commentCount} 条待发批注`}
                    >
                      {commentCount}条
                    </span>
                  )}
                  <div className="ade-diff-nav-stats mono">
                    {f.is_binary ? (
                      <span className="badge" style={{ fontSize: 9.5, height: 16 }}>
                        BIN
                      </span>
                    ) : (
                      <>
                        {f.additions > 0 && <span className="diff-add">+{f.additions}</span>}
                        {f.deletions > 0 && <span className="diff-del">-{f.deletions}</span>}
                      </>
                    )}
                  </div>
                  <span className={`ade-diff-st-char mono ${stCls}`} title={`状态：${f.status}`}>
                    {f.status}
                  </span>
                  <div className="ade-diff-row-actions">
                    {!isStagedRow && (
                      <button
                        type="button"
                        className="ade-diff-revert-btn"
                        title={`回滚 ${f.path}`}
                        aria-label={`回滚 ${f.path}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onRevert(f.path);
                        }}
                      >
                        <RotateCcw size={11} />
                      </button>
                    )}
                    {onToggleStage && (
                      <button
                        type="button"
                        className={`ade-diff-stage-btn ${isStagedRow ? "is-unstage" : "is-stage"}`}
                        disabled={stagingBusy}
                        title={isStagedRow ? `取消暂存 ${f.path}` : `暂存 ${f.path}`}
                        aria-label={isStagedRow ? `取消暂存 ${f.path}` : `暂存 ${f.path}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleStage(f.path, !isStagedRow);
                        }}
                      >
                        {isStagedRow ? <Minus size={12} /> : <Plus size={12} />}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
            {bottomPad > 0 && <div style={{ height: bottomPad, flexShrink: 0 }} />}
          </div>
        )}
      </div>
    );
  }
);
VirtualizedDiffNavList.displayName = "VirtualizedDiffNavList";
