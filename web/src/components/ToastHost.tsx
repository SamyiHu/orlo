import React, { useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { useRunStore, type ToastItem } from "../stores/runStore";

const ToastCard: React.FC<{ item: ToastItem; onDismiss: (id: number) => void }> = ({
  item,
  onDismiss,
}) => {
  const [exiting, setExiting] = useState(false);
  const [paused, setPaused] = useState(false);
  const remainingRef = useRef(item.duration);
  const startedAtRef = useRef(Date.now());
  const timerRef = useRef<number | null>(null);

  const triggerClose = () => {
    if (exiting) return;
    setExiting(true);
    window.setTimeout(() => onDismiss(item.id), 170);
  };

  useEffect(() => {
    if (paused || exiting) return;
    startedAtRef.current = Date.now();
    timerRef.current = window.setTimeout(triggerClose, Math.max(200, remainingRef.current));
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
    };
  }, [paused, exiting]);

  return (
    <div
      role={item.tone === "error" ? "alert" : "status"}
      aria-live={item.tone === "error" ? "assertive" : "polite"}
      className={`wf-toast tone-${item.tone} ${exiting ? "is-exiting" : ""}`}
      style={{ "--toast-dur": `${item.duration}ms` } as React.CSSProperties}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      <span className="wf-toast-badge" aria-hidden="true">
        {item.tone === "error" ? (
          <AlertCircle size={14} />
        ) : item.tone === "ok" ? (
          <CheckCircle2 size={14} />
        ) : (
          <Info size={14} />
        )}
      </span>
      <span className="wf-toast-text">{item.text}</span>
      <button
        type="button"
        className="wf-toast-close"
        aria-label="关闭通知"
        onClick={triggerClose}
      >
        <X size={13} />
      </button>
      <span className="wf-toast-progress" aria-hidden="true" />
    </div>
  );
};

export const ToastHost: React.FC = () => {
  const toasts = useRunStore((s) => s.toasts);
  const dismissToast = useRunStore((s) => s.dismissToast);

  if (toasts.length === 0) return null;

  return (
    <div className="wf-toast-stack" aria-label="系统通知">
      {toasts.map((item) => (
        <ToastCard key={item.id} item={item} onDismiss={dismissToast} />
      ))}
    </div>
  );
};
