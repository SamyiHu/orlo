import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MessageSquarePlus, Quote } from "lucide-react";
import { useI18n } from "../../i18n";

export interface SelectionActionBarProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
  onQuoteToMain?: (selectedText: string) => void;
  onSideQuestion?: (selectedText: string, messageExcerpt?: string) => void;
}

interface FloatingSelectionState {
  text: string;
  excerpt: string;
  top: number;
  left: number;
  placement: "above" | "below";
}

function isEditableElement(node: Node | null): boolean {
  if (!node) return false;
  const el = node instanceof HTMLElement ? node : node.parentElement;
  if (!el) return false;
  return Boolean(el.closest("input, textarea, [contenteditable='true'], .ade-selection-bar"));
}

function extractEnclosingMessageExcerpt(node: Node | null): string {
  const el = node instanceof HTMLElement ? node : node?.parentElement || null;
  if (!el) return "";
  const msgEl = el.closest(".ade-msg-ai-body, .ade-msg-user-bubble, .ade-msg-ai");
  if (!msgEl) return "";
  return (msgEl.textContent || "").replace(/\s+\n/g, "\n").trim().slice(0, 1200);
}

/**
 * Lightweight floating selection toolbar for the chat conversation feed.
 * Offers `Quote (Ctrl+L)` into the main composer and `Side Question (Ctrl+E)`
 * into the non-blocking right-hand Side Question split pane.
 */
export const SelectionActionBar: React.FC<SelectionActionBarProps> = ({
  containerRef,
  onQuoteToMain,
  onSideQuestion,
}) => {
  const { pick } = useI18n();
  const [selState, setSelState] = useState<FloatingSelectionState | null>(null);
  const selStateRef = useRef<FloatingSelectionState | null>(null);
  selStateRef.current = selState;
  const rafRef = useRef<number | null>(null);

  const clearSelectionUi = useCallback(() => {
    setSelState(null);
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // ignore
    }
  }, []);

  const readCurrentSelection = useCallback((): FloatingSelectionState | null => {
    const container = containerRef.current;
    if (!container) return null;
    if (document.querySelector("dialog[open]")) return null;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const text = sel.toString().trim();
    if (text.length < 2) return null;

    const range = sel.getRangeAt(0);
    const common = range.commonAncestorContainer;
    if (!container.contains(common)) return null;
    if (isEditableElement(sel.anchorNode) || isEditableElement(sel.focusNode)) return null;

    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;

    const barWidth = 248;
    const margin = 12;
    const centerX = rect.left + rect.width / 2;
    const left = Math.max(
      margin,
      Math.min(window.innerWidth - barWidth - margin, centerX - barWidth / 2)
    );
    const placeAbove = rect.top > 64;
    const top = placeAbove
      ? Math.max(margin, rect.top - 42)
      : Math.min(window.innerHeight - 48, rect.bottom + 8);
    const excerpt = extractEnclosingMessageExcerpt(common);

    return {
      text: text.slice(0, 2400),
      excerpt,
      top,
      left,
      placement: placeAbove ? "above" : "below",
    };
  }, [containerRef]);

  const scheduleMeasure = useCallback(() => {
    if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      setSelState(readCurrentSelection());
    });
  }, [readCurrentSelection]);

  useEffect(() => {
    const container = containerRef.current;
    const onMouseUp = () => scheduleMeasure();
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.shiftKey || e.key.startsWith("Arrow")) scheduleMeasure();
    };
    const onSelChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        if (selStateRef.current) setSelState(null);
      }
    };
    const onScroll = () => {
      if (selStateRef.current) setSelState(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key === "l" && onQuoteToMain) {
        const cur = selStateRef.current || readCurrentSelection();
        if (cur?.text) {
          e.preventDefault();
          e.stopPropagation();
          onQuoteToMain(cur.text);
          clearSelectionUi();
        }
      } else if (key === "e" && onSideQuestion) {
        const cur = selStateRef.current || readCurrentSelection();
        if (cur?.text) {
          e.preventDefault();
          e.stopPropagation();
          onSideQuestion(cur.text, cur.excerpt);
          clearSelectionUi();
        }
      }
    };

    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("keyup", onKeyUp);
    document.addEventListener("selectionchange", onSelChange);
    document.addEventListener("keydown", onKeyDown, true);
    container?.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
      document.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("keyup", onKeyUp);
      document.removeEventListener("selectionchange", onSelChange);
      document.removeEventListener("keydown", onKeyDown, true);
      container?.removeEventListener("scroll", onScroll);
    };
  }, [clearSelectionUi, containerRef, onQuoteToMain, onSideQuestion, readCurrentSelection, scheduleMeasure]);

  if (!selState || (!onQuoteToMain && !onSideQuestion)) return null;

  return createPortal(
    <div
      className={`ade-selection-bar is-${selState.placement}`}
      style={{ top: `${Math.round(selState.top)}px`, left: `${Math.round(selState.left)}px` }}
      role="toolbar"
      aria-label={pick("划词快捷操作", "Selection actions")}
      data-testid="chat-selection-toolbar"
    >
      {onQuoteToMain && (
        <button
          type="button"
          className="ade-selection-bar-btn"
          data-testid="selection-quote-btn"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            onQuoteToMain(selState.text);
            clearSelectionUi();
          }}
        >
          <Quote size={12.5} />
          <span>{pick("引用", "Quote")}</span>
          <kbd>Ctrl+L</kbd>
        </button>
      )}
      {onQuoteToMain && onSideQuestion && (
        <span className="ade-selection-bar-sep" aria-hidden="true" />
      )}
      {onSideQuestion && (
        <button
          type="button"
          className="ade-selection-bar-btn is-accent"
          data-testid="selection-side-question-btn"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            onSideQuestion(selState.text, selState.excerpt);
            clearSelectionUi();
          }}
        >
          <MessageSquarePlus size={12.5} />
          <span>{pick("侧边提问", "Side Question")}</span>
          <kbd>Ctrl+E</kbd>
        </button>
      )}
    </div>,
    document.body
  );
};
