import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatRenderBlock } from "../../components/TurnTraceGroup";
import type { SupervisorMessage, SupervisorPermission } from "../../types";
import { parseUserMessageContent } from "../../utils/userMessageContext";
import { stripMarkdownForPreview, type TurnMinimapItem } from "./TurnMinimap";

export interface PendingMessageJumpTarget {
  sessionId: string;
  seq: number;
  role?: string;
  nonce: number;
}

export interface UseTurnNavigationParams {
  activeThreadId: string | null;
  detailSessionId?: string;
  messages: SupervisorMessage[];
  groupedBlocks: ChatRenderBlock[];
  visibleBlockCount: number;
  setVisibleBlockCount: React.Dispatch<React.SetStateAction<number>>;
  hasMoreEarlier: boolean;
  loadingEarlier: boolean;
  loadEarlierRef: React.MutableRefObject<() => Promise<void>>;
  pendingMessageJump: PendingMessageJumpTarget | null;
  clearPendingMessageJump: () => void;
  streamBuf: string;
  thoughtBuf: string;
  permissions: SupervisorPermission[];
  turning: boolean;
  connecting: boolean;
  terminalOpen: boolean;
  terminalHeight: number;
}

export function useTurnNavigation({
  activeThreadId,
  detailSessionId,
  messages,
  groupedBlocks,
  visibleBlockCount,
  setVisibleBlockCount,
  hasMoreEarlier,
  loadingEarlier,
  loadEarlierRef,
  pendingMessageJump,
  clearPendingMessageJump,
  streamBuf,
  thoughtBuf,
  permissions,
  turning,
  connecting,
  terminalOpen,
  terminalHeight,
}: UseTurnNavigationParams) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickyRef = useRef(true);
  const turnElMapRef = useRef<Record<string, HTMLDivElement | null>>({});
  const pendingJumpKeyRef = useRef<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const msgJumpTimerRef = useRef<number | null>(null);
  const scrollTickRafRef = useRef<number | null>(null);
  const scrollSyncRafRef = useRef<number | null>(null);
  const lastTurnScanAtRef = useRef<number>(0);
  const cachedDimsRef = useRef<{ scrollH: number; clientH: number }>({ scrollH: 0, clientH: 0 });
  const msgJumpMetaRef = useRef<{ nonce: number; hops: number; unfolded: boolean }>({
    nonce: 0,
    hops: 0,
    unfolded: false,
  });
  const prevTermRef = useRef<{ open: boolean; height: number }>({
    open: false,
    height: terminalHeight,
  });

  const [activeTurnKey, setActiveTurnKey] = useState<string | null>(null);
  const [highlightedTurnKey, setHighlightedTurnKey] = useState<string | null>(null);
  const [highlightedMsgSeq, setHighlightedMsgSeq] = useState<string | null>(null);

  const flashTurn = useCallback((turnKey: string) => {
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    setHighlightedTurnKey(turnKey);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedTurnKey((cur) => (cur === turnKey ? null : cur));
      highlightTimerRef.current = null;
    }, 1300);
  }, []);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      if (msgJumpTimerRef.current !== null) {
        window.clearTimeout(msgJumpTimerRef.current);
      }
      if (scrollTickRafRef.current !== null) {
        window.cancelAnimationFrame(scrollTickRafRef.current);
      }
      if (scrollSyncRafRef.current !== null) {
        window.cancelAnimationFrame(scrollSyncRafRef.current);
      }
    };
  }, []);

  const resetTurnNavigation = useCallback(() => {
    setActiveTurnKey(null);
    setHighlightedTurnKey(null);
    turnElMapRef.current = {};
    pendingJumpKeyRef.current = null;
    stickyRef.current = true;
  }, []);

  const syncBottomIfSticky = useCallback(() => {
    scrollTickRafRef.current = null;
    const el = scrollRef.current;
    if (!el || !stickyRef.current) return;
    const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
    if (Math.abs(targetTop - el.scrollTop) > 1) {
      el.scrollTop = targetTop;
    }
  }, []);

  const handleLiveRevealScrollTick = useCallback(() => {
    if (!stickyRef.current || scrollTickRafRef.current !== null) return;
    scrollTickRafRef.current = window.requestAnimationFrame(syncBottomIfSticky);
  }, [syncBottomIfSticky]);

  useEffect(() => {
    if (!stickyRef.current) return;
    if (scrollTickRafRef.current === null) {
      scrollTickRafRef.current = window.requestAnimationFrame(syncBottomIfSticky);
    }
  }, [messages, streamBuf, thoughtBuf, permissions, turning, syncBottomIfSticky]);

  // Keep latest assistant reply anchored in view when bottom terminal opens or grows
  useEffect(() => {
    const prev = prevTermRef.current;
    const openedNow = !prev.open && terminalOpen;
    const grewNow = prev.open && terminalOpen && terminalHeight > prev.height;
    const deltaH = openedNow ? terminalHeight : grewNow ? terminalHeight - prev.height : 0;
    prevTermRef.current = { open: terminalOpen, height: terminalHeight };
    if (deltaH <= 0) return;
    const raf = requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (!el) return;
      if (stickyRef.current) {
        el.scrollTop = el.scrollHeight;
      } else {
        el.scrollTop += deltaH;
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [terminalOpen, terminalHeight]);

  // Pending cross-thread search jump (auto-unfold + up to 3 server pagination hops)
  useEffect(() => {
    if (!pendingMessageJump || activeThreadId !== pendingMessageJump.sessionId) return;
    if (detailSessionId !== pendingMessageJump.sessionId) return;
    if (msgJumpMetaRef.current.nonce !== pendingMessageJump.nonce) {
      msgJumpMetaRef.current = { nonce: pendingMessageJump.nonce, hops: 0, unfolded: false };
    }
    const targetSeq = String(pendingMessageJump.seq);
    const el = scrollRef.current?.querySelector<HTMLElement>(
      `[data-msg-seq="${CSS.escape ? CSS.escape(targetSeq) : targetSeq}"]`
    );
    if (el) {
      stickyRef.current = false;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      if (pendingMessageJump.role === "user") {
        flashTurn(targetSeq);
      } else {
        if (msgJumpTimerRef.current !== null) {
          window.clearTimeout(msgJumpTimerRef.current);
        }
        setHighlightedMsgSeq(targetSeq);
        msgJumpTimerRef.current = window.setTimeout(() => {
          setHighlightedMsgSeq((cur) => (cur === targetSeq ? null : cur));
          msgJumpTimerRef.current = null;
        }, 1500);
      }
      clearPendingMessageJump();
      return;
    }
    if (groupedBlocks.length > visibleBlockCount && !msgJumpMetaRef.current.unfolded) {
      msgJumpMetaRef.current.unfolded = true;
      setVisibleBlockCount(groupedBlocks.length);
      return;
    }
    if (hasMoreEarlier && !loadingEarlier && msgJumpMetaRef.current.hops < 3) {
      msgJumpMetaRef.current.hops += 1;
      void loadEarlierRef.current();
      return;
    }
    if (!loadingEarlier) {
      clearPendingMessageJump();
    }
  }, [
    pendingMessageJump,
    activeThreadId,
    detailSessionId,
    messages.length,
    groupedBlocks.length,
    visibleBlockCount,
    setVisibleBlockCount,
    hasMoreEarlier,
    loadingEarlier,
    loadEarlierRef,
    clearPendingMessageJump,
    flashTurn,
  ]);

  // Only expose the first 160 chars of live `streamBuf` to `userTurns` so TurnMinimap
  // stops recomputing on every token once the preview snippet is already populated.
  const liveReplyPreviewSeed =
    (turning || connecting) && streamBuf ? streamBuf.slice(0, 160) : "";

  const userTurns = useMemo<Array<TurnMinimapItem & { blockIndex: number }>>(() => {
    const list: Array<TurnMinimapItem & { blockIndex: number }> = [];
    for (let bIdx = 0; bIdx < groupedBlocks.length; bIdx++) {
      const blk = groupedBlocks[bIdx];
      if (blk.type !== "user") continue;
      const m = blk.msg;
      const key = String(m.id ?? blk.origIdx);
      const parsedUser = parseUserMessageContent(m.content || "");
      const firstLine =
        parsedUser.body.split(/\r?\n/).find((l) => l.trim())?.trim() ||
        (parsedUser.items.length > 0
          ? `[文件] ${parsedUser.items[0].label}`
          : m.attachments && m.attachments.length > 0
            ? `[图片] ${m.attachments[0].name}`
            : "空消息");
      const title = firstLine.length > 100 ? `${firstLine.slice(0, 100)}…` : firstLine;

      const replyParts: string[] = [];
      let toolCount = 0;
      let fallbackTime = "";
      for (let j = bIdx + 1; j < groupedBlocks.length; j++) {
        const next = groupedBlocks[j];
        if (next.type === "user") break;
        if (next.type === "assistant") {
          if (next.msg.role !== "thought" && next.msg.kind !== "thought") {
            const text = String(next.msg.content || "").trim();
            if (text) replyParts.push(text);
            if (!fallbackTime && next.msg.created_at) fallbackTime = next.msg.created_at;
          }
        } else if (next.type === "trace") {
          toolCount += next.items.filter(
            (it) => it.role === "tool" || it.kind === "tool_call"
          ).length;
          if (replyParts.length === 0 && next.segments) {
            for (const seg of next.segments) {
              if (seg.kind === "prose") {
                const text = String(seg.msg.content || "").trim();
                if (text) replyParts.push(text);
              }
            }
          }
          if (!fallbackTime && next.endTs) fallbackTime = next.endTs;
        }
      }

      const rawReply = replyParts.join(" ");
      let replyPreview = stripMarkdownForPreview(rawReply);
      const isLastBlock =
        bIdx === groupedBlocks.length - 1 ||
        !groupedBlocks.slice(bIdx + 1).some((x) => x.type === "user");
      if (!replyPreview && isLastBlock && liveReplyPreviewSeed) {
        replyPreview = stripMarkdownForPreview(liveReplyPreviewSeed);
      }
      if (!replyPreview && toolCount > 0) {
        replyPreview = `已执行 ${toolCount} 项工具调用`;
      }

      list.push({
        key,
        index: list.length + 1,
        blockIndex: bIdx,
        title,
        replyPreview,
        createdAt: m.created_at || fallbackTime || undefined,
        isPending: isLastBlock && (turning || connecting),
      });
    }
    return list;
  }, [groupedBlocks, liveReplyPreviewSeed, turning, connecting]);

  const userTurnsRef = useRef(userTurns);
  userTurnsRef.current = userTurns;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let contentEl: Element | null = el.firstElementChild;
    const updateDims = () => {
      cachedDimsRef.current = {
        scrollH: el.scrollHeight,
        clientH: el.clientHeight,
      };
    };
    const ro = new ResizeObserver(updateDims);
    ro.observe(el);
    if (contentEl) ro.observe(contentEl);
    updateDims();
    return () => ro.disconnect();
  }, [activeThreadId, groupedBlocks.length, visibleBlockCount]);

  const syncActiveTurnFromScroll = useCallback(() => {
    if (scrollSyncRafRef.current !== null) return;
    scrollSyncRafRef.current = window.requestAnimationFrame((now) => {
      scrollSyncRafRef.current = null;
      const container = scrollRef.current;
      if (!container) return;
      const dims = cachedDimsRef.current;
      const scrollH = dims.scrollH > 0 ? dims.scrollH : container.scrollHeight;
      const clientH = dims.clientH > 0 ? dims.clientH : container.clientHeight;
      const scrollTop = container.scrollTop;
      const distBottom = scrollH - scrollTop - clientH;
      stickyRef.current = distBottom < 64;

      const turns = userTurnsRef.current;
      if (turns.length < 2) return;
      if (distBottom < 24) {
        const lastKey = turns[turns.length - 1]?.key ?? null;
        if (lastKey) setActiveTurnKey((prev) => (prev === lastKey ? prev : lastKey));
        return;
      }
      // Throttle offsetTop binary/linear scan to ~15Hz during fast scrollbar dragging
      if (now - lastTurnScanAtRef.current < 64) return;
      lastTurnScanAtRef.current = now;

      let currentKey = turns[0]?.key ?? null;
      for (const t of turns) {
        const node = turnElMapRef.current[t.key];
        if (!node) continue;
        if (node.offsetTop - 140 <= scrollTop) {
          currentKey = t.key;
        } else {
          break;
        }
      }
      setActiveTurnKey((prev) => (prev === currentKey ? prev : currentKey));
    });
  }, []);

  useEffect(() => {
    if (userTurns.length === 0) return;
    const exists = activeTurnKey ? userTurns.some((t) => t.key === activeTurnKey) : false;
    if (!exists || stickyRef.current) {
      const lastKey = userTurns[userTurns.length - 1].key;
      setActiveTurnKey((prev) => (prev === lastKey ? prev : lastKey));
    }
  }, [userTurns, activeTurnKey]);

  useEffect(() => {
    const targetKey = pendingJumpKeyRef.current;
    if (!targetKey) return;
    const node = turnElMapRef.current[targetKey];
    if (!node) return;
    pendingJumpKeyRef.current = null;
    node.scrollIntoView({ behavior: "smooth", block: "start" });
    flashTurn(targetKey);
  }, [groupedBlocks.length, visibleBlockCount, flashTurn]);

  const handleJumpToTurn = useCallback(
    (turnKey: string) => {
      stickyRef.current = false;
      setActiveTurnKey(turnKey);
      const turn = userTurns.find((t) => t.key === turnKey);
      const hiddenCount = Math.max(0, groupedBlocks.length - visibleBlockCount);
      if (turn && turn.blockIndex < hiddenCount) {
        pendingJumpKeyRef.current = turnKey;
        setVisibleBlockCount(Math.max(visibleBlockCount, groupedBlocks.length - turn.blockIndex + 6));
        return;
      }
      const node = turnElMapRef.current[turnKey];
      if (!node) return;
      node.scrollIntoView({ behavior: "smooth", block: "start" });
      flashTurn(turnKey);
    },
    [userTurns, groupedBlocks.length, visibleBlockCount, setVisibleBlockCount, flashTurn]
  );

  return {
    scrollRef,
    stickyRef,
    turnElMapRef,
    activeTurnKey,
    highlightedTurnKey,
    highlightedMsgSeq,
    userTurns,
    syncActiveTurnFromScroll,
    handleJumpToTurn,
    handleLiveRevealScrollTick,
    resetTurnNavigation,
  };
}
