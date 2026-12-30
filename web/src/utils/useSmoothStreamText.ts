import { useEffect, useRef, useState } from "react";
import { loadUiPrefs, subscribeUiPrefs } from "./uiPrefs";

/** Minimum interval (ms) between React state commits while streaming (~28 FPS calm editorial cadence). */
const MIN_STREAM_COMMIT_MS = 36;

let cachedPrefsSkipMotion: boolean | null = null;
let subscribedPrefsOnce = false;

function getCachedPrefsSkipMotion(): boolean {
  if (typeof window === "undefined") return true;
  if (!subscribedPrefsOnce) {
    subscribedPrefsOnce = true;
    subscribeUiPrefs((next) => {
      cachedPrefsSkipMotion = Boolean(next.reduceMotion || !next.chatEffects);
    });
  }
  if (cachedPrefsSkipMotion === null) {
    const prefs = loadUiPrefs();
    cachedPrefsSkipMotion = Boolean(prefs.reduceMotion || !prefs.chatEffects);
  }
  return cachedPrefsSkipMotion;
}

/**
 * Compute how many UTF-16 code units to reveal on a single animation frame
 * based on remaining backlog and frame delta, producing natural character-by-character
 * flow on small bursts while smoothly catching up on large paragraph chunks.
 */
export function computeRevealStep(backlog: number, dtMs: number): number {
  if (backlog <= 0) return 0;
  const frameScale = Math.max(0.5, Math.min(3.5, dtMs / 16.67));
  let perFrame: number;
  if (backlog <= 20) {
    perFrame = 1.6;
  } else if (backlog <= 80) {
    perFrame = 2 + (backlog - 20) / 20;
  } else if (backlog <= 240) {
    perFrame = 5 + (backlog - 80) / 18;
  } else {
    perFrame = Math.ceil(backlog / 14);
  }
  return Math.max(1, Math.min(backlog, Math.round(perFrame * frameScale)));
}

/** Avoid splitting a UTF-16 surrogate pair (e.g., emoji) at the reveal slice boundary. */
export function clampToCodepointBoundary(text: string, targetIndex: number): number {
  if (targetIndex <= 0) return 0;
  if (targetIndex >= text.length) return text.length;
  const prevCode = text.charCodeAt(targetIndex - 1);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
    return Math.min(text.length, targetIndex + 1);
  }
  return targetIndex;
}

function shouldSkipStreamAnimation(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return true;
  const root = document.documentElement;
  if (
    root.getAttribute("data-perf-mode") === "lite" ||
    root.getAttribute("data-reduce-motion") === "1"
  ) {
    return true;
  }
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
    return true;
  }
  return getCachedPrefsSkipMotion();
}

export interface SmoothStreamResult {
  displayText: string;
  revealedLen: number;
  isCatchingUp: boolean;
}

/**
 * Smoothly reveals incoming text character-by-character via requestAnimationFrame.
 * When `enabled` is false (historical messages) or motion is disabled, returns full text instantly.
 */
export function useSmoothStreamText(
  targetText: string,
  enabled: boolean,
  initialRevealedLen = 0
): SmoothStreamResult {
  const skip = !enabled || shouldSkipStreamAnimation();
  const [revealedLen, setRevealedLen] = useState<number>(() => {
    if (skip) return targetText.length;
    return clampToCodepointBoundary(targetText, Math.min(initialRevealedLen, targetText.length));
  });

  const targetRef = useRef(targetText);
  const revealedRef = useRef(revealedLen);
  targetRef.current = targetText;
  revealedRef.current = revealedLen;

  // Reset if targetText shrank (e.g. new turn started) or instantly sync when disabled
  useEffect(() => {
    if (skip) {
      revealedRef.current = targetText.length;
      setRevealedLen(targetText.length);
      return;
    }
    if (targetText.length < revealedRef.current) {
      const resetTo = clampToCodepointBoundary(
        targetText,
        Math.min(initialRevealedLen, targetText.length)
      );
      revealedRef.current = resetTo;
      setRevealedLen(resetTo);
    }
  }, [targetText, skip, initialRevealedLen]);

  // Animate catch-up smoothly whenever targetText exceeds revealedLen
  useEffect(() => {
    if (skip) return;
    if (revealedRef.current >= targetText.length) return;

    let rafId = 0;
    let lastCommitTs = performance.now();

    const tick = (now: number) => {
      const target = targetRef.current;
      const cur = revealedRef.current;
      const backlog = target.length - cur;
      if (backlog <= 0) {
        return;
      }
      const elapsed = now - lastCommitTs;
      const stepIfNow = computeRevealStep(backlog, Math.max(16.67, elapsed));
      const finishesNow = cur + stepIfNow >= target.length;

      if (!finishesNow && elapsed < MIN_STREAM_COMMIT_MS) {
        rafId = window.requestAnimationFrame(tick);
        return;
      }

      lastCommitTs = now;
      const next = clampToCodepointBoundary(target, cur + stepIfNow);
      revealedRef.current = next;
      setRevealedLen(next);
      if (next < target.length) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [targetText, skip]);

  const effectiveLen = skip ? targetText.length : Math.min(revealedLen, targetText.length);
  return {
    displayText: effectiveLen >= targetText.length ? targetText : targetText.slice(0, effectiveLen),
    revealedLen: effectiveLen,
    isCatchingUp: !skip && effectiveLen < targetText.length,
  };
}
