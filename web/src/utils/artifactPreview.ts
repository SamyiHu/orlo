import { appendAuthToken } from "../api/client";
import type { ArtifactPayload } from "../components/ArtifactPreviewPane";
import { detectArtifactKind } from "../components/ArtifactPreviewPane";
import { useWindowStore, type FloatingWindowKind } from "../stores/windowStore";
import type { ArtifactRecord, GraphIR, RunRecord, StepRecord } from "../types";

const IGNORED_SUMMARY_KEYS = new Set([
  "effective_tools",
  "outputs",
  "artifacts",
  "sub_sessions",
  "heal_history",
  "tool_calls",
  "session_id",
  "instance_id",
  "group_id",
]);

export function formatSummaryValue(v: unknown): string {
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return String(v);
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export function extractGateSummaryEntries(
  graph: GraphIR | null | undefined,
  run: RunRecord | null | undefined,
  step: StepRecord | null | undefined
): Array<[string, string]> {
  const payloadPreview = step?.suspend_payload?.preview || run?.suspend_info?.preview;
  if (payloadPreview && typeof payloadPreview === "object" && !Array.isArray(payloadPreview)) {
    const entries = Object.entries(payloadPreview).filter(([, v]) => v !== undefined && v !== null && v !== "");
    if (entries.length > 0) {
      return entries.map(([k, v]) => [k, formatSummaryValue(v)]);
    }
  }
  if (!run || !step) return [];
  const effectiveGraph = run.graph_snapshot || graph;
  const incomingIds = (effectiveGraph?.edges || [])
    .filter((e) => e.target === step.step_id)
    .map((e) => e.source);
  const candidateSteps = incomingIds.length
    ? incomingIds
        .map((id) => run.steps.find((s) => s.step_id === id))
        .filter((s): s is StepRecord => Boolean(s))
    : run.steps.filter((s) => s.step_id !== step.step_id && s.status === "SUCCEEDED").slice(-1);

  const out: Array<[string, string]> = [];
  const seen = new Set<string>();
  const pushScalarObj = (obj: Record<string, any> | undefined) => {
    if (!obj || typeof obj !== "object") return;
    for (const [k, v] of Object.entries(obj)) {
      if (out.length >= 10) return;
      if (IGNORED_SUMMARY_KEYS.has(k) || seen.has(k)) continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        const s = formatSummaryValue(v).trim();
        if (!s) continue;
        seen.add(k);
        out.push([k, s]);
      }
    }
  };
  for (const prev of candidateSteps.slice().reverse()) {
    pushScalarObj(prev.output?.outputs);
    pushScalarObj(prev.output);
  }
  return out;
}

export function getArtifactDownloadUrl(runId: string, artifactId: string): string {
  return appendAuthToken(
    `/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}`
  );
}

function artifactRank(art: ArtifactRecord): number {
  const low = (art.name || "").toLowerCase();
  if ((low.endsWith(".html") || low.endsWith(".htm")) && (low.includes("preview") || low.includes("handoff"))) return 0;
  if (/\.(mp4|webm|mov)$/i.test(low) || (art.kind || "").toLowerCase() === "video") return 1;
  if (low.endsWith(".html") || low.endsWith(".htm")) return 2;
  if (low.endsWith(".md") || low.endsWith(".markdown")) return 3;
  if (/\.(png|jpe?g|webp|gif)$/i.test(low)) return 4;
  if (low.endsWith(".svg")) return 5;
  if (low.endsWith(".csv") || low.endsWith(".tsv")) return 6;
  if (low.endsWith(".json")) return 7;
  return 8;
}

export function sortDeliverableArtifacts(artifacts: ArtifactRecord[]): ArtifactRecord[] {
  return artifacts
    .map((art, idx) => ({ art, idx, rank: artifactRank(art) }))
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : b.idx - a.idx))
    .map((entry) => entry.art);
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("读取图片失败"));
    reader.readAsDataURL(blob);
  });
}

function isBinaryImage(name: string, contentType: string): boolean {
  if (/\.(png|jpe?g|webp|gif)$/i.test(name || "")) return true;
  const ct = (contentType || "").toLowerCase();
  return ct.startsWith("image/") && !ct.includes("svg");
}

function isBinaryVideo(name: string, contentType: string): boolean {
  if (/\.(mp4|webm|mov)$/i.test(name || "")) return true;
  const ct = (contentType || "").toLowerCase();
  return ct === "video" || ct.startsWith("video/");
}

async function inlineRelativeArtifactMedia(
  html: string,
  runId: string,
  allArtifacts: ArtifactRecord[]
): Promise<string> {
  if (!allArtifacts.length) return html;
  let out = html;
  if (out.includes("<img")) {
    const imgSrcRe = /(<img\b[^>]*\bsrc\s*=\s*["'])([^"']+)(["'])/gi;
    const matches = [...out.matchAll(imgSrcRe)];
    const cache = new Map<string, string>();
    for (const m of matches) {
      const rawSrc = (m[2] || "").trim();
      if (!rawSrc || /^(https?:|data:|blob:|\/|#)/i.test(rawSrc)) continue;
      if (cache.has(rawSrc)) continue;
      const baseName = rawSrc.split(/[\\/]/).pop()?.split("?")[0]?.toLowerCase() || "";
      if (!baseName) continue;
      const matched = allArtifacts.find((a) => (a.name || "").toLowerCase() === baseName);
      if (!matched) continue;
      try {
        const imgUrl = getArtifactDownloadUrl(runId, matched.artifact_id);
        const r = await fetch(imgUrl);
        if (!r.ok) continue;
        const b = await r.blob();
        const dataUrl = await blobToDataUrl(b);
        if (dataUrl.startsWith("data:")) {
          cache.set(rawSrc, dataUrl);
        }
      } catch {
        // Keep original src if sibling fetch fails
      }
    }
    if (cache.size > 0) {
      out = out.replace(imgSrcRe, (full, prefix, rawSrc, suffix) => {
        const replacement = cache.get((rawSrc || "").trim());
        return replacement ? `${prefix}${replacement}${suffix}` : full;
      });
    }
  }
  if (out.includes("<video") || out.includes("<source")) {
    const mediaSrcRe = /(<(?:video|source)\b[^>]*\bsrc\s*=\s*["'])([^"']+)(["'])/gi;
    out = out.replace(mediaSrcRe, (full, prefix, rawSrc, suffix) => {
      const trimmed = (rawSrc || "").trim();
      if (!trimmed || /^(https?:|data:|blob:|\/|#)/i.test(trimmed)) return full;
      const baseName = trimmed.split(/[\\/]/).pop()?.split("?")[0]?.toLowerCase() || "";
      if (!baseName) return full;
      const matched = allArtifacts.find((a) => (a.name || "").toLowerCase() === baseName);
      if (!matched) return full;
      return `${prefix}${getArtifactDownloadUrl(runId, matched.artifact_id)}${suffix}`;
    });
  }
  return out;
}

export async function fetchArtifactPayload(
  runId: string,
  art: ArtifactRecord,
  allArtifacts: ArtifactRecord[] = []
): Promise<ArtifactPayload> {
  const externalUrl = getArtifactDownloadUrl(runId, art.artifact_id);
  if (isBinaryVideo(art.name, art.kind)) {
    const ext = (art.name || "").toLowerCase().split(".").pop() || "mp4";
    const mimeType = ext === "webm" ? "video/webm" : ext === "mov" ? "video/quicktime" : "video/mp4";
    return {
      id: art.artifact_id,
      title: art.name,
      kind: "video",
      content: externalUrl,
      filePath: art.path,
      mimeType,
      externalUrl,
    };
  }
  const res = await fetch(externalUrl);
  if (!res.ok) {
    throw new Error(`加载产物失败 (HTTP ${res.status})`);
  }
  const contentType = res.headers.get("content-type") || "";
  if (isBinaryImage(art.name, contentType)) {
    const blob = await res.blob();
    const dataUrl = await blobToDataUrl(blob);
    return {
      id: art.artifact_id,
      title: art.name,
      kind: "image",
      content: dataUrl,
      filePath: art.path,
      mimeType: blob.type || contentType || undefined,
      externalUrl,
    };
  }
  let text = await res.text();
  const kind = detectArtifactKind(art.name, text, art.kind);
  if (kind === "html" && allArtifacts.length > 0) {
    text = await inlineRelativeArtifactMedia(text, runId, allArtifacts);
  }
  return {
    id: art.artifact_id,
    title: art.name,
    kind,
    content: text,
    language: art.kind || undefined,
    filePath: art.path,
    mimeType: contentType || undefined,
    externalUrl,
  };
}

export async function openRunArtifactWindow(
  openWindow: (spec: {
    id: string;
    kind: FloatingWindowKind;
    title: string;
    runId: string;
    stepId?: string;
    artifact?: ArtifactPayload;
    w?: number;
    h?: number;
  }) => void,
  runId: string,
  art: ArtifactRecord,
  allArtifacts: ArtifactRecord[],
  showToast?: (msg: string, tone?: "ok" | "error" | "info") => void
): Promise<void> {
  try {
    const payload = await fetchArtifactPayload(runId, art, allArtifacts);
    if (payload.kind === "image") {
      const siblingImages = allArtifacts.filter((a) => isBinaryImage(a.name, a.kind));
      const gallery =
        siblingImages.length > 1
          ? siblingImages.map((a) => {
              const url = getArtifactDownloadUrl(runId, a.artifact_id);
              return {
                id: a.artifact_id,
                src: a.artifact_id === art.artifact_id ? payload.content : url,
                title: a.name,
                filePath: a.path,
                externalUrl: url,
              };
            })
          : [
              {
                id: payload.id || art.artifact_id,
                src: payload.content,
                title: payload.title,
                filePath: payload.filePath || art.path,
                mimeType: payload.mimeType,
                externalUrl: payload.externalUrl,
              },
            ];
      const idx = Math.max(0, gallery.findIndex((g) => g.id === art.artifact_id));
      useWindowStore.getState().openImageLightbox(gallery, idx);
      return;
    }
    openWindow({
      id: `artifact:${runId}:${art.artifact_id}`,
      kind: "artifact_preview",
      title: `产物预览 · ${art.name}`,
      runId,
      stepId: art.step_id,
      artifact: payload,
      w: 880,
      h: 640,
    });
  } catch (err: any) {
    showToast?.(err?.message || `无法预览产物 ${art.name}`, "error");
  }
}
