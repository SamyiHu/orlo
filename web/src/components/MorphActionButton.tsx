import React from "react";
import { Loader2 } from "lucide-react";

export type MorphButtonStatus = "idle" | "loading" | "done" | "error";

export interface MorphActionButtonProps {
  status: MorphButtonStatus;
  idleLabel: string;
  loadingLabel?: string;
  doneLabel?: string;
  errorLabel?: string;
  idleIcon?: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  disabled?: boolean;
  title?: string;
  testId?: string;
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
}

const ORDER: MorphButtonStatus[] = ["idle", "loading", "done", "error"];

/**
 * M3: Inline blur-slide async status button adapted from uilibrary.dev Action Button.
 * Swaps idle -> loading -> done labels inside a single `grid-area: 1/1` container
 * with zero layout jump and an animated `stroke-dashoffset` checkmark on completion.
 */
export const MorphActionButton: React.FC<MorphActionButtonProps> = ({
  status,
  idleLabel,
  loadingLabel,
  doneLabel = "已完成",
  errorLabel = "操作失败",
  idleIcon,
  className = "btn btn-sm btn-primary",
  style,
  disabled = false,
  title,
  testId,
  onClick,
}) => {
  const slots: Array<{ key: MorphButtonStatus; label: string; icon: React.ReactNode }> = [
    { key: "idle", label: idleLabel, icon: idleIcon ?? null },
  ];
  if (loadingLabel) {
    slots.push({
      key: "loading",
      label: loadingLabel,
      icon: <Loader2 size={13} className="spin" />,
    });
  }
  slots.push({
    key: "done",
    label: doneLabel,
    icon: (
      <svg
        className="wf-morph-check"
        width={13}
        height={13}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path className="wf-morph-check-path" d="M5 13l4 4L19 7" />
      </svg>
    ),
  });
  if (status === "error") {
    slots.push({
      key: "error",
      label: errorLabel,
      icon: null,
    });
  }

  const curRank = ORDER.indexOf(status);

  return (
    <button
      type="button"
      className={`${className} wf-morph-btn is-${status}`.trim()}
      style={style}
      disabled={disabled || status === "loading"}
      title={title}
      data-testid={testId}
      data-morph-status={status}
      onClick={onClick}
    >
      {slots.map((slot) => {
        const rank = ORDER.indexOf(slot.key);
        const state =
          slot.key === status
            ? "active"
            : rank < curRank
              ? "hidden-above"
              : "hidden-below";
        return (
          <span
            key={slot.key}
            className={`wf-morph-slot is-${state}`}
            aria-hidden={slot.key !== status}
          >
            {slot.icon}
            <span>{slot.label}</span>
          </span>
        );
      })}
    </button>
  );
};
