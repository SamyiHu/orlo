import React, { useId } from "react";
import {
  Bot,
  Code2,
  Cpu,
  Rocket,
  ShieldCheck,
  Sparkles,
  Terminal,
  Zap,
} from "lucide-react";
import { useRunStore } from "../stores/runStore";

interface HarnessAvatarProps {
  providerId?: string | null;
  icon?: string | null;
  size?: number;
  className?: string;
}

type HarnessKind =
  | "agy"
  | "dsh"
  | "trae"
  | "codebuddy"
  | "opencode"
  | "claude"
  | "codex"
  | "mock"
  | "sparkles"
  | "bot"
  | "cpu"
  | "terminal"
  | "zap"
  | "rocket"
  | "shield"
  | "code"
  | "generic";

function detectHarnessKind(providerId?: string | null): HarnessKind {
  const s = (providerId || "").toLowerCase();
  if (s.includes("agy") || s.includes("antigravity") || s.includes("gemini")) return "agy";
  if (s.includes("dsh") || s.includes("deepseek")) return "dsh";
  if (s.includes("trae")) return "trae";
  if (s.includes("codebuddy") || s.includes("workbuddy")) return "codebuddy";
  if (s.includes("opencode")) return "opencode";
  if (s.includes("claude") || s.includes("anthropic")) return "claude";
  if (s.includes("codex") || s.includes("openai") || s.includes("gpt")) return "codex";
  if (s.includes("mock") || s.includes("stub") || s.includes("test")) return "mock";
  return "generic";
}

export const HarnessAvatar: React.FC<HarnessAvatarProps> = ({
  providerId,
  icon,
  size = 18,
  className = "",
}) => {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const configuredIcon = useRunStore((s) => {
    if (icon !== undefined) return icon;
    if (!providerId) return null;
    const hit = s.overview?.acp_providers?.find(
      (p) => (p.provider_id || p.id) === providerId
    );
    return hit?.icon ?? null;
  });

  const rawIcon = String((icon !== undefined ? icon : configuredIcon) || "").trim();

  // 1. Custom uploaded raster Data URL
  if (rawIcon.startsWith("data:image/")) {
    return (
      <img
        src={rawIcon}
        alt=""
        width={size}
        height={size}
        className={className}
        aria-hidden="true"
        style={{
          width: size,
          height: size,
          borderRadius: Math.max(3, Math.round(size * 0.24)),
          objectFit: "cover",
          display: "block",
          flexShrink: 0,
        }}
      />
    );
  }

  // 2. Custom short monogram / emoji badge ("text:DS" or direct 1-2 char emoji/monogram)
  if (rawIcon.startsWith("text:") || (rawIcon && !rawIcon.startsWith("preset:") && Array.from(rawIcon).length <= 2)) {
    const badgeText = (rawIcon.startsWith("text:") ? rawIcon.slice(5) : rawIcon).trim().slice(0, 2);
    if (badgeText) {
      return (
        <span
          className={className}
          aria-hidden="true"
          style={{
            width: size,
            height: size,
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: Math.max(9, Math.round(size * 0.68)),
            fontWeight: 700,
            lineHeight: 1,
            color: "var(--accent)",
            flexShrink: 0,
            userSelect: "none",
          }}
        >
          {badgeText}
        </span>
      );
    }
  }

  const presetKey = rawIcon.startsWith("preset:") ? rawIcon.slice(7).trim().toLowerCase() : "";
  const kind: HarnessKind = (presetKey as HarnessKind) || detectHarnessKind(providerId);

  if (kind === "sparkles") return <Sparkles size={size} className={className} style={{ color: "var(--accent)", flexShrink: 0 }} aria-hidden="true" />;
  if (kind === "bot") return <Bot size={size} className={className} style={{ color: "var(--accent)", flexShrink: 0 }} aria-hidden="true" />;
  if (kind === "cpu") return <Cpu size={size} className={className} style={{ color: "var(--accent)", flexShrink: 0 }} aria-hidden="true" />;
  if (kind === "terminal") return <Terminal size={size} className={className} style={{ color: "currentColor", flexShrink: 0 }} aria-hidden="true" />;
  if (kind === "zap") return <Zap size={size} className={className} style={{ color: "var(--amber)", flexShrink: 0 }} aria-hidden="true" />;
  if (kind === "rocket") return <Rocket size={size} className={className} style={{ color: "var(--accent)", flexShrink: 0 }} aria-hidden="true" />;
  if (kind === "shield") return <ShieldCheck size={size} className={className} style={{ color: "var(--emerald)", flexShrink: 0 }} aria-hidden="true" />;
  if (kind === "code") return <Code2 size={size} className={className} style={{ color: "var(--accent)", flexShrink: 0 }} aria-hidden="true" />;

  const agyGradId = `agy-star-grad-${uid}`;
  const dshGradId = `dsh-whale-grad-${uid}`;

  if (kind === "agy") {
    // Crisp high-contrast Antigravity / Gemini 4-point star + accent spark (sharp at 13px–24px)
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        style={{ display: "block", flexShrink: 0 }}
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={agyGradId} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#2563EB" />
            <stop offset="55%" stopColor="#4F46E5" />
            <stop offset="100%" stopColor="#0891B2" />
          </linearGradient>
        </defs>
        <path
          d="M11.5 2.5C12.35 7.9 15.6 11.15 21 12C15.6 12.85 12.35 16.1 11.5 21.5C10.65 16.1 7.4 12.85 2 12C7.4 11.15 10.65 7.9 11.5 2.5Z"
          fill={`url(#${agyGradId})`}
        />
        <path
          d="M18.5 3C18.82 4.8 19.7 5.68 21.5 6C19.7 6.32 18.82 7.2 18.5 9C18.18 7.2 17.3 6.32 15.5 6C17.3 5.68 18.18 4.8 18.5 3Z"
          fill="#06B6D4"
        />
      </svg>
    );
  }

  if (kind === "dsh") {
    // DeepSeek: crisp cobalt whale silhouette
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        style={{ display: "block", flexShrink: 0 }}
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={dshGradId} x1="2" y1="5" x2="22" y2="20" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#3B5BDB" />
            <stop offset="100%" stopColor="#2B44B8" />
          </linearGradient>
        </defs>
        <path
          d="M20.8 9.2c-.6-.3-1.4.1-2 .8-.7.8-1.5 1.3-2.4 1.3-.3 0-.6-.1-.8-.2-.7-2.6-2.9-4.5-5.8-4.7-2.8-.2-5.2 1.1-6.3 3.4-.9 1.9-.6 4.4.8 6.2 1.5 1.9 4 2.9 6.8 2.8 3.3-.1 6.1-1.9 7.6-4.7.8-1.5 1.6-2.9 2.3-3.7.4-.5.3-1-.2-1.2Z"
          fill={`url(#${dshGradId})`}
        />
        <circle cx="8.8" cy="11.8" r="1.25" fill="#FFFFFF" />
        <path
          d="M11.6 14.5c1.2.6 2.8.4 3.9-.5"
          stroke="#FFFFFF"
          strokeWidth="1.45"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (kind === "trae") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        style={{ display: "block", flexShrink: 0 }}
        aria-hidden="true"
      >
        <rect x="3" y="3" width="18" height="18" rx="5" stroke="#059669" strokeWidth="2" />
        <path d="M7.5 8.5H16.5M12 8.5V16.5" stroke="#059669" strokeWidth="2.2" strokeLinecap="round" />
      </svg>
    );
  }

  if (kind === "codebuddy") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        style={{ display: "block", flexShrink: 0 }}
        aria-hidden="true"
      >
        <path
          d="M8.8 6.2L4.2 12L8.8 17.8M15.2 6.2L19.8 12L15.2 17.8"
          stroke="#0891B2"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="12" cy="12" r="2.2" fill="#0891B2" />
      </svg>
    );
  }

  if (kind === "opencode") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        style={{ display: "block", flexShrink: 0 }}
        aria-hidden="true"
      >
        <rect x="3" y="4" width="18" height="16" rx="4" stroke="currentColor" strokeWidth="1.9" />
        <path
          d="M8 9.5L11 12L8 14.5"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path d="M13 14.5H16.5" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
      </svg>
    );
  }

  if (kind === "claude") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        style={{ display: "block", flexShrink: 0 }}
        aria-hidden="true"
      >
        <g stroke="#D97757" strokeWidth="2" strokeLinecap="round">
          <line x1="12" y1="3.5" x2="12" y2="20.5" />
          <line x1="3.5" y1="12" x2="20.5" y2="12" />
          <line x1="6" y1="6" x2="18" y2="18" />
          <line x1="18" y1="6" x2="6" y2="18" />
        </g>
        <circle cx="12" cy="12" r="2.6" fill="#D97757" />
      </svg>
    );
  }

  if (kind === "codex") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        style={{ display: "block", flexShrink: 0 }}
        aria-hidden="true"
      >
        <polygon
          points="12,3 19.8,7.5 19.8,16.5 12,21 4.2,16.5 4.2,7.5"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinejoin="round"
        />
        <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.9" />
      </svg>
    );
  }

  if (kind === "mock") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        style={{ display: "block", flexShrink: 0 }}
        aria-hidden="true"
      >
        <path
          d="M9.5 4.5H14.5M10.5 4.5V9.2L6.2 16.6C5.6 17.6 6.3 19 7.5 19H16.5C17.7 19 18.4 17.6 17.8 16.6L13.5 9.2V4.5"
          stroke="currentColor"
          strokeWidth="1.85"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path d="M8.4 14.5H15.6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      style={{ display: "block", flexShrink: 0 }}
      aria-hidden="true"
    >
      <rect x="4" y="4" width="16" height="16" rx="4.5" stroke="currentColor" strokeWidth="1.85" />
      <circle cx="12" cy="12" r="3" fill="currentColor" />
    </svg>
  );
};
