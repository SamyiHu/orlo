import { useMemo } from "react";
import { useI18n } from "../i18n";
import { useRunStore } from "../stores/runStore";
import type { AcpProviderInfo } from "../types";

export interface ProviderIconPresetMeta {
  id: string;
  value: string;
  label: string;
  labelEn: string;
}

export const PROVIDER_ICON_PRESETS: readonly ProviderIconPresetMeta[] = [
  { id: "agy", value: "preset:agy", label: "Antigravity 星轨", labelEn: "Antigravity Star" },
  { id: "dsh", value: "preset:dsh", label: "DeepSeek 蓝鲸", labelEn: "DeepSeek Whale" },
  { id: "claude", value: "preset:claude", label: "Claude 暖星", labelEn: "Claude Sunburst" },
  { id: "codex", value: "preset:codex", label: "OpenAI 六边形", labelEn: "OpenAI Hex" },
  { id: "opencode", value: "preset:opencode", label: "OpenCode 终端", labelEn: "OpenCode Frame" },
  { id: "codebuddy", value: "preset:codebuddy", label: "CodeBuddy 双括号", labelEn: "CodeBuddy Brackets" },
  { id: "trae", value: "preset:trae", label: "Trae 方印", labelEn: "Trae Emblem" },
  { id: "sparkles", value: "preset:sparkles", label: "星芒", labelEn: "Sparkles" },
  { id: "bot", value: "preset:bot", label: "智能体", labelEn: "Agent Bot" },
  { id: "cpu", value: "preset:cpu", label: "芯片核心", labelEn: "CPU Core" },
  { id: "terminal", value: "preset:terminal", label: "命令行", labelEn: "Terminal" },
  { id: "zap", value: "preset:zap", label: "闪电加速", labelEn: "Lightning" },
  { id: "rocket", value: "preset:rocket", label: "火箭推进", labelEn: "Rocket" },
  { id: "shield", value: "preset:shield", label: "安全沙箱", labelEn: "Shield" },
  { id: "code", value: "preset:code", label: "代码引擎", labelEn: "Code Engine" },
  { id: "mock", value: "preset:mock", label: "实验烧瓶", labelEn: "Mock Flask" },
] as const;

const BUILTIN_CLEAN_NAMES_ZH: Record<string, string> = {
  "agy-acp": "Antigravity",
  "dsh-acp": "DeepSeek",
  "opencode-acp": "OpenCode",
  "codebuddy-acp": "CodeBuddy",
  "codebuddy-cli": "CodeBuddy",
  "trae-acp": "Trae",
  "claude-acp": "Claude Code",
  "claude-cli": "Claude Code",
  "codex-acp": "Codex",
  "codex-cli": "Codex",
  "gemini-cli": "Gemini",
  "mock-acp": "内置模拟",
};

const BUILTIN_CLEAN_NAMES_EN: Record<string, string> = {
  ...BUILTIN_CLEAN_NAMES_ZH,
  "mock-acp": "Mock",
};

/**
 * Legacy verbose default labels seeded in `registry/harnesses.json`.
 * When a provider still carries one of these untouched stock strings, we display the
 * concise product name (`Antigravity`, `DeepSeek`, `OpenCode`, etc.); if the user
 * edits `label` to anything custom in `配置引擎`, their custom label wins immediately.
 */
const STOCK_VERBOSE_LABELS = new Set([
  "antigravity (agy acp)",
  "deepseek harness (dsh acp)",
  "trae cli (traecli acp serve)",
  "codebuddy / workbuddy (codebuddy --acp)",
  "opencode (opencode acp)",
  "claude code (claude-agent-acp)",
  "codex cli (codex-acp)",
  "本地模拟引擎 (mock-acp)",
  "本地模拟监督桩 (mock-acp)",
]);

function humanizeSlug(rawId: string): string {
  const stripped = rawId
    .trim()
    .replace(/[-_](acp|cli)$/i, "")
    .trim();
  if (!stripped) return rawId;
  return stripped
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .map((part) => {
      const low = part.toLowerCase();
      if (low === "agy") return "Antigravity";
      if (low === "dsh") return "DeepSeek";
      if (low === "ai" || low === "cli" || low === "mcp") return low.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

export function resolveProviderDisplayName(
  providerId?: string | null,
  providers?: ReadonlyArray<{ provider_id?: string; id?: string; label?: string; name?: string }> | null,
  isEn = false
): string {
  const pid = String(providerId || "").trim();
  if (!pid) return isEn ? "Engine" : "未指定引擎";

  const hit = providers?.find((p) => (p.provider_id || p.id) === pid);
  const rawLabel = String(hit?.label || hit?.name || "").trim();
  if (
    rawLabel &&
    rawLabel.toLowerCase() !== pid.toLowerCase() &&
    !STOCK_VERBOSE_LABELS.has(rawLabel.toLowerCase())
  ) {
    return rawLabel;
  }

  const dict = isEn ? BUILTIN_CLEAN_NAMES_EN : BUILTIN_CLEAN_NAMES_ZH;
  const key = pid.toLowerCase();
  if (dict[key]) return dict[key];

  return humanizeSlug(pid);
}

export function useProviderDisplayName(providerId?: string | null): string {
  const { isEn } = useI18n();
  const providers = useRunStore((s) => s.overview?.acp_providers);
  return useMemo(
    () => resolveProviderDisplayName(providerId, providers as AcpProviderInfo[] | undefined, isEn),
    [providerId, providers, isEn]
  );
}

/**
 * Downscales a user-picked local raster image (PNG / WebP / JPEG / GIF / ICO) into a crisp
 * 64x64 base64 Data URL suitable for `registry/custom_providers.json` or orchestrator profiles.
 */
export async function fileToProviderIconDataUrl(file: File): Promise<string> {
  const mime = (file.type || "").toLowerCase();
  const nameLow = (file.name || "").toLowerCase();
  if (mime.includes("svg") || nameLow.endsWith(".svg")) {
    throw new Error("出于安全规范，不支持 SVG 图标，请选择 PNG / WebP / JPG / ICO 图片");
  }
  if (file.size > 5 * 1024 * 1024) {
    throw new Error("图片大小不能超过 5 MB");
  }

  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("读取本地图标文件失败"));
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("解析图片格式失败，请确认是有效的光栅图片"));
    el.src = rawDataUrl;
  });

  const target = 64;
  const canvas = document.createElement("canvas");
  canvas.width = target;
  canvas.height = target;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("当前浏览器环境不支持 Canvas 图标缩放");
  }
  ctx.clearRect(0, 0, target, target);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  // Center-crop square (object-fit: cover)
  const sw = img.naturalWidth || img.width || target;
  const sh = img.naturalHeight || img.height || target;
  const side = Math.min(sw, sh);
  const sx = Math.max(0, (sw - side) / 2);
  const sy = Math.max(0, (sh - side) / 2);
  ctx.drawImage(img, sx, sy, side, side, 0, 0, target, target);

  const webp = canvas.toDataURL("image/webp", 0.9);
  if (webp.startsWith("data:image/webp;base64,") && webp.length <= 24_000) {
    return webp;
  }
  const png = canvas.toDataURL("image/png");
  if (png.length <= 24_000) {
    return png;
  }
  // Fallback 48x48 if high-entropy PNG exceeded 24KB
  const small = document.createElement("canvas");
  small.width = 48;
  small.height = 48;
  const sctx = small.getContext("2d");
  if (!sctx) return webp.slice(0, 24_000);
  sctx.imageSmoothingEnabled = true;
  sctx.imageSmoothingQuality = "high";
  sctx.drawImage(canvas, 0, 0, 48, 48);
  return small.toDataURL("image/webp", 0.86);
}
