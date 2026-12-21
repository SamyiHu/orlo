import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronUp } from "lucide-react";

export type SelectStatusDot = "online" | "offline" | "warn" | "accent" | "none";

export interface SelectOption {
  value: string;
  label: string;
  subtitle?: string;
  statusDot?: SelectStatusDot;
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
}) => {
  const [open, setOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const [placement, setPlacement] = useState<"up" | "down">("down");
  const [coords, setCoords] = useState<{ left: number; top?: number; bottom?: number; width: number }>({
    left: 12,
    top: 60,
    width: 200,
  });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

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
    const estHeight = Math.min(312, Math.max(88, options.length * 36 + 16));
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

    setPlacement(dir);
    if (dir === "up") {
      setCoords({ left, bottom: Math.max(8, window.innerHeight - rect.top + 6), width });
    } else {
      setCoords({ left, top: Math.min(window.innerHeight - 60, rect.bottom + 6), width });
    }
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const onScrollOrResize = () => updatePosition();
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    return () => {
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
    };
  }, [open, options.length, preferDirection]);

  useEffect(() => {
    if (!open) return;
    const selectedIndex = options.findIndex((o) => o.value === value && !o.disabled);
    const firstEnabled = options.findIndex((o) => !o.disabled);
    const startIdx = selectedIndex >= 0 ? selectedIndex : firstEnabled;
    setHighlightIdx(startIdx);
    const raf = requestAnimationFrame(() => {
      if (startIdx >= 0) {
        optionRefs.current[startIdx]?.scrollIntoView({ block: "nearest" });
      }
      menuRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, value, options]);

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
    let idx = highlightIdx;
    for (let step = 0; step < options.length; step++) {
      idx = (idx + delta + options.length) % options.length;
      if (!options[idx]?.disabled) {
        setHighlightIdx(idx);
        optionRefs.current[idx]?.scrollIntoView({ block: "nearest" });
        return;
      }
    }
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
      }
    } else if (e.key === "End") {
      e.preventDefault();
      for (let i = options.length - 1; i >= 0; i--) {
        if (!options[i]?.disabled) {
          setHighlightIdx(i);
          optionRefs.current[i]?.scrollIntoView({ block: "nearest" });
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

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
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
          {selectedOption ? selectedOption.label : placeholder}
        </span>
        {open ? (
          <ChevronUp size={size === "pill" || size === "xs" ? 11 : 13} className="sp-chevron" />
        ) : (
          <ChevronDown size={size === "pill" || size === "xs" ? 11 : 13} className="sp-chevron" />
        )}
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            tabIndex={-1}
            className={`sp-popover sp-popover-${placement}`}
            style={{
              left: coords.left,
              top: coords.top,
              bottom: coords.bottom,
              width: coords.width,
            }}
            onKeyDown={handleKeyDown}
          >
            <div className="sp-list">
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
                            if (!opt.disabled) setHighlightIdx(flatIdx);
                          }}
                          onClick={() => commitOption(opt)}
                        >
                          <div className={`sp-option-main ${opt.statusDot && opt.statusDot !== "none" ? "has-dot" : ""}`}>
                            <div className="sp-option-title-row">
                              {opt.statusDot && opt.statusDot !== "none" && (
                                <span className={statusDotClass(opt.statusDot) || undefined} />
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
          </div>,
          document.body
        )}
    </>
  );
};
