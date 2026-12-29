import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Search, X } from "lucide-react";
import type { ConfigOptionGroup, ConfigOptionItem, ConfigOptionValue } from "./AgentComposer";
import { measureRelativeBox } from "../utils/measureOffset";

interface NormalizedSection {
  groupKey: string;
  groupName: string;
  items: ConfigOptionValue[];
}

interface FlatItem {
  value: string;
  name: string;
  description?: string;
  groupName: string;
}

interface ModelPickerPopoverProps {
  option: ConfigOptionItem;
  onSelect: (value: string, label: string) => void;
  disabled?: boolean;
  placement?: "up" | "down";
  maxWidth?: number;
}

function isOptionGroup(entry: ConfigOptionValue | ConfigOptionGroup): entry is ConfigOptionGroup {
  return Boolean(entry && typeof entry === "object" && "options" in entry && Array.isArray(entry.options));
}

export function resolveConfigOptionLabel(option: ConfigOptionItem, value?: string): { name: string; groupName?: string } {
  const target = value ?? option.currentValue ?? "";
  for (const entry of option.options || []) {
    if (isOptionGroup(entry)) {
      for (const sub of entry.options) {
        if (sub.value === target) {
          return { name: sub.name || sub.value, groupName: entry.name || entry.group };
        }
      }
    } else if (entry.value === target) {
      return { name: entry.name || entry.value };
    }
  }
  return { name: target || option.name || "选择模型" };
}

export const ModelPickerPopover: React.FC<ModelPickerPopoverProps> = ({
  option,
  onSelect,
  disabled = false,
  placement = "up",
  maxWidth = 152,
}) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeGroup, setActiveGroup] = useState<string>("__all__");
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [hoverPill, setHoverPill] = useState<{ y: number; h: number; visible: boolean; instant: boolean }>({
    y: 0,
    h: 44,
    visible: false,
    instant: true,
  });
  const [coords, setCoords] = useState<{ left: number; top?: number; bottom?: number; width: number }>({
    left: 12,
    bottom: 60,
    width: 296,
  });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const listInnerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const groupsRef = useRef<HTMLDivElement>(null);
  const pillReadyRef = useRef(false);
  const [groupScroll, setGroupScroll] = useState({ left: false, right: false });

  const syncHoverPill = useCallback((idx: number, instant = false) => {
    const innerEl = listInnerRef.current;
    const optEl = idx >= 0 ? itemRefs.current[idx] : null;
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

  const syncGroupScroll = useCallback(() => {
    const el = groupsRef.current;
    if (!el) return;
    setGroupScroll({
      left: el.scrollLeft > 2,
      right: el.scrollLeft + el.clientWidth < el.scrollWidth - 2,
    });
  }, []);

  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(syncGroupScroll);
    return () => cancelAnimationFrame(raf);
  }, [open, syncGroupScroll, option.options]);

  const selectedMeta = useMemo(() => resolveConfigOptionLabel(option), [option]);

  const sections = useMemo<NormalizedSection[]>(() => {
    const grouped: NormalizedSection[] = [];
    const flat: ConfigOptionValue[] = [];
    const isPlaceholder = (item: ConfigOptionValue) =>
      /(^|[/:])custom_model_/i.test(item.value) || /(^|[/:])custom_model_/i.test(item.name || "");
    for (const entry of option.options || []) {
      if (isOptionGroup(entry)) {
        const cleanItems = entry.options.filter((item) => !isPlaceholder(item));
        if (cleanItems.length > 0) {
          grouped.push({
            groupKey: entry.group || entry.name,
            groupName: entry.name || entry.group,
            items: cleanItems,
          });
        }
      } else if (!isPlaceholder(entry)) {
        flat.push(entry);
      }
    }
    if (flat.length > 0) {
      grouped.unshift({ groupKey: "__flat__", groupName: "", items: flat });
    }
    // Put the group holding the active model first so users see their current provider right away
    const curVal = option.currentValue || "";
    const activeSecIdx = grouped.findIndex((s) => s.items.some((i) => i.value === curVal));
    if (activeSecIdx > 0) {
      const [activeSec] = grouped.splice(activeSecIdx, 1);
      grouped.unshift(activeSec);
    }
    return grouped;
  }, [option.options, option.currentValue]);

  const totalCount = useMemo(
    () => sections.reduce((sum, sec) => sum + sec.items.length, 0),
    [sections]
  );

  const hasMultipleGroups = sections.filter((s) => s.groupName).length > 1;

  const filteredSections = useMemo<NormalizedSection[]>(() => {
    const q = query.trim().toLowerCase();
    const out: NormalizedSection[] = [];
    for (const sec of sections) {
      if (activeGroup !== "__all__" && sec.groupKey !== activeGroup) continue;
      if (!q) {
        out.push(sec);
        continue;
      }
      const groupHit = sec.groupName.toLowerCase().includes(q) || sec.groupKey.toLowerCase().includes(q);
      const matched = groupHit
        ? sec.items
        : sec.items.filter(
            (item) =>
              item.name.toLowerCase().includes(q) ||
              item.value.toLowerCase().includes(q) ||
              (item.description || "").toLowerCase().includes(q)
          );
      if (matched.length > 0) {
        out.push({ ...sec, items: matched });
      }
    }
    return out;
  }, [sections, activeGroup, query]);

  const flatFiltered = useMemo<FlatItem[]>(() => {
    const out: FlatItem[] = [];
    for (const sec of filteredSections) {
      for (const item of sec.items) {
        out.push({
          value: item.value,
          name: item.name,
          description: item.description,
          groupName: sec.groupName,
        });
      }
    }
    return out;
  }, [filteredSections]);

  const updatePosition = () => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const popWidth = Math.min(344, Math.max(280, window.innerWidth - 20));
    const left = Math.max(10, Math.min(rect.left, window.innerWidth - popWidth - 10));
    const preferUp = placement === "up" ? rect.top > 240 : window.innerHeight - rect.bottom < 260 && rect.top > 260;
    if (preferUp) {
      setCoords({
        left,
        bottom: Math.max(10, window.innerHeight - rect.top + 6),
        width: popWidth,
      });
    } else {
      setCoords({
        left,
        top: Math.min(window.innerHeight - 120, rect.bottom + 6),
        width: popWidth,
      });
    }
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const onResize = () => updatePosition();
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onResize, true);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onResize, true);
    };
  }, [open, placement]);

  useEffect(() => {
    if (!open) {
      pillReadyRef.current = false;
      setQuery("");
      setActiveGroup("__all__");
      setHoverPill((prev) => (prev.visible ? { ...prev, visible: false, instant: true } : prev));
      return;
    }
    const selIdx = flatFiltered.findIndex((i) => i.value === option.currentValue);
    const startIdx = selIdx >= 0 ? selIdx : 0;
    setHighlightIdx(startIdx);
    const raf = requestAnimationFrame(() => {
      searchRef.current?.focus({ preventScroll: true });
      itemRefs.current[startIdx]?.scrollIntoView({ block: "center" });
      syncHoverPill(startIdx, true);
      pillReadyRef.current = true;
    });
    const onMouseDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (
        target &&
        !triggerRef.current?.contains(target) &&
        !popoverRef.current?.contains(target)
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const selIdx = flatFiltered.findIndex((i) => i.value === option.currentValue);
    setHighlightIdx(selIdx >= 0 ? selIdx : 0);
  }, [query, activeGroup]);

  useLayoutEffect(() => {
    if (!open || !pillReadyRef.current) return;
    if (flatFiltered.length === 0) {
      setHoverPill((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    syncHoverPill(Math.min(highlightIdx, flatFiltered.length - 1), false);
  }, [open, highlightIdx, flatFiltered.length, query, activeGroup, syncHoverPill]);

  const handlePick = (item: { value: string; name: string }) => {
    setOpen(false);
    if (item.value !== option.currentValue) {
      onSelect(item.value, item.name);
    }
  };

  let runningRowIndex = -1;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        data-testid="model-picker-trigger"
        className={`model-picker-trigger ${open ? "open" : ""}`}
        style={{ "--picker-max-w": `${maxWidth}px` } as React.CSSProperties}
        title={
          selectedMeta.groupName
            ? `${selectedMeta.groupName} / ${selectedMeta.name}（共 ${totalCount} 个可选模型）`
            : `${selectedMeta.name}（共 ${totalCount} 个可选模型）`
        }
        onClick={() => setOpen((v) => !v)}
      >
        <span className="model-picker-label">{selectedMeta.name}</span>
        {open ? <ChevronUp size={11} className="model-picker-chev" /> : <ChevronDown size={11} className="model-picker-chev" />}
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            data-testid="model-picker-popover"
            className={`model-picker-popover ${coords.bottom != null ? "is-above" : "is-below"}`}
            style={{
              left: coords.left,
              top: coords.top,
              bottom: coords.bottom,
              width: coords.width,
            }}
          >
            {/* Search Input */}
            <div className="model-picker-search-wrap">
              <Search size={13} style={{ color: "var(--text-subtle)", flexShrink: 0 }} />
              <input
                ref={searchRef}
                type="text"
                className="model-picker-search"
                placeholder="搜索模型或分组..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  const len = flatFiltered.length;
                  if (e.key === "ArrowDown" && len > 0) {
                    e.preventDefault();
                    const next = (highlightIdx + 1) % len;
                    setHighlightIdx(next);
                    itemRefs.current[next]?.scrollIntoView({ block: "nearest" });
                  } else if (e.key === "ArrowUp" && len > 0) {
                    e.preventDefault();
                    const next = (highlightIdx - 1 + len) % len;
                    setHighlightIdx(next);
                    itemRefs.current[next]?.scrollIntoView({ block: "nearest" });
                  } else if (e.key === "Enter" && len > 0) {
                    e.preventDefault();
                    const picked = flatFiltered[Math.min(highlightIdx, len - 1)];
                    if (picked) handlePick(picked);
                  }
                }}
              />
              {query ? (
                <button
                  type="button"
                  className="model-picker-clear"
                  aria-label="清除搜索"
                  onClick={() => {
                    setQuery("");
                    searchRef.current?.focus();
                  }}
                >
                  <X size={12} />
                </button>
              ) : (
                <span className="model-picker-count mono">{totalCount}</span>
              )}
            </div>

            {/* Provider Group Filter Bar (when multiple providers exist) */}
            {hasMultipleGroups && (
              <div className="model-picker-groups-wrap">
                {groupScroll.left && (
                  <button
                    type="button"
                    className="model-group-arrow left"
                    aria-label="向左查看更多分组"
                    onClick={() => {
                      groupsRef.current?.scrollBy({ left: -160, behavior: "smooth" });
                    }}
                  >
                    <ChevronLeft size={13} />
                  </button>
                )}
                <div
                  ref={groupsRef}
                  className={`model-picker-groups ${groupScroll.left ? "fade-left" : ""} ${groupScroll.right ? "fade-right" : ""}`}
                  onScroll={syncGroupScroll}
                  onWheel={(e) => {
                    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                      e.currentTarget.scrollLeft += e.deltaY;
                    }
                  }}
                >
                  <button
                    type="button"
                    className={`model-group-pill ${activeGroup === "__all__" ? "active" : ""}`}
                    onClick={(e) => {
                      setActiveGroup("__all__");
                      e.currentTarget.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
                    }}
                  >
                    <span>全部</span>
                    <span className="mono">{totalCount}</span>
                  </button>
                  {sections
                    .filter((s) => s.groupName)
                    .map((sec) => (
                      <button
                        key={sec.groupKey}
                        type="button"
                        className={`model-group-pill ${activeGroup === sec.groupKey ? "active" : ""}`}
                        onClick={(e) => {
                          setActiveGroup(sec.groupKey);
                          e.currentTarget.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
                        }}
                      >
                        <span>{sec.groupName}</span>
                        <span className="mono">{sec.items.length}</span>
                      </button>
                    ))}
                </div>
                {groupScroll.right && (
                  <button
                    type="button"
                    className="model-group-arrow right"
                    aria-label="向右查看更多分组"
                    onClick={() => {
                      groupsRef.current?.scrollBy({ left: 160, behavior: "smooth" });
                    }}
                  >
                    <ChevronRight size={13} />
                  </button>
                )}
              </div>
            )}

            {/* Scrollable Grouped Model List with Silky Sliding Hover Pill */}
            <div
              className="model-picker-list"
              onMouseLeave={() =>
                setHoverPill((prev) => (prev.visible ? { ...prev, visible: false } : prev))
              }
            >
              {filteredSections.length === 0 ? (
                <div className="model-picker-empty">
                  <span>未找到匹配模型</span>
                  {activeGroup !== "__all__" && (
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => setActiveGroup("__all__")}
                    >
                      在全部 {totalCount} 个模型中搜索
                    </button>
                  )}
                </div>
              ) : (
                <div
                  ref={listInnerRef}
                  className={`model-picker-list-inner ${hoverPill.visible ? "has-hover-pill" : ""}`}
                >
                  <div
                    aria-hidden="true"
                    data-testid="model-picker-hover-pill"
                    className={`sp-hover-pill model-picker-hover-pill ${hoverPill.instant ? "is-instant" : ""}`}
                    style={{
                      opacity: hoverPill.visible ? 1 : 0,
                      height: hoverPill.h,
                      transform: `translate3d(0, ${hoverPill.y}px, 0)`,
                    }}
                  />
                  {filteredSections.map((sec) => (
                    <div key={sec.groupKey || "flat"} className="model-picker-section">
                      {sec.groupName && (
                        <div className="model-picker-group-head">
                          <span>{sec.groupName}</span>
                          <span className="mono">{sec.items.length}</span>
                        </div>
                      )}
                      {sec.items.map((item) => {
                        runningRowIndex += 1;
                        const rowIdx = runningRowIndex;
                        const isSelected = item.value === option.currentValue;
                        const isHighlighted = rowIdx === highlightIdx;
                        let rawSub = item.value && item.value !== item.name ? item.value : item.description || "";
                        if (rawSub.startsWith("[") && rawSub.endsWith("]")) {
                          try {
                            const parsed = JSON.parse(rawSub);
                            if (Array.isArray(parsed)) rawSub = parsed.filter(Boolean).join(" / ");
                          } catch {
                            // keep raw
                          }
                        }
                        const subText = rawSub.length > 48 ? `${rawSub.slice(0, 48)}…` : rawSub;
                        return (
                          <button
                            key={item.value}
                            ref={(el) => {
                              itemRefs.current[rowIdx] = el;
                            }}
                            type="button"
                            className={`model-picker-item ${isSelected ? "selected" : ""} ${isHighlighted ? "highlighted" : ""}`}
                            title={item.description ? `${item.name} (${item.value}) — ${item.description}` : item.value}
                            onMouseEnter={() => {
                              setHighlightIdx(rowIdx);
                              syncHoverPill(rowIdx, false);
                            }}
                            onClick={() => handlePick(item)}
                          >
                            <div className="model-picker-item-text">
                              <span className="model-picker-item-name">{item.name}</span>
                              {subText && <span className="model-picker-item-sub mono">{subText}</span>}
                            </div>
                            {isSelected && <Check size={14} className="model-picker-check" />}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
