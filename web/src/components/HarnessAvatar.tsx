import React, { useId } from "react";

interface HarnessAvatarProps {
  providerId?: string | null;
  size?: number;
  className?: string;
}

type HarnessKind = "agy" | "dsh" | "trae" | "codebuddy" | "opencode" | "claude" | "codex" | "mock" | "generic";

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
  size = 18,
  className = "",
}) => {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const agyGradId = `agy-star-grad-${uid}`;
  const dshGradId = `dsh-whale-grad-${uid}`;
  const kind = detectHarnessKind(providerId);

  if (kind === "agy") {
    // Antigravity / Gemini: signature 4-point star + orbital arc
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={agyGradId} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#4285F4" />
            <stop offset="52%" stopColor="#5B7CFA" />
            <stop offset="100%" stopColor="#22B8CF" />
          </linearGradient>
        </defs>
        <ellipse
          cx="12"
          cy="12"
          rx="9.5"
          ry="4.2"
          transform="rotate(-28 12 12)"
          stroke={`url(#${agyGradId})`}
          strokeWidth="1.5"
          strokeOpacity="0.65"
        />
        <path
          d="M12 3.2C12.7 8.1 15.9 11.3 20.8 12C15.9 12.7 12.7 15.9 12 20.8C11.3 15.9 8.1 12.7 3.2 12C8.1 11.3 11.3 8.1 12 3.2Z"
          fill={`url(#${agyGradId})`}
        />
      </svg>
    );
  }

  if (kind === "dsh") {
    // DeepSeek Harness: cobalt whale / sleek hydrodynamic fin emblem
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={dshGradId} x1="2" y1="5" x2="22" y2="20" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#4D6BFE" />
            <stop offset="100%" stopColor="#3B54D9" />
          </linearGradient>
        </defs>
        <path
          d="M20.6 9.3c-.6-.3-1.4.1-2 .8-.7.8-1.5 1.3-2.4 1.3-.3 0-.6-.1-.8-.2-.7-2.6-2.9-4.5-5.8-4.7-2.7-.2-5.1 1.1-6.2 3.4-.9 1.9-.6 4.4.8 6.2 1.5 1.9 4 2.9 6.8 2.8 3.3-.1 6.1-1.9 7.6-4.7.8-1.5 1.6-2.9 2.3-3.7.4-.5.3-1-.3-1.2Z"
          fill={`url(#${dshGradId})`}
        />
        <circle cx="8.8" cy="11.8" r="1.15" fill="#FFFFFF" />
        <path
          d="M11.6 14.4c1.2.6 2.8.4 3.9-.5"
          stroke="#FFFFFF"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeOpacity="0.88"
        />
      </svg>
    );
  }

  if (kind === "trae") {
    // Trae: crisp emerald/teal diamond-T emblem
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        aria-hidden="true"
      >
        <rect x="3.5" y="3.5" width="17" height="17" rx="4.5" stroke="#10B981" strokeWidth="1.7" />
        <path
          d="M7.5 8.5H16.5M12 8.5V16.5"
          stroke="#10B981"
          strokeWidth="2.1"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (kind === "codebuddy") {
    // CodeBuddy / WorkBuddy: crisp cyan twin-brackets + spark dot
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        aria-hidden="true"
      >
        <path
          d="M9 6.5L4.5 12L9 17.5M15 6.5L19.5 12L15 17.5"
          stroke="#06B6D4"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="12" cy="12" r="2.1" fill="#06B6D4" />
      </svg>
    );
  }

  if (kind === "opencode") {
    // OpenCode: precision geometric terminal frame
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        aria-hidden="true"
      >
        <rect x="3" y="4" width="18" height="16" rx="4" stroke="currentColor" strokeWidth="1.8" />
        <path
          d="M8 9.5L11 12L8 14.5"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path d="M13 14.5H16.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    );
  }

  if (kind === "claude") {
    // Claude: warm terracotta sunburst
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        aria-hidden="true"
      >
        <g stroke="#D97757" strokeWidth="1.9" strokeLinecap="round">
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
    // Codex / OpenAI: clean hexagonal ring
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        aria-hidden="true"
      >
        <polygon
          points="12,3 19.8,7.5 19.8,16.5 12,21 4.2,16.5 4.2,7.5"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinejoin="round"
        />
        <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.7" />
      </svg>
    );
  }

  if (kind === "mock") {
    // Local Mock Stub: crisp test flask
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        aria-hidden="true"
      >
        <path
          d="M9.5 4.5H14.5M10.5 4.5V9.2L6.2 16.6C5.6 17.6 6.3 19 7.5 19H16.5C17.7 19 18.4 17.6 17.8 16.6L13.5 9.2V4.5"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path d="M8.4 14.5H15.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeOpacity="0.65" />
      </svg>
    );
  }

  // Generic ACP fallback
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <rect x="4" y="4" width="16" height="16" rx="4.5" stroke="currentColor" strokeWidth="1.7" />
      <circle cx="12" cy="12" r="3" fill="currentColor" />
    </svg>
  );
};
