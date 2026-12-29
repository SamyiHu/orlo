import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check } from "lucide-react";
import { useI18n } from "../i18n";
import { useRunStore } from "../stores/runStore";
import {
  loadUiPrefs,
  saveUiPrefs,
  subscribeUiPrefs,
  type ChatWidthPreset,
  type HomeLayoutPreset,
  type TraceDisplayMode,
} from "../utils/uiPrefs";

interface LayoutPrefsPopoverButtonProps {
  buttonClassName?: string;
  onBeforeOpen?: () => void;
  externalOpen?: boolean;
  onExternalOpenChange?: (open: boolean) => void;
  testId?: string;
}

function renderWidthGlyph(preset: ChatWidthPreset, size = 14) {
  const barX = preset === "narrow" ? 4.5 : preset === "standard" ? 3 : 1.5;
  const barW = preset === "narrow" ? 5 : preset === "standard" ? 8 : 11;
  return (
    <svg width={size} height={size} viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path
        d="M1.25 2.5V11.5M12.75 2.5V11.5"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        opacity={preset === "wide" ? 0.35 : 0.45}
      />
      <rect x={barX} y="3.2" width={barW} height="1.5" rx="0.75" fill="currentColor" />
      <rect x={barX} y="6.25" width={barW} height="1.5" rx="0.75" fill="currentColor" />
      <rect
        x={barX}
        y="9.3"
        width={Math.max(3.5, barW * 0.72)}
        height="1.5"
        rx="0.75"
        fill="currentColor"
        opacity="0.75"
      />
    </svg>
  );
}

export const LayoutPrefsPopoverButton: React.FC<LayoutPrefsPopoverButtonProps> = ({
  buttonClassName = "btn btn-xs btn-ghost ade-header-icon-btn ade-width-trigger",
  onBeforeOpen,
  externalOpen,
  onExternalOpenChange,
  testId = "chat-width-selector",
}) => {
  const { t, pick } = useI18n();
  const showToast = useRunStore((s) => s.showToast);

  const [chatWidth, setChatWidth] = useState<ChatWidthPreset>(
    () => loadUiPrefs().chatWidth || "standard"
  );
  const [homeLayout, setHomeLayout] = useState<HomeLayoutPreset>(
    () => loadUiPrefs().homeLayout || "classic"
  );
  const [traceDisplayMode, setTraceDisplayMode] = useState<TraceDisplayMode>(
    () => loadUiPrefs().traceDisplayMode || "segmented"
  );
  const [internalOpen, setInternalOpen] = useState(false);

  const isControlled = typeof externalOpen === "boolean";
  const open = isControlled ? externalOpen : internalOpen;
  const setOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === "function" ? next(open) : next;
      if (isControlled) {
        onExternalOpenChange?.(resolved);
      } else {
        setInternalOpen(resolved);
      }
    },
    [isControlled, onExternalOpenChange, open]
  );

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ top: number; right: number } | null>(null);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [hoverPill, setHoverPill] = useState<{ y: number; h: number; visible: boolean; instant: boolean }>({
    y: 0,
    h: 30,
    visible: false,
    instant: true,
  });

  useEffect(
    () =>
      subscribeUiPrefs((next) => {
        setChatWidth(next.chatWidth || "standard");
        setHomeLayout(next.homeLayout || "classic");
        setTraceDisplayMode(next.traceDisplayMode || "segmented");
      }),
    []
  );

  const updateCoords = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const right = Math.max(8, window.innerWidth - rect.right);
    const top = Math.min(window.innerHeight - 280, rect.bottom + 6);
    setCoords({ top: Math.max(8, top), right });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    updateCoords();
    const onScrollOrResize = () => updateCoords();
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    return () => {
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
    };
  }, [open, updateCoords]);

  const hasCoords = Boolean(coords);
  useLayoutEffect(() => {
    const el = popoverRef.current as (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null;
    if (!open || !hasCoords || !el) return;
    try {
      if (!el.matches(":popover-open")) el.showPopover?.();
    } catch {
      // ignore unsupported environments
    }
    return () => {
      try {
        if (el.matches(":popover-open")) el.hidePopover?.();
      } catch {
        // ignore
      }
    };
  }, [open, hasCoords]);

  useEffect(() => {
    if (!open) {
      setHoveredKey(null);
      setHoverPill((prev) => ({ ...prev, visible: false, instant: true }));
      return;
    }
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, setOpen]);

  const homeLayoutOptions: Array<{ id: HomeLayoutPreset; label: string; meta: string }> = [
    { id: "classic", label: pick("经典居中", "Classic"), meta: pick("居中", "Center") },
    { id: "antigravity", label: pick("极简底舱", "Bottom Dock"), meta: pick("底舱", "Dock") },
    { id: "codex", label: pick("工程看板", "Project Board"), meta: pick("看板", "Board") },
    { id: "docked", label: pick("沉底极简", "Docked"), meta: pick("极简", "Minimal") },
  ];

  const syncHoverPill = (key: string, el: HTMLElement) => {
    const list = listRef.current;
    if (!list) return;
    const listRect = list.getBoundingClientRect();
    const itemRect = el.getBoundingClientRect();
    const nextY = itemRect.top - listRect.top;
    const nextH = itemRect.height;
    setHoveredKey(key);
    setHoverPill((prev) => ({
      y: nextY,
      h: nextH,
      visible: true,
      instant: !prev.visible,
    }));
  };

  const handleSelectChatWidth = (nextWidth: ChatWidthPreset) => {
    setChatWidth(nextWidth);
    saveUiPrefs({ chatWidth: nextWidth });
    setOpen(false);
    const label =
      nextWidth === "narrow"
        ? pick("窄屏精读", "Narrow")
        : nextWidth === "wide"
          ? pick("宽屏展示", "Wide")
          : pick("标准宽度", "Standard");
    showToast(pick(`已切换阅读宽度：${label}`, `Reading width: ${label}`), "info");
  };

  const handleSelectHomeLayout = (nextLayout: HomeLayoutPreset, label: string) => {
    setHomeLayout(nextLayout);
    saveUiPrefs({ homeLayout: nextLayout });
    setOpen(false);
    showToast(pick(`已切换新会话布局：${label}`, `Home layout: ${label}`), "info");
  };

  const handleSelectTraceDisplayMode = (nextMode: TraceDisplayMode, label: string) => {
    setTraceDisplayMode(nextMode);
    saveUiPrefs({ traceDisplayMode: nextMode });
    setOpen(false);
    showToast(pick(`已切换轨迹展示：${label}`, `Trace mode: ${label}`), "info");
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`${buttonClassName} ${open ? "ade-header-toggle-active is-active" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("appearance.chatWidth")}
        data-testid={testId}
        title={pick(
          `页面排版：${chatWidth === "narrow" ? "窄屏精读" : chatWidth === "wide" ? "宽屏展示" : "标准宽度"} · 新会话布局：${homeLayoutOptions.find((o) => o.id === homeLayout)?.label || "经典居中"}（点击切换）`,
          `Width: ${chatWidth} · Home layout: ${homeLayoutOptions.find((o) => o.id === homeLayout)?.label || "Classic"}`
        )}
        onClick={() => {
          if (!open) onBeforeOpen?.();
          setHoverPill((prev) => ({ ...prev, visible: false, instant: true }));
          setOpen((v) => !v);
        }}
      >
        {renderWidthGlyph(chatWidth, 14)}
      </button>

      {open &&
        coords &&
        createPortal(
          <div
            ref={popoverRef}
            popover="manual"
            className="ade-width-popover ade-layout-prefs-popover"
            role="menu"
            aria-label={t("appearance.chatWidth")}
            style={{ top: coords.top, right: coords.right }}
          >
            <div className="ade-width-popover-head">{pick("阅读宽度", "Reading Width")}</div>
            <div
              ref={listRef}
              className={`ade-width-popover-list ${hoverPill.visible ? "has-hover-pill" : ""}`}
              onMouseLeave={() => {
                setHoveredKey(null);
                setHoverPill((prev) => ({ ...prev, visible: false }));
              }}
            >
              <span
                aria-hidden="true"
                className={`ade-width-hover-pill ${hoverPill.instant ? "is-instant" : ""}`}
                style={{
                  opacity: hoverPill.visible ? 1 : 0,
                  height: hoverPill.h,
                  transform: `translate3d(0, ${hoverPill.y}px, 0)`,
                }}
              />
              {([
                { id: "narrow" as ChatWidthPreset, label: pick("窄屏精读", "Narrow") },
                { id: "standard" as ChatWidthPreset, label: pick("标准宽度", "Standard") },
                { id: "wide" as ChatWidthPreset, label: pick("宽屏展示", "Wide") },
              ]).map((opt) => {
                const active = chatWidth === opt.id;
                const itemKey = `width:${opt.id}`;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    data-testid={`chat-width-${opt.id}`}
                    className={`ade-width-popover-item ${active ? "active" : ""} ${
                      hoveredKey === itemKey ? "is-hovered" : ""
                    }`}
                    onMouseEnter={(e) => syncHoverPill(itemKey, e.currentTarget)}
                    onClick={() => handleSelectChatWidth(opt.id)}
                  >
                    <span className="ade-width-popover-ico">{renderWidthGlyph(opt.id, 14)}</span>
                    <span className="ade-width-popover-label">{opt.label}</span>
                    <span className="ade-width-popover-check">{active ? <Check size={12} /> : null}</span>
                  </button>
                );
              })}

              <div className="ade-width-popover-sep" role="separator" />
              <div className="ade-width-popover-subhead">{pick("新会话布局", "Home Layout")}</div>
              {homeLayoutOptions.map((opt) => {
                const active = homeLayout === opt.id;
                const itemKey = `layout:${opt.id}`;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    data-testid={`header-home-layout-${opt.id}`}
                    className={`ade-width-popover-item ${active ? "active" : ""} ${
                      hoveredKey === itemKey ? "is-hovered" : ""
                    }`}
                    onMouseEnter={(e) => syncHoverPill(itemKey, e.currentTarget)}
                    onClick={() => handleSelectHomeLayout(opt.id, opt.label)}
                  >
                    <span className="ade-width-popover-label">{opt.label}</span>
                    <span className="ade-width-popover-meta">{opt.meta}</span>
                    <span className="ade-width-popover-check">{active ? <Check size={12} /> : null}</span>
                  </button>
                );
              })}

              <div className="ade-width-popover-sep" role="separator" />
              <div className="ade-width-popover-subhead">{t("appearance.traceMode")}</div>
              {([
                {
                  id: "segmented" as TraceDisplayMode,
                  label: t("appearance.traceSegmented"),
                  meta: pick("流式", "Flow"),
                },
                {
                  id: "unified" as TraceDisplayMode,
                  label: t("appearance.traceUnified"),
                  meta: pick("聚合", "Fold"),
                },
              ]).map((opt) => {
                const active = traceDisplayMode === opt.id;
                const itemKey = `trace:${opt.id}`;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    data-testid={`header-trace-mode-${opt.id}`}
                    className={`ade-width-popover-item ${active ? "active" : ""} ${
                      hoveredKey === itemKey ? "is-hovered" : ""
                    }`}
                    onMouseEnter={(e) => syncHoverPill(itemKey, e.currentTarget)}
                    onClick={() => handleSelectTraceDisplayMode(opt.id, opt.label)}
                  >
                    <span className="ade-width-popover-label">{opt.label}</span>
                    <span className="ade-width-popover-meta">{opt.meta}</span>
                    <span className="ade-width-popover-check">{active ? <Check size={12} /> : null}</span>
                  </button>
                );
              })}
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
