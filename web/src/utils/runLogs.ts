import type { RunLogEntry } from "../types";

const RUST_LOG_LINE_RE = /^\[([^\]]+)\]\s+\[([^\]]+)\]\s+\[([^\]]*)\]\s*(.*)$/;

function normalizeLevel(raw: unknown): string {
  const up = String(raw || "INFO").trim().toUpperCase();
  if (up === "ERROR" || up === "ERR") return "ERROR";
  if (up === "WARN" || up === "WARNING") return "WARN";
  return up || "INFO";
}

/**
 * Normalizes both Rust backend formatted log strings (`"[ISO_TS] [LEVEL] [STEP_ID] message"`)
 * and structured `RunLogEntry` objects into a consistent `RunLogEntry` shape.
 */
export function normalizeRunLogEntry(raw: RunLogEntry | string | null | undefined): RunLogEntry {
  if (raw && typeof raw === "object") {
    return {
      ts: typeof raw.ts === "string" ? raw.ts : "",
      level: normalizeLevel(raw.level),
      step_id:
        typeof raw.step_id === "string" && raw.step_id.trim().length > 0
          ? raw.step_id.trim()
          : null,
      message:
        typeof raw.message === "string"
          ? raw.message
          : raw.message != null
            ? String(raw.message)
            : "",
    };
  }
  const text = typeof raw === "string" ? raw : raw != null ? String(raw) : "";
  const trimmed = text.trim();
  if (!trimmed) {
    return { ts: "", level: "INFO", step_id: null, message: "" };
  }
  const match = trimmed.match(RUST_LOG_LINE_RE);
  if (match) {
    const [, ts, level, stepId, message] = match;
    return {
      ts: ts.trim(),
      level: normalizeLevel(level),
      step_id: stepId.trim() || null,
      message,
    };
  }
  return { ts: "", level: "INFO", step_id: null, message: trimmed };
}

/**
 * Extracts compact `HH:MM:SS` time from ISO timestamps while preserving custom short time strings.
 */
export function formatRunLogTime(ts?: string | null): string {
  const s = (ts || "").trim();
  if (!s) return "";
  const tIdx = s.indexOf("T");
  if (tIdx >= 0 && s.length >= tIdx + 9) {
    return s.slice(tIdx + 1, tIdx + 9);
  }
  if (/^\d{2}:\d{2}:\d{2}/.test(s)) {
    return s.slice(0, 8);
  }
  return s.slice(0, 19);
}
