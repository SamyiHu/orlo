import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  Folder,
  FolderGit2,
  FolderPlus,
  FolderX,
  Search,
  X,
} from "lucide-react";
import { NO_PROJECT_ID } from "../stores/workbenchStore";
import { useI18n } from "../i18n";
import { measureRelativeBox } from "../utils/measureOffset";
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
  ariaLabel,
  title,
}) => {
  const { pick } = useI18n();
  const resolvedAriaLabel = ariaLabel || pick("选择工作目录或项目", "Choose workspace or project");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [listHoverPill, setListHoverPill] = useState<{ y: number; h: number; visible: boolean; instant: boolean }>({
    y: 0,
    h: 40,
    visible: false,
    instant: true,
  });
  const [footHoverPill, setFootHoverPill] = useState<{ y: number; h: number; visible: boolean; instant: boolean }>({
    y: 0,
    h: 30,
    visible: false,
    instant: true,
  });
  const [placement, setPlacement] = useState<"up" | "down">("down");
  const [coords, setCoords] = useState<{ left: number; top?: number; bottom?: number; width: number }>({
    left: 12,
    top: 60,
    width: 288,
  });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pillReadyRef = useRef(false);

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

  const syncHoverPill = useCallback(
    (idx: number, instant = false) => {
      const projCount = filteredProjects.length;
      if (idx >= 0 && idx < projCount) {
        const listEl = listRef.current;
        const optEl = itemRefs.current[idx];
        setFootHoverPill((p) => (p.visible ? { ...p, visible: false } : p));
        const box = measureRelativeBox(optEl, listEl);
        if (!box || box.height <= 0) {
          setListHoverPill((p) => (p.visible ? { ...p, visible: false } : p));
          return;
        }
        const y = Math.max(0, Math.round(box.y));
        const h = Math.round(box.height);
        setListHoverPill((prev) => ({ y, h, visible: true, instant: instant || !prev.visible }));
      } else if (idx >= projCount && idx < projCount + 2) {
        const footEl = footerRef.current;
        const optEl = itemRefs.current[idx];
        setListHoverPill((p) => (p.visible ? { ...p, visible: false } : p));
        const box = measureRelativeBox(optEl, footEl);
        if (!box || box.height <= 0) {
          setFootHoverPill((p) => (p.visible ? { ...p, visible: false } : p));
          return;
        }
        const y = Math.max(0, Math.round(box.y));
        const h = Math.round(box.height);
        setFootHoverPill((prev) => ({ y, h, visible: true, instant: instant || !prev.visible }));
      } else {
        setListHoverPill((p) => (p.visible ? { ...p, visible: false } : p));
        setFootHoverPill((p) => (p.visible ? { ...p, visible: false } : p));
      }
    },
    [filteredProjects.length]
  );

  useEffect(() => {
    if (!open) {
      setQuery("");
      pillReadyRef.current = false;
      setListHoverPill((p) => (p.visible ? { ...p, visible: false, instant: true } : p));
      setFootHoverPill((p) => (p.visible ? { ...p, visible: false, instant: true } : p));
      return;
    }
    const selIdx = navEntries.findIndex((e) =>
      isNoProject
        ? e.kind === "no-project"
        : e.kind === "project" && e.project.id === selectedProject?.id
    );
    const startIdx = selIdx >= 0 ? selIdx : 0;
    setHighlightIdx(startIdx);
    const raf = requestAnimationFrame(() => {
      searchInputRef.current?.focus({ preventScroll: true });
      syncHoverPill(startIdx, true);
      pillReadyRef.current = true;
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !pillReadyRef.current) return;
    syncHoverPill(highlightIdx, false);
  }, [open, highlightIdx, filteredProjects.length, syncHoverPill]);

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
    ? pick("无项目", "No Project")
    : selectedProject?.name || pick("选择文件夹", "Select Folder");

  const triggerTitle =
    title ||
    (isNoProject
      ? pick("无项目模式（仅对话，不绑定本地仓库）", "General chat mode (no local repository bound)")
      : selectedProject?.path || pick("选择工作目录或新文件夹", "Select workspace or folder"));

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
        aria-label={resolvedAriaLabel}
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
        <ChevronDown size={11} className="sp-chevron" />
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
                placeholder={pick("搜索项目或路径...", "Search projects or paths…")}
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
                  aria-label={pick("清空搜索", "Clear search")}
                  onClick={() => {
                    setQuery("");
                    searchInputRef.current?.focus();
                  }}
                >
                  <X size={12} />
                </button>
              )}
            </div>

            <div
              ref={listRef}
              className={`sp-list pp-list ${listHoverPill.visible ? "has-hover-pill" : ""}`}
              onMouseLeave={() => setListHoverPill((p) => (p.visible ? { ...p, visible: false } : p))}
            >
              {filteredProjects.length > 0 && (
                <div
                  aria-hidden="true"
                  className={`sp-hover-pill ${listHoverPill.instant ? "is-instant" : ""}`}
                  style={{
                    left: 5,
                    right: 5,
                    opacity: listHoverPill.visible ? 1 : 0,
                    height: listHoverPill.h,
                    transform: `translate3d(0, ${listHoverPill.y}px, 0)`,
                  }}
                />
              )}
              {filteredProjects.length === 0 ? (
                <div className="pp-empty">
                  {projects.length === 0
                    ? pick("暂无已添加项目", "No projects added yet")
                    : pick("未找到匹配项目，可在下方选择新文件夹", "No matching projects — pick a new folder below")}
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
                      onMouseEnter={() => {
                        setHighlightIdx(idx);
                        syncHoverPill(idx, false);
                      }}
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

            <div
              ref={footerRef}
              className={`pp-footer ${footHoverPill.visible ? "has-hover-pill" : ""}`}
              onMouseLeave={() => setFootHoverPill((p) => (p.visible ? { ...p, visible: false } : p))}
            >
              <div
                aria-hidden="true"
                className={`sp-hover-pill ${footHoverPill.instant ? "is-instant" : ""}`}
                style={{
                  left: 5,
                  right: 5,
                  opacity: footHoverPill.visible ? 1 : 0,
                  height: footHoverPill.h,
                  transform: `translate3d(0, ${footHoverPill.y}px, 0)`,
                }}
              />
              <button
                ref={(el) => {
                  itemRefs.current[filteredProjects.length] = el;
                }}
                type="button"
                role="option"
                data-action="pick-new-folder"
                aria-selected={false}
                className={`sp-option pp-action-option ${highlightIdx === filteredProjects.length ? "highlighted" : ""}`}
                onMouseEnter={() => {
                  setHighlightIdx(filteredProjects.length);
                  syncHoverPill(filteredProjects.length, false);
                }}
                onClick={() => commitEntry({ kind: "pick-new" })}
              >
                <FolderPlus size={13.5} className="pp-action-ico is-accent" />
                <span className="sp-option-label">{pick("选择新文件夹...", "Add Folder…")}</span>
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
                onMouseEnter={() => {
                  setHighlightIdx(filteredProjects.length + 1);
                  syncHoverPill(filteredProjects.length + 1, false);
                }}
                onClick={() => commitEntry({ kind: "no-project" })}
              >
                <FolderX size={13.5} className="pp-action-ico" />
                <span className="sp-option-label">{pick("无项目（仅对话）", "No Project (Free Chat)")}</span>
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
