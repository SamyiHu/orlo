export type NativeDragKind = "enter" | "over" | "drop" | "leave";

export interface NormalizedNativeDragPayload {
  kind: NativeDragKind;
  paths: string[];
  x?: number;
  y?: number;
}

const VALID_KINDS = new Set<string>(["enter", "over", "drop", "leave"]);

function kindFromEventName(name: unknown): NativeDragKind | null {
  if (typeof name !== "string") return null;
  const lower = name.trim().toLowerCase();
  if (lower === "tauri://drag-enter" || lower === "drag-enter") return "enter";
  if (lower === "tauri://drag-over" || lower === "drag-over") return "over";
  if (lower === "tauri://drag-drop" || lower === "drag-drop") return "drop";
  if (lower === "tauri://drag-leave" || lower === "drag-leave") return "leave";
  if (VALID_KINDS.has(lower)) return lower as NativeDragKind;
  return null;
}

function normalizePaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    out.push(trimmed.replace(/\\/g, "/"));
  }
  return out;
}

function readCoordPair(
  obj: Record<string, unknown>
): { x?: number; y?: number } {
  const pos =
    obj.position && typeof obj.position === "object"
      ? (obj.position as Record<string, unknown>)
      : null;
  const x =
    typeof pos?.x === "number" && Number.isFinite(pos.x)
      ? pos.x
      : typeof obj.x === "number" && Number.isFinite(obj.x)
        ? obj.x
        : undefined;
  const y =
    typeof pos?.y === "number" && Number.isFinite(pos.y)
      ? pos.y
      : typeof obj.y === "number" && Number.isFinite(obj.y)
        ? obj.y
        : undefined;
  return { x, y };
}

/**
 * Normalizes drag-drop events from:
 * 1) `wf:native-drag` CustomEvent detail (`{ kind, paths, x, y }`)
 * 2) Tauri v2 `getCurrentWebview().onDragDropEvent` (`{ event?, payload: { type, paths?, position? } }`)
 * 3) Tauri v2 raw `event.listen("tauri://drag-*")` (`{ event: "tauri://drag-*", payload: { paths?, position? } | null }`)
 */
export function normalizeTauriDragEvent(
  raw: unknown
): NormalizedNativeDragPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;

  // Direct `wf:native-drag` detail shape
  if (typeof rec.kind === "string" && VALID_KINDS.has(rec.kind.toLowerCase())) {
    const kind = rec.kind.toLowerCase() as NativeDragKind;
    const { x, y } = readCoordPair(rec);
    return {
      kind,
      paths: normalizePaths(rec.paths),
      x,
      y,
    };
  }

  // Wrapped Tauri event shape `{ event?, payload? }`
  const hasPayloadKey = "payload" in rec;
  const payloadObj =
    hasPayloadKey && rec.payload && typeof rec.payload === "object"
      ? (rec.payload as Record<string, unknown>)
      : rec;

  const kind =
    kindFromEventName(payloadObj.type) ||
    kindFromEventName(payloadObj.kind) ||
    kindFromEventName(rec.event) ||
    kindFromEventName(rec.type);

  if (!kind) return null;

  const { x, y } = readCoordPair(payloadObj);
  return {
    kind,
    paths: normalizePaths(payloadObj.paths),
    x,
    y,
  };
}

export function physicalToCssCoords(
  physX: number,
  physY: number,
  dpr: number,
  cssZoom = 1
): { x: number; y: number } {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const safeZoom = Number.isFinite(cssZoom) && cssZoom > 0 ? cssZoom : 1;
  const scale = safeDpr * safeZoom;
  return {
    x: physX / scale,
    y: physY / scale,
  };
}

export function createDropDeduper(
  windowMs = 250
): (paths: string[], now?: number) => boolean {
  let lastKey = "";
  let lastAt = -Infinity;
  return (paths: string[], now?: number): boolean => {
    const normalized = normalizePaths(paths);
    if (normalized.length === 0) return false;
    const key = [...normalized].sort().join("\n");
    const ts = typeof now === "number" ? now : Date.now();
    if (key === lastKey && ts - lastAt < windowMs) {
      return false;
    }
    lastKey = key;
    lastAt = ts;
    return true;
  };
}
