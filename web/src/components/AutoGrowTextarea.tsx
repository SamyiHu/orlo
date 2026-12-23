import React, { forwardRef, useCallback, useLayoutEffect, useRef } from "react";

export interface AutoGrowTextareaProps
  extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  /** Minimum height in px (defaults to 68) */
  minHeight?: number;
  /** Maximum height in px before smooth thin scrolling activates (defaults to 260) */
  maxHeight?: number;
}

/**
 * Multi-line textarea that automatically expands to fit its full content without
 * half-line clipping, spurious scrollbars, or resize handles. Re-measures on both
 * value changes and container width changes (e.g. responsive inspector resizing).
 */
export const AutoGrowTextarea = forwardRef<HTMLTextAreaElement, AutoGrowTextareaProps>(
  ({ minHeight = 68, maxHeight = 260, className = "textarea", style, value, defaultValue, onChange, ...rest }, forwardedRef) => {
    const innerRef = useRef<HTMLTextAreaElement | null>(null);

    const assignRef = useCallback(
      (node: HTMLTextAreaElement | null) => {
        innerRef.current = node;
        if (typeof forwardedRef === "function") {
          forwardedRef(node);
        } else if (forwardedRef) {
          forwardedRef.current = node;
        }
      },
      [forwardedRef]
    );

    const syncHeight = useCallback(() => {
      const el = innerRef.current;
      if (!el) return;
      el.style.height = "auto";
      const contentH = el.scrollHeight + 2;
      const clamped = Math.min(maxHeight, Math.max(minHeight, contentH));
      el.style.height = `${clamped}px`;
      el.style.overflowY = contentH > maxHeight ? "auto" : "hidden";
    }, [minHeight, maxHeight]);

    useLayoutEffect(() => {
      syncHeight();
    }, [value, defaultValue, syncHeight]);

    useLayoutEffect(() => {
      const el = innerRef.current;
      if (!el || typeof ResizeObserver === "undefined") return;
      let rafId = 0;
      let lastWidth = el.clientWidth;
      const ro = new ResizeObserver(() => {
        const w = el.clientWidth;
        if (w === lastWidth) return;
        lastWidth = w;
        cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(syncHeight);
      });
      ro.observe(el);
      return () => {
        cancelAnimationFrame(rafId);
        ro.disconnect();
      };
    }, [syncHeight]);

    return (
      <textarea
        ref={assignRef}
        className={className}
        value={value}
        defaultValue={defaultValue}
        style={{
          minHeight,
          maxHeight,
          ...style,
        }}
        onChange={(e) => {
          onChange?.(e);
          requestAnimationFrame(syncHeight);
        }}
        {...rest}
      />
    );
  }
);

AutoGrowTextarea.displayName = "AutoGrowTextarea";
