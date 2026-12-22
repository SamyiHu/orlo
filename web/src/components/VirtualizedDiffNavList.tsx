import React, { useMemo, useRef, useState } from "react";
import { RotateCcw, Search, X } from "lucide-react";

export interface DiffNavFileItem {
  path: string;
  status: "M" | "A" | "D" | "R" | "?";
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
}

const ROW_HEIGHT = 44;
const OVERSCAN = 10;
const VIRTUALIZE_THRESHOLD = 60;

export const VirtualizedDiffNavList: React.FC<VirtualizedDiffNavListProps> = React.memo(
  ({ files, selectedPath, onSelect, onRevert }) => {
    const [query, setQuery] = useState("");
    const [scrollTop, setScrollTop] = useState(0);
    const [viewportHeight, setViewportHeight] = useState(520);
    const viewportRef = useRef<HTMLDivElement | null>(null);

    const filtered = useMemo(() => {
      const q = query.trim().toLowerCase();
      if (!q) return files;
      return files.filter((f) => f.path.toLowerCase().includes(q));
    }, [files, query]);

    const useVirtual = filtered.length >= VIRTUALIZE_THRESHOLD;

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
      : filtered.length;
    const endIdx = useVirtual
      ? Math.min(filtered.length, startIdx + visibleCount)
      : filtered.length;

    const slice = filtered.slice(startIdx, endIdx);
    const topPad = useVirtual ? startIdx * ROW_HEIGHT : 0;
    const bottomPad = useVirtual ? Math.max(0, (filtered.length - endIdx) * ROW_HEIGHT) : 0;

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
              placeholder={`筛选 ${files.length} 个变更文件...`}
            />
            {query && (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                style={{ width: 18, height: 18, padding: 0 }}
                onClick={() => setQuery("")}
                title="清空筛选"
              >
                <X size={11} />
              </button>
            )}
          </div>
        )}

        {filtered.length === 0 ? (
          <div className="ade-diff-empty-nav">没有匹配的变更文件</div>
        ) : (
          <div
            ref={viewportRef}
            className={`ade-diff-nav-list ${useVirtual ? "is-virtual" : ""}`}
            onScroll={useVirtual ? handleScroll : undefined}
          >
            {topPad > 0 && <div style={{ height: topPad, flexShrink: 0 }} />}
            {slice.map((f) => {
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
                  : "diff-st-m";
              return (
                <div
                  key={f.path}
                  className={`ade-diff-nav-item ${isSel ? "active" : ""}`}
                  style={useVirtual ? { height: ROW_HEIGHT - 3, boxSizing: "border-box" } : undefined}
                  onClick={() => onSelect(f.path)}
                >
                  <span className={`diff-st-pill mono ${stCls}`}>{f.status}</span>
                  <div className="ade-diff-nav-meta">
                    <div className="ade-diff-nav-name mono" title={f.path}>
                      {fname}
                    </div>
                    {dir && <div className="ade-diff-nav-dir mono">{dir}</div>}
                  </div>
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
                  <button
                    type="button"
                    className="ade-diff-revert-btn"
                    title={`回滚 ${f.path}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRevert(f.path);
                    }}
                  >
                    <RotateCcw size={11} />
                  </button>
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
