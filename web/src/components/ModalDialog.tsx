import React, { useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import {
  consumeRecentFloatingEscapeHandled,
  shouldModalDeferEscape,
} from "../utils/floatingLayer";

export interface ModalDialogProps {
  open: boolean;
  onClose: () => void;
  className?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  testId?: string;
  closeOnBackdrop?: boolean;
  closeOnEsc?: boolean;
  children: React.ReactNode;
}

function hasOpenInlinePopover(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector(".sp-popover, .model-picker-popover"));
}

function isTargetInsideAuxTopLayer(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(".sp-popover, .model-picker-popover, .wf-toast-stack, .float-win, .window-dock")
  );
}

/**
 * Modern Web Guidance native `<dialog>` modal primitive for Orlo.
 * - Renders in the browser Top Layer via `showModal()` (no z-index battles).
 * - Pairs native `closedby` with a `pointerdown`+`pointerup` outside-rect fallback.
 * - Guards Escape dismissal while `SelectPopover` / `ModelPickerPopover` is open.
 * - Uses `@starting-style` + `transition-behavior: allow-discrete` with reduced-motion & lite-mode fallback.
 */
export const ModalDialog: React.FC<ModalDialogProps> = ({
  open,
  onClose,
  className = "",
  ariaLabel,
  ariaLabelledBy,
  testId,
  closeOnBackdrop = true,
  closeOnEsc = true,
  children,
}) => {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pointerDownOutsideRef = useRef(false);
  const isOpenRef = useRef(open);
  isOpenRef.current = open;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      try {
        window.dispatchEvent(new CustomEvent("wf:modal-opened"));
        const stalePopovers = document.querySelectorAll<HTMLElement>(
          "[popover]:not(.sp-popover):not(.model-picker-popover):not(.wf-toast-stack):not(.float-win):not(.window-dock)"
        );
        stalePopovers.forEach((pop) => {
          try {
            if (pop.matches(":popover-open")) {
              (pop as HTMLElement & { hidePopover?: () => void }).hidePopover?.();
            }
          } catch {
            // ignore
          }
        });
      } catch {
        // ignore
      }
      if (!el.open) {
        try {
          el.showModal();
        } catch {
          el.setAttribute("open", "");
        }
      }
    } else if (el.open) {
      try {
        el.close();
      } catch {
        el.removeAttribute("open");
      }
    }
  }, [open]);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el || !open) return;

    const handleCancel = (e: Event) => {
      e.preventDefault();
      if (
        !closeOnEsc ||
        shouldModalDeferEscape({
          recentFloatingEscapeConsumed: consumeRecentFloatingEscapeHandled(),
          hasOpenInlinePopover: hasOpenInlinePopover(),
        })
      ) {
        return;
      }
      onCloseRef.current();
    };

    const handleClose = () => {
      // Sync React state if closed via native CloseWatcher / Esc while React still thinks it's open.
      if (isOpenRef.current) {
        onCloseRef.current();
      }
    };

    el.addEventListener("cancel", handleCancel);
    el.addEventListener("close", handleClose);
    return () => {
      el.removeEventListener("cancel", handleCancel);
      el.removeEventListener("close", handleClose);
    };
  }, [open, closeOnEsc]);

  if (!open || typeof document === "undefined") return null;

  const isOutsideDialog = (e: React.PointerEvent<HTMLDialogElement>) => {
    const el = dialogRef.current;
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return (
      e.clientX < rect.left ||
      e.clientX > rect.right ||
      e.clientY < rect.top ||
      e.clientY > rect.bottom
    );
  };

  return createPortal(
    <dialog
      ref={dialogRef}
      className={`wf-modal-dialog ${className}`.trim()}
      aria-label={ariaLabelledBy ? undefined : ariaLabel}
      aria-labelledby={ariaLabelledBy}
      data-testid={testId}
      {...({ closedby: "closerequest" } as Record<string, string>)}
      onPointerDown={(e) => {
        if (!closeOnBackdrop || isTargetInsideAuxTopLayer(e.target) || hasOpenInlinePopover()) {
          pointerDownOutsideRef.current = false;
          return;
        }
        pointerDownOutsideRef.current = e.target === dialogRef.current && isOutsideDialog(e);
      }}
      onPointerUp={(e) => {
        if (!pointerDownOutsideRef.current) return;
        pointerDownOutsideRef.current = false;
        if (!closeOnBackdrop || isTargetInsideAuxTopLayer(e.target) || hasOpenInlinePopover()) return;
        if (e.target === dialogRef.current && isOutsideDialog(e)) {
          onCloseRef.current();
        }
      }}
    >
      {children}
    </dialog>,
    document.body
  );
};
