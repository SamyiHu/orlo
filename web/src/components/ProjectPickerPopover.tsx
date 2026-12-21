import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Folder,
  FolderGit2,
  FolderPlus,
  FolderX,
  Search,
  X,
} from "lucide-react";
import { NO_PROJECT_ID } from "../stores/workbenchStore";
import type { ProjectInfo } from "../types";

export interface ProjectPickerPopoverProps {
  projects: ProjectInfo[];
  selectedProjectId: string;
  onSelectProject: (projectId: string) => void;
  onPickNewFolder: () => void;
  size?: "xs" | "pill";
  preferDirection?: "auto" | "up" | "down";
  style?: React.CSSProperties;
  className?: string;
  ariaLabel?: string;
  title?: string;
}

type NavEntry =
  | { kind: "project"; project: ProjectInfo }
  | { kind: "pick-new" }
  | { kind: "no-project" };

export const ProjectPickerPopover: React.FC<ProjectPickerPopoverProps> = ({
  projects,
  selectedProjectId,
  onSelectProject,
  onPickNewFolder,
  size = "xs",
  preferDirection = "down",
  style,
  className = "",
  ariaLabel = "选择工作目录或项目",
  title,
}) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [placement, setPlacement] = useState<"up" | "down">("down");
  const [coords, setCoords] = useState<{ left: number; top?: number; bottom?: number; width: number }>({
    left: 12,
    top: 60,
    width: 288,
  });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const isNoProject = selectedProjectId === NO_PROJECT_ID;
  const selectedProject = useMemo(
    () => (isNoProject ? null : projects.find((p) => p.id === selectedProjectId) || null),
    [isNoProject, projects, selectedProjectId]
  );

  const filteredProjects = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.path.toLowerCase().includes(q) ||
        (p.description || "").toLowerCase().includes(q)
    );
  }, [projects, query]);

  const navEntries = useMemo<NavEntry[]>(() => {
    const list: NavEntry[] = filteredProjects.map((project) => ({ kind: "project", project }));
    list.push({ kind: "pick-new" });
    list.push({ kind: "no-project" });
    return list;
  }, [filteredProjects]);

  const updatePosition = () => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(320, Math.max(280, rect.width));
    const estHeight = Math.min(372, 44 + Math.max(1, filteredProjects.length) * 44 + 84);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const spaceBelow = window.innerHeight - rect.bottom - 10;
    const spaceAbove = rect.top - 10;

    let dir: "up" | "down";
    if (preferDirection === "up") {
      dir = spaceAbove >= Math.min(estHeight, 180) || spaceAbove >= spaceBelow ? "up" : "down";
    } else if (preferDirection === "down") {
      dir = spaceBelow >= Math.min(estHeight, 180) || spaceBelow >= spaceAbove ? "down" : "up";
    } else {
      dir = spaceBelow < estHeight && spaceAbove > spaceBelow ? "up" : "down";
    }

    setPlacement(dir);
    if (dir === "up") {
      setCoords({ left, bottom: Math.max(8, window.innerHeight - rect.top + 6), width });
    } else {
      setCoords({ left, top: Math.min(window.innerHeight - 80, rect.bottom + 6), width });
    }
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const onResizeOrScroll = () => updatePosition();
    window.addEventListener("resize", onResizeOrScroll);
    window.addEventListener("scroll", onResizeOrScroll, true);
    return () => {
      window.removeEventListener("resize", onResizeOrScroll);
      window.removeEventListener("scroll", onResizeOrScroll, true);
    };
  }, [open, filteredProjects.length, preferDirection]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    const selIdx = navEntries.findIndex((e) =>
      isNoProject
        ? e.kind === "no-project"
        : e.kind === "project" && e.project.id === selectedProject?.id
    );
    setHighlightIdx(selIdx >= 0 ? selIdx : 0);
    const raf = requestAnimationFrame(() => {
      searchInputRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (highlightIdx >= navEntries.length) {
      setHighlightIdx(Math.max(0, navEntries.length - 1));
    }
  }, [open, highlightIdx, navEntries.length]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (ev: MouseEvent) => {
      const target = ev.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [open]);

  const commitEntry = (entry: NavEntry) => {
    setOpen(false);
    if (entry.kind === "project") {
      onSelectProject(entry.project.id);
    } else if (entry.kind === "no-project") {
      onSelectProject(NO_PROJECT_ID);
    } else {
      onPickNewFolder();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = (highlightIdx + 1) % navEntries.length;
      setHighlightIdx(next);
      itemRefs.current[next]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const next = (highlightIdx - 1 + navEntries.length) % navEntries.length;
      setHighlightIdx(next);
      itemRefs.current[next]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      const entry = navEntries[highlightIdx];
      if (entry) commitEntry(entry);
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  const triggerLabel = isNoProject
    ? "无项目"
    : selectedProject?.name || "选择文件夹";

  const triggerTitle =
    title ||
    (isNoProject
      ? "无项目模式（仅对话，不绑定本地仓库）"
      : selectedProject?.path || "选择工作目录或新文件夹");

  const TriggerIcon = isNoProject
    ? FolderX
    : selectedProject?.is_git
      ? FolderGit2
      : Folder;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        title={triggerTitle}
        className={`sp-trigger ${size === "pill" ? "sp-trigger-pill" : "sp-trigger-xs"} ${open ? "open" : ""} ${className}`.trim()}
        style={style}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={handleKeyDown}
      >
        <span className="sp-leading-icon" style={{ display: "inline-flex", alignItems: "center", opacity: 0.82, flexShrink: 0 }}>
          <TriggerIcon size={size === "pill" ? 12.5 : 13} />
        </span>
        <span className={`sp-trigger-label ${isNoProject ? "is-muted" : ""}`}>
          {triggerLabel}
        </span>
        {open ? (
          <ChevronUp size={11} className="sp-chevron" />
        ) : (
          <ChevronDown size={11} className="sp-chevron" />
        )}
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            className={`sp-popover pp-popover sp-popover-${placement}`}
            style={{
              left: coords.left,
              top: coords.top,
              bottom: coords.bottom,
              width: coords.width,
            }}
            onKeyDown={handleKeyDown}
          >
            <div className="pp-search-wrap">
              <Search size={13} className="pp-search-ico" />
              <input
                ref={searchInputRef}
                type="text"
                className="pp-search-input"
                placeholder="搜索项目或路径..."
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setHighlightIdx(0);
                }}
              />
              {query && (
                <button
                  type="button"
                  className="pp-search-clear"
                  aria-label="清空搜索"
                  onClick={() => {
                    setQuery("");
                    searchInputRef.current?.focus();
                  }}
                >
                  <X size={12} />
                </button>
              )}
            </div>

            <div className="sp-list pp-list">
              {filteredProjects.length === 0 ? (
                <div className="pp-empty">
                  {projects.length === 0 ? "暂无已添加项目" : "未找到匹配项目，可在下方选择新文件夹"}
                </div>
              ) : (
                filteredProjects.map((proj, idx) => {
                  const isSel = !isNoProject && selectedProject?.id === proj.id;
                  const isHi = highlightIdx === idx;
                  const RowIcon = proj.is_git ? FolderGit2 : Folder;
                  return (
                    <button
                      key={proj.id}
                      ref={(el) => {
                        itemRefs.current[idx] = el;
                      }}
                      type="button"
                      role="option"
                      aria-selected={isSel}
                      className={`sp-option pp-project-option ${isSel ? "selected" : ""} ${isHi ? "highlighted" : ""}`}
                      onMouseEnter={() => setHighlightIdx(idx)}
                      onClick={() => commitEntry({ kind: "project", project: proj })}
                    >
                      <RowIcon size={13.5} className="pp-row-ico" />
                      <div className="sp-option-main">
                        <div className="sp-option-title-row">
                          <span className="sp-option-label">{proj.name}</span>
                        </div>
                        <div className="sp-option-sub mono" title={proj.path}>
                          {proj.path}
                        </div>
                      </div>
                      <span className="sp-check-slot" aria-hidden="true">
                        {isSel ? <Check size={13} className="sp-check" /> : null}
                      </span>
                    </button>
                  );
                })
              )}
            </div>

            <div className="pp-footer">
              <button
                ref={(el) => {
                  itemRefs.current[filteredProjects.length] = el;
                }}
                type="button"
                role="option"
                data-action="pick-new-folder"
                aria-selected={false}
                className={`sp-option pp-action-option ${highlightIdx === filteredProjects.length ? "highlighted" : ""}`}
                onMouseEnter={() => setHighlightIdx(filteredProjects.length)}
                onClick={() => commitEntry({ kind: "pick-new" })}
              >
                <FolderPlus size={13.5} className="pp-action-ico is-accent" />
                <span className="sp-option-label">选择新文件夹...</span>
              </button>

              <button
                ref={(el) => {
                  itemRefs.current[filteredProjects.length + 1] = el;
                }}
                type="button"
                role="option"
                data-action="no-project"
                aria-selected={isNoProject}
                className={`sp-option pp-action-option ${isNoProject ? "selected" : ""} ${highlightIdx === filteredProjects.length + 1 ? "highlighted" : ""}`}
                onMouseEnter={() => setHighlightIdx(filteredProjects.length + 1)}
                onClick={() => commitEntry({ kind: "no-project" })}
              >
                <FolderX size={13.5} className="pp-action-ico" />
                <span className="sp-option-label">无项目（仅对话）</span>
                <span className="sp-check-slot" aria-hidden="true">
                  {isNoProject ? <Check size={13} className="sp-check" /> : null}
                </span>
              </button>
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
