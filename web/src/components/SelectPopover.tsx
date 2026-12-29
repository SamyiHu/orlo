import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import { measureRelativeBox } from "../utils/measureOffset";

export type SelectStatusDot = "online" | "offline" | "warn" | "accent" | "none";

export interface SelectOption {
  value: string;
  label: string;
  /** Optional concise label shown in the closed trigger button while full `label` shows in the menu. */
  shortLabel?: string;
  subtitle?: string;
  statusDot?: SelectStatusDot;
  icon?: React.ReactNode;
  badge?: string;
  disabled?: boolean;
  group?: string;
}

export interface SelectPopoverProps {
  value: string;
  options: SelectOption[];
  onChange: (value: string, option?: SelectOption) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  style?: React.CSSProperties;
  title?: string;
  size?: "xs" | "sm" | "md" | "pill";
  preferDirection?: "auto" | "up" | "down";
  minMenuWidth?: number;
  maxMenuWidth?: number;
  mono?: boolean;
  leadingIcon?: React.ReactNode;
  ariaLabel?: string;
  testId?: string;
}

export const SelectPopover: React.FC<SelectPopoverProps> = ({
  value,
  options,
  onChange,
  placeholder = "请选择...",
  disabled = false,
  className = "",
  style,
  title,
  size = "md",
  preferDirection = "auto",
  minMenuWidth = 176,
  maxMenuWidth = 320,
  mono = false,
  leadingIcon,
  ariaLabel,
  testId,
}) => {
  const [open, setOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const [hoverPill, setHoverPill] = useState<{ y: number; h: number; visible: boolean; instant: boolean }>({
    y: 0,
    h: 32,
    visible: false,
    instant: true,
  });
  const [placement, setPlacement] = useState<"up" | "down">("down");
  const [coords, setCoords] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    width: number;
    maxListHeight: number;
  }>({
    left: 12,
    top: 60,
    width: 200,
    maxListHeight: 360,
  });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pillReadyRef = useRef(false);

  const updateScrollFade = useCallback(() => {
    const listEl = listRef.current;
    if (!listEl) return;
    const maxScroll = listEl.scrollHeight - listEl.clientHeight;
    if (maxScroll <= 2) {
      listEl.style.setProperty("--sp-fade-top", "0px");
      listEl.style.setProperty("--sp-fade-bot", "0px");
      return;
    }
    const topFade = Math.min(22, Math.max(0, listEl.scrollTop));
    const botFade = Math.min(22, Math.max(0, maxScroll - listEl.scrollTop));
    listEl.style.setProperty("--sp-fade-top", `${topFade}px`);
    listEl.style.setProperty("--sp-fade-bot", `${botFade}px`);
  }, []);

  const syncHoverPill = useCallback((idx: number, instant = false) => {
    const innerEl = innerRef.current;
    const optEl = idx >= 0 ? optionRefs.current[idx] : null;
    const box = measureRelativeBox(optEl, innerEl);
    if (!box || box.height <= 0) {
      setHoverPill((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    const y = Math.max(0, Math.round(box.y));
    const h = Math.round(box.height);
    setHoverPill((prev) => ({
      y,
      h,
      visible: true,
      instant: instant || !prev.visible,
    }));
  }, []);

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value),
    [options, value]
  );

  const groupedSections = useMemo(() => {
    const sections: Array<{ group: string; items: Array<{ opt: SelectOption; flatIdx: number }> }> = [];
    const byGroup = new Map<string, Array<{ opt: SelectOption; flatIdx: number }>>();
    options.forEach((opt, flatIdx) => {
      const key = opt.group || "";
      if (!byGroup.has(key)) {
        const list: Array<{ opt: SelectOption; flatIdx: number }> = [];
        byGroup.set(key, list);
        sections.push({ group: key, items: list });
      }
      byGroup.get(key)!.push({ opt, flatIdx });
    });
    return sections;
  }, [options]);

  const updatePosition = () => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const hasSubtitles = options.some((o) => Boolean(o.subtitle));
    const rowEst = hasSubtitles ? 54 : 34;
    const estHeight = Math.min(360, Math.max(88, options.length * rowEst + 18));
    const width = Math.min(maxMenuWidth, Math.max(minMenuWidth, rect.width));
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const spaceBelow = window.innerHeight - rect.bottom - 10;
    const spaceAbove = rect.top - 10;

    let dir: "up" | "down";
    if (preferDirection === "up") {
      dir = spaceAbove >= Math.min(estHeight, 140) || spaceAbove >= spaceBelow ? "up" : "down";
    } else if (preferDirection === "down") {
      dir = spaceBelow >= Math.min(estHeight, 140) || spaceBelow >= spaceAbove ? "down" : "up";
    } else {
      dir = spaceBelow < estHeight && spaceAbove > spaceBelow ? "up" : "down";
    }

    const availSpace = dir === "up" ? spaceAbove : spaceBelow;
    const maxListHeight = Math.min(360, Math.max(140, Math.floor(availSpace - 16)));

    setPlacement(dir);
    if (dir === "up") {
      setCoords({ left, bottom: Math.max(8, window.innerHeight - rect.top + 6), width, maxListHeight });
    } else {
      setCoords({ left, top: Math.min(window.innerHeight - 60, rect.bottom + 6), width, maxListHeight });
    }
  };

  useLayoutEffect(() => {
    const el = menuRef.current as (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null;
    if (!open || !el) return;
    if (typeof el.showPopover === "function") {
      try {
        if (!el.matches(":popover-open")) el.showPopover();
      } catch {
        // graceful fallback to fixed z-index when Popover API is unavailable
      }
    }
    return () => {
      if (typeof el.hidePopover === "function") {
        try {
          if (el.matches(":popover-open")) el.hidePopover();
        } catch {
          // ignore
        }
      }
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const onResize = () => updatePosition();
    const onScroll = (ev: Event) => {
      if (menuRef.current && ev.target instanceof Node && menuRef.current.contains(ev.target)) {
        return;
      }
      updatePosition();
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, options.length, preferDirection]);

  useEffect(() => {
    if (!open) {
      pillReadyRef.current = false;
      setHoverPill((prev) => (prev.visible ? { ...prev, visible: false, instant: true } : prev));
      return;
    }
    const selectedIndex = options.findIndex((o) => o.value === value && !o.disabled);
    const firstEnabled = options.findIndex((o) => !o.disabled);
    const startIdx = selectedIndex >= 0 ? selectedIndex : firstEnabled;
    setHighlightIdx(startIdx);
    const raf = requestAnimationFrame(() => {
      if (startIdx >= 0) {
        optionRefs.current[startIdx]?.scrollIntoView({ block: "nearest" });
      }
      updateScrollFade();
      syncHoverPill(startIdx, true);
      pillReadyRef.current = true;
      menuRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
    // Intentionally initialize highlight & focus only when opening or value changes,
    // avoiding resets when parent passes fresh inline `options` array literals.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, value]);

  useLayoutEffect(() => {
    if (!open || !pillReadyRef.current || highlightIdx < 0) return;
    syncHoverPill(highlightIdx, false);
    updateScrollFade();
  }, [open, highlightIdx, syncHoverPill, updateScrollFade]);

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

  const closeAndFocusTrigger = () => {
    setOpen(false);
    requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
  };

  const commitOption = (opt: SelectOption) => {
    if (opt.disabled) return;
    onChange(opt.value, opt);
    closeAndFocusTrigger();
  };

  const moveHighlight = (delta: 1 | -1) => {
    if (options.length === 0) return;
    setHighlightIdx((prevIdx) => {
      let idx = prevIdx < 0 ? (delta === 1 ? -1 : 0) : prevIdx;
      for (let step = 0; step < options.length; step++) {
        idx = (idx + delta + options.length) % options.length;
        if (!options[idx]?.disabled) {
          optionRefs.current[idx]?.scrollIntoView({ block: "nearest" });
          return idx;
        }
      }
      return prevIdx;
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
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
      closeAndFocusTrigger();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      moveHighlight(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveHighlight(-1);
    } else if (e.key === "Home") {
      e.preventDefault();
      const idx = options.findIndex((o) => !o.disabled);
      if (idx >= 0) {
        setHighlightIdx(idx);
        optionRefs.current[idx]?.scrollIntoView({ block: "nearest" });
        syncHoverPill(idx, false);
      }
    } else if (e.key === "End") {
      e.preventDefault();
      for (let i = options.length - 1; i >= 0; i--) {
        if (!options[i]?.disabled) {
          setHighlightIdx(i);
          optionRefs.current[i]?.scrollIntoView({ block: "nearest" });
          syncHoverPill(i, false);
          break;
        }
      }
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const target = options[highlightIdx];
      if (target && !target.disabled) commitOption(target);
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  const triggerSizeClass =
    size === "pill"
      ? "sp-trigger-pill"
      : size === "xs"
      ? "sp-trigger-xs"
      : size === "sm"
      ? "sp-trigger-sm"
      : "sp-trigger-md";

  const statusDotClass = (dot?: SelectStatusDot) => {
    if (!dot || dot === "none") return null;
    return `sp-dot sp-dot-${dot}`;
  };

  const portalTarget =
    typeof document === "undefined"
      ? null
      : (triggerRef.current?.closest("dialog[open]") as HTMLElement | null) ?? document.body;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        data-testid={testId}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel || title || selectedOption?.label || placeholder}
        title={title || selectedOption?.label || placeholder}
        disabled={disabled}
        className={`sp-trigger ${triggerSizeClass} ${mono ? "mono" : ""} ${open ? "open" : ""} ${className}`.trim()}
        style={style}
        onClick={() => {
          if (!disabled) setOpen((v) => !v);
        }}
        onKeyDown={handleKeyDown}
      >
        {leadingIcon && (
          <span className="sp-leading-icon" style={{ display: "inline-flex", alignItems: "center", opacity: 0.78, flexShrink: 0 }}>
            {leadingIcon}
          </span>
        )}
        {!leadingIcon && selectedOption?.statusDot && selectedOption.statusDot !== "none" && (
          <span className={statusDotClass(selectedOption.statusDot) || undefined} />
        )}
        <span className={`sp-trigger-label ${!selectedOption ? "placeholder" : ""}`}>
          {selectedOption ? selectedOption.shortLabel || selectedOption.label : placeholder}
        </span>
        <ChevronDown size={size === "pill" || size === "xs" ? 11 : 13} className="sp-chevron" />
      </button>

      {open &&
        portalTarget &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            tabIndex={-1}
            {...({ popover: "manual" } as Record<string, string>)}
            className={`sp-popover sp-popover-${placement}`}
            style={{
              left: coords.left,
              top: coords.top,
              bottom: coords.bottom,
              width: coords.width,
            }}
            onKeyDown={handleKeyDown}
          >
            <div
              ref={listRef}
              className="sp-list"
              style={{ maxHeight: coords.maxListHeight }}
              onScroll={updateScrollFade}
              onMouseLeave={() => setHoverPill((prev) => (prev.visible ? { ...prev, visible: false } : prev))}
            >
              <div
                ref={innerRef}
                className={`sp-list-inner ${hoverPill.visible ? "has-hover-pill" : ""}`}
              >
                {options.length > 0 && (
                  <div
                    aria-hidden="true"
                    className={`sp-hover-pill ${hoverPill.instant ? "is-instant" : ""}`}
                    style={{
                      opacity: hoverPill.visible ? 1 : 0,
                      height: hoverPill.h,
                      transform: `translate3d(0, ${hoverPill.y}px, 0)`,
                    }}
                  />
                )}
                {options.length === 0 ? (
                  <div className="sp-empty">暂无可选项</div>
                ) : (
                  groupedSections.map((sec) => (
                    <div key={sec.group || "__default__"} className="sp-section">
                      {sec.group && <div className="sp-group-label">{sec.group}</div>}
                      {sec.items.map(({ opt, flatIdx }) => {
                        const isSelected = opt.value === value;
                        const isHighlighted = flatIdx === highlightIdx;
                        return (
                          <button
                            key={`${opt.value}-${flatIdx}`}
                            ref={(el) => {
                              optionRefs.current[flatIdx] = el;
                            }}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            disabled={opt.disabled}
                            className={`sp-option ${isSelected ? "selected" : ""} ${isHighlighted ? "highlighted" : ""} ${opt.disabled ? "disabled" : ""}`}
                            onMouseEnter={() => {
                              if (!opt.disabled) {
                                setHighlightIdx(flatIdx);
                                syncHoverPill(flatIdx, false);
                              }
                            }}
                            onClick={() => commitOption(opt)}
                          >
                            <div className={`sp-option-main ${opt.statusDot && opt.statusDot !== "none" ? "has-dot" : ""}`}>
                              <div className="sp-option-title-row">
                                {opt.statusDot && opt.statusDot !== "none" && (
                                  <span className={statusDotClass(opt.statusDot) || undefined} />
                                )}
                                {opt.icon && (
                                  <span
                                    className="sp-option-ico"
                                    style={{
                                      display: "inline-flex",
                                      alignItems: "center",
                                      flexShrink: 0,
                                      opacity: 0.86,
                                    }}
                                    aria-hidden="true"
                                  >
                                    {opt.icon}
                                  </span>
                                )}
                                <span className={`sp-option-label ${mono ? "mono" : ""}`}>{opt.label}</span>
                                {opt.badge && <span className="sp-option-badge mono">{opt.badge}</span>}
                              </div>
                              {opt.subtitle && <div className="sp-option-sub">{opt.subtitle}</div>}
                            </div>
                            <span className="sp-check-slot" aria-hidden="true">
                              {isSelected ? <Check size={13} className="sp-check" /> : null}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>,
          portalTarget
        )}
    </>
  );
};
