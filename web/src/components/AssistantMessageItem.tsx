import React, { useEffect, useMemo } from "react";
import { Copy, PanelRightOpen } from "lucide-react";
import { useSmoothStreamText } from "../utils/useSmoothStreamText";
import { AgentMarkdown } from "./AgentMarkdown";
import {
  ArtifactPreviewPane,
  extractInlineArtifacts,
  type ArtifactPayload,
} from "./ArtifactPreviewPane";
import { HarnessAvatar } from "./HarnessAvatar";
import { LiveElapsedBadge } from "./LiveElapsedBadge";

export interface AssistantMessageItemProps {
  msgKey: string;
  providerId: string;
  content: string;
  relTime?: string;
  /** True while this message is the active live streaming buffer. */
  isLive?: boolean;
  /** True when newly arrived live/post-live content should smoothly reveal character-by-character. */
  smoothReveal?: boolean;
  /** Character offset already visible on screen from live streaming handoff. */
  initialRevealLen?: number;
  /** Suppresses entrance fade-in animation when seamlessly replacing the live stream node. */
  skipEnterAnim?: boolean;
  onRevealProgress?: (text: string, revealedLen: number) => void;
  onRevealTick?: () => void;
  onCopy?: (content: string) => void;
  onOpenSplit?: (msgKey: string, content: string, providerId: string) => void;
  onExpandArtifact?: (artifact: ArtifactPayload) => void;
}

/**
 * Unified Assistant Message renderer for BOTH live streaming and finalized replies.
 * Guarantees pixel-identical geometry (avatar, header, 27px body indent, reserved 24px footer)
 * and smooth character-by-character catch-up with zero flicker or layout jump on completion.
 */
export const AssistantMessageItem: React.FC<AssistantMessageItemProps> = React.memo(
  ({
    msgKey,
    providerId,
    content,
    relTime,
    isLive = false,
    smoothReveal = false,
    initialRevealLen = 0,
    skipEnterAnim = false,
    onRevealProgress,
    onRevealTick,
    onCopy,
    onOpenSplit,
    onExpandArtifact,
  }) => {
    const { displayText, revealedLen, isCatchingUp } = useSmoothStreamText(
      content,
      isLive || smoothReveal,
      initialRevealLen
    );
    const isActivelyStreaming = isLive || isCatchingUp;

    useEffect(() => {
      if (isLive && onRevealProgress) {
        onRevealProgress(content, revealedLen);
      }
    }, [isLive, content, revealedLen, onRevealProgress]);

    useEffect(() => {
      if (isActivelyStreaming && onRevealTick) {
        onRevealTick();
      }
    }, [displayText.length, isActivelyStreaming, onRevealTick]);

    const inlineArtifacts = useMemo(
      () => (isActivelyStreaming ? [] : extractInlineArtifacts(content)),
      [isActivelyStreaming, content]
    );

    const rootClass = [
      "ade-msg-ai",
      isActivelyStreaming ? "is-streaming" : "",
      skipEnterAnim ? "is-settled-live" : "",
    ]
      .filter(Boolean)
      .join(" ");

    return (
      <div className={rootClass} data-testid={isLive ? "live-assistant-msg" : undefined}>
        <div className="ade-msg-ai-head">
          <span className="ade-ai-avatar">
            <HarnessAvatar providerId={providerId} size={14} />
          </span>
          <span className="mono">{providerId}</span>
        </div>

        <div className="ade-msg-ai-body">
          <AgentMarkdown content={displayText} />
        </div>

        {inlineArtifacts.length > 0 && (
          <div className="ade-inline-artifacts">
            {inlineArtifacts.map((art) => (
              <ArtifactPreviewPane
                key={`${msgKey}-${art.id}`}
                artifact={art}
                compact
                onExpandWindow={() => onExpandArtifact?.(art)}
              />
            ))}
          </div>
        )}

        {/* Fixed-height footer slot reserved identically during streaming & after completion (zero vertical jump) */}
        <div className={`ade-msg-ai-foot ${isActivelyStreaming ? "is-streaming-foot" : ""}`}>
          {isActivelyStreaming ? (
            <LiveElapsedBadge
              active={isLive}
              className="ade-msg-ai-live-elapsed mono"
            />
          ) : (
            <div className="ade-msg-ai-foot-actions">
              <button
                type="button"
                className="ade-msg-action-btn"
                title="复制回复内容"
                aria-label="复制回复内容"
                onClick={() => onCopy?.(content)}
              >
                <Copy size={13} />
              </button>
              <button
                type="button"
                className="ade-msg-action-btn"
                title="在右侧分屏常驻阅读"
                aria-label="在右侧分屏常驻阅读"
                onClick={() => onOpenSplit?.(msgKey, content, providerId)}
              >
                <PanelRightOpen size={13} />
              </button>
              {relTime && <span className="ade-msg-ai-time">{relTime}</span>}
            </div>
          )}
        </div>
      </div>
    );
  }
);
