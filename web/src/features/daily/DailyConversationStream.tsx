import React from "react";
import {
  AlertCircle,
  Copy,
  GitFork,
  KeyRound,
  RefreshCw,
  RotateCcw,
  Shield,
  Sparkles,
  Workflow,
} from "lucide-react";
import { appendAuthToken } from "../../api/client";
import type { ArtifactPayload } from "../../components/ArtifactPreviewPane";
import { AssistantMessageItem } from "../../components/AssistantMessageItem";
import { AgentStepsFloatingOverlay } from "../../components/AgentStepsCard";
import { HarnessAvatar } from "../../components/HarnessAvatar";
import { useRunStore } from "../../stores/runStore";
import { resolveProviderDisplayName } from "../../utils/providerIdentity";
import { TurnTraceGroup, type ChatRenderBlock } from "../../components/TurnTraceGroup";
import { UserMessageContextChips } from "../../components/UserMessageContextChips";
import type { StudioTab } from "../../stores/graphStore";
import type { LightboxImageItem } from "../../stores/windowStore";
import type {
  BackgroundTaskItem,
  ChatAttachment,
  ProjectInfo,
  SupervisorMessage,
  SupervisorPermission,
  WorkflowMeta,
} from "../../types";
import type { ContextChip } from "../../components/AgentComposer";
import { computeLiveHandoffSeed, type LiveProgressSnapshot } from "../../utils/markdownStream";
import type { BusySendMode, TraceDisplayMode } from "../../utils/uiPrefs";
import { parseUserMessageContent } from "../../utils/userMessageContext";
import { SystemSwitchDivider } from "./SystemSwitchDivider";
import { CompactionDivider } from "./CompactionDivider";
import { SelectionActionBar } from "./SelectionActionBar";
import { formatCompactTokens } from "../../utils/contextWindow";
import { useWorkbenchStore } from "../../stores/workbenchStore";
import { TurnMinimap, type TurnMinimapItem } from "./TurnMinimap";
import { ChatOverlayScrollbar } from "./ChatOverlayScrollbar";
import type { DiffFileEntry } from "./useGitDiffContext";
import { useI18n } from "../../i18n";

function formatCompactAgo(iso: string | undefined, isEn: boolean): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diff < 60) return isEn ? "Just now" : "刚刚";
  if (diff < 3600) return isEn ? `${Math.floor(diff / 60)}m ago` : `${Math.floor(diff / 60)}分钟前`;
  if (diff < 86400) return isEn ? `${Math.floor(diff / 3600)}h ago` : `${Math.floor(diff / 3600)}小时前`;
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export interface DailyConversationStreamProps {
  activeThreadId: string | null;
  threadTitle?: string;
  currentProviderId: string;
  fallbackProviders: string[];
  connectError: string;
  messagesCount: number;
  groupedBlocks: ChatRenderBlock[];
  visibleBlockCount: number;
  setVisibleBlockCount: React.Dispatch<React.SetStateAction<number>>;
  hasMoreEarlier: boolean;
  loadingEarlier: boolean;
  turning: boolean;
  connecting: boolean;
  stopping?: boolean;
  compacting?: boolean;
  permissions?: SupervisorPermission[];
  streamBuf: string;
  thoughtBuf: string;
  traceDisplayMode: TraceDisplayMode;
  lastUserPrompt: string;
  userTurns: Array<TurnMinimapItem & { blockIndex: number }>;
  activeTurnKey: string | null;
  highlightedTurnKey: string | null;
  highlightedMsgSeq: string | null;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  stickyRef: React.MutableRefObject<boolean>;
  turnElMapRef: React.MutableRefObject<Record<string, HTMLDivElement | null>>;
  historicalAssistantKeysRef: React.MutableRefObject<Set<string>>;
  lastLiveMsgProgressRef: React.MutableRefObject<LiveProgressSnapshot>;
  msgHandoffMapRef: React.MutableRefObject<Map<string, { seedLen: number; fromLive: boolean }>>;
  workflows: WorkflowMeta[];
  activeProject: ProjectInfo | null;
  diffFiles: DiffFileEntry[];
  sessionBgTasks: BackgroundTaskItem[];
  isAuthErrorText: (txt: string) => boolean;
  onSyncActiveTurnFromScroll: () => void;
  onJumpToTurn: (turnKey: string) => void;
  onResume: () => Promise<boolean>;
  onSwitchProviderAndRetry: (nextPid: string, retryText?: string) => Promise<void>;
  onQuickAuthLogin: (pid: string) => Promise<void>;
  onSendInThread: (
    composed: string,
    rawText: string,
    chips: ContextChip[],
    attachments?: ChatAttachment[],
    busyMode?: BusySendMode
  ) => Promise<void>;
  onLoadEarlierFromServer: () => Promise<void>;
  onRewindToUserMessage: (msg: SupervisorMessage, idx: number) => Promise<void>;
  onOpenImageLightbox: (items: LightboxImageItem[], index?: number) => void;
  onSelectRun: (runId: string) => Promise<unknown>;
  onLoadGraph: (wfId: string) => Promise<unknown>;
  onSetStudioMode: (mode: "run") => void;
  onSetActiveTab: (tab: StudioTab) => void;
  onLiveRevealScrollTick: () => void;
  onLiveMsgRevealProgress: (text: string, revealedLen: number) => void;
  onCopyAssistantContent: (content: string) => void;
  onOpenMarkdownInSplit: (id: string, content: string, subtitle?: string) => void;
  onOpenBgTasks: (taskId?: string) => void;
  onStopBgTask: (taskId: string) => Promise<void>;
  onReviewChanges: () => void;
  onSelectChangedFile: (relPath: string) => void;
  onExpandArtifact: (art: ArtifactPayload, itemKey?: string) => void;
  onCompactSession?: (mode?: "auto" | "native" | "handoff" | "rebuild") => void | Promise<void>;
  onForkFromHere?: (upToSeq: number) => void;
  onQuoteSelectionToMain?: (selectedText: string) => void;
  onOpenSideQuestionWithSelection?: (selectedText: string, messageExcerpt?: string) => void;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

type ConversationScrollBodyProps = Omit<
  DailyConversationStreamProps,
  "threadTitle" | "userTurns" | "activeTurnKey" | "onJumpToTurn"
> & {
  hasMinimap: boolean;
};

/**
 * Memoized inner scroll viewport decoupled from `activeTurnKey` / `userTurns` so dragging
 * the scrollbar across 20+ turns updates ONLY `<TurnMinimap>` (0 React re-renders of messages).
 */
const ConversationScrollBody: React.FC<ConversationScrollBodyProps> = React.memo(({
  activeThreadId,
  currentProviderId,
  fallbackProviders,
  connectError,
  messagesCount,
  groupedBlocks,
  visibleBlockCount,
  setVisibleBlockCount,
  hasMoreEarlier,
  loadingEarlier,
  turning,
  connecting,
  stopping = false,
  compacting = false,
  permissions = [],
  streamBuf,
  thoughtBuf,
  traceDisplayMode,
  lastUserPrompt,
  hasMinimap,
  highlightedTurnKey,
  highlightedMsgSeq,
  scrollRef,
  turnElMapRef,
  historicalAssistantKeysRef,
  lastLiveMsgProgressRef,
  msgHandoffMapRef,
  workflows,
  activeProject,
  diffFiles,
  sessionBgTasks,
  isAuthErrorText,
  onSyncActiveTurnFromScroll,
  onResume,
  onSwitchProviderAndRetry,
  onQuickAuthLogin,
  onSendInThread,
  onLoadEarlierFromServer,
  onRewindToUserMessage,
  onOpenImageLightbox,
  onSelectRun,
  onLoadGraph,
  onSetStudioMode,
  onSetActiveTab,
  onLiveRevealScrollTick,
  onLiveMsgRevealProgress,
  onCopyAssistantContent,
  onOpenMarkdownInSplit,
  onOpenBgTasks,
  onStopBgTask,
  onReviewChanges,
  onSelectChangedFile,
  onExpandArtifact,
  onCompactSession,
  onForkFromHere,
  showToast,
}) => {
  const { isEn, pick } = useI18n();
  const acpProviders = useRunStore((s) => s.overview?.acp_providers);
  return (
      <div
        ref={scrollRef}
        className={`ade-chat-scroll has-overlay-sb ${hasMinimap ? "has-minimap" : ""}`}
        onScroll={onSyncActiveTurnFromScroll}
      >
        <div className="ade-chat-column">
          {connectError && (
            <div className="agent-error-card">
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, color: "var(--danger)" }}>
                <AlertCircle size={14} />
                <span>ACP 连接异常 ({currentProviderId})</span>
              </div>
              <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)", wordBreak: "break-all" }}>
                {connectError}
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <button type="button" className="btn btn-xs" onClick={() => void onResume()}>
                  <RotateCcw size={11} />
                  <span>重试连接</span>
                </button>
                {fallbackProviders.slice(0, 2).map((alt) => (
                  <button
                    key={alt}
                    type="button"
                    className="btn btn-xs btn-tinted"
                    onClick={() => void onSwitchProviderAndRetry(alt)}
                  >
                    <RefreshCw size={11} />
                    <span>用 {alt} 新建接力</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {messagesCount === 0 && !turning && !connecting && (
            <div className="ade-chat-empty">
              <Sparkles size={18} style={{ color: "var(--accent)" }} />
              <div>会话已就绪，在下方输入指令即可开始协作。</div>
            </div>
          )}

          {(() => {
            const totalBlocks = groupedBlocks.length;
            const hiddenCount = Math.max(0, totalBlocks - visibleBlockCount);
            const blocks = hiddenCount > 0 ? groupedBlocks.slice(-visibleBlockCount) : groupedBlocks;
            const lastBlock = blocks[blocks.length - 1];
            const attachLiveToLastTrace =
              Boolean(connecting || turning) && lastBlock?.type === "trace" && !streamBuf;
            const showLiveAssistant = Boolean((connecting || turning) && streamBuf);
            let lastAssistantBlockIdx = -1;
            let lastUserBlockIdx = -1;
            for (let i = blocks.length - 1; i >= 0; i -= 1) {
              if (lastAssistantBlockIdx < 0 && blocks[i]?.type === "assistant") {
                lastAssistantBlockIdx = i;
              }
              if (lastUserBlockIdx < 0 && blocks[i]?.type === "user") {
                lastUserBlockIdx = i;
              }
              if (lastAssistantBlockIdx >= 0 && lastUserBlockIdx >= 0) break;
            }
            const activeTurnInflightTools: SupervisorMessage[] = [];
            if (connecting || turning) {
              for (let i = Math.max(0, lastUserBlockIdx + 1); i < blocks.length; i += 1) {
                const blk = blocks[i];
                if (blk.type !== "trace") continue;
                for (const it of blk.items) {
                  if (it.role !== "tool" && it.kind !== "tool_call") continue;
                  const st = String(it.toolCall?.status || "").toLowerCase();
                  if (st === "in_progress" || st === "running" || st === "pending") {
                    activeTurnInflightTools.push(it);
                  }
                }
              }
            }
            const hasLiveAfterLastBlock = Boolean(
              (connecting || turning) && (!attachLiveToLastTrace || showLiveAssistant)
            );
            const liveTurnHasPriorBlock =
              lastBlock?.type === "trace" || lastBlock?.type === "assistant";

            return (
              <>
                {(hiddenCount > 0 || hasMoreEarlier) && (
                  <div className="ade-history-load-more">
                    <span>
                      {hiddenCount > 0
                        ? `已折叠更早的 ${hiddenCount} 条对话记录以保持流畅`
                        : "服务器还有更早的会话历史记录"}
                    </span>
                    {hiddenCount > 0 ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-xs btn-secondary"
                          onClick={() => setVisibleBlockCount((c) => c + 40)}
                        >
                          加载更早 40 条
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          onClick={() => setVisibleBlockCount(totalBlocks)}
                        >
                          展开全部
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-xs btn-secondary"
                        disabled={loadingEarlier}
                        onClick={() => void onLoadEarlierFromServer()}
                      >
                        {loadingEarlier ? "正在加载…" : "从历史库加载更早记录"}
                      </button>
                    )}
                  </div>
                )}
                {blocks.map((block, bIdx) => {
                  if (block.type === "user") {
                    const m = block.msg;
                    const turnKey = String(m.id ?? block.origIdx);
                    const parsedUser = parseUserMessageContent(m.content || "");
                    return (
                      <div
                        key={turnKey}
                        ref={(el) => {
                          turnElMapRef.current[turnKey] = el;
                        }}
                        data-turn-key={turnKey}
                        data-msg-seq={m.id !== undefined && m.id !== null ? String(m.id) : undefined}
                        className={`ade-msg-user ${highlightedTurnKey === turnKey ? "is-turn-flash" : ""}`}
                      >
                        <div className="ade-msg-user-wrap">
                          {m.attachments && m.attachments.length > 0 && (
                            <div className="ade-msg-user-images">
                              {m.attachments.map((att, attIdx) => {
                                const imgUrl = appendAuthToken(att.url);
                                return (
                                  <button
                                    key={att.id || att.url}
                                    type="button"
                                    className="ade-msg-user-img-btn"
                                    title={`预览 ${att.name}`}
                                    onClick={() => {
                                      const gallery = (m.attachments || []).map((item) => {
                                        const url = appendAuthToken(item.url);
                                        return {
                                          id: item.id,
                                          src: url,
                                          title: item.name,
                                          mimeType: item.mime_type,
                                          externalUrl: url,
                                        };
                                      });
                                      onOpenImageLightbox(gallery, attIdx);
                                    }}
                                  >
                                    <img src={imgUrl} alt={att.name} className="ade-msg-user-img" />
                                  </button>
                                );
                              })}
                            </div>
                          )}
                          <UserMessageContextChips
                            items={parsedUser.items}
                            onShowToast={showToast}
                          />
                          <div className="ade-msg-user-bubble-row">
                            <div className="ade-msg-user-actions">
                              <button
                                type="button"
                                className="ade-msg-action-btn"
                                title={pick("复制消息", "Copy message")}
                                aria-label={pick("复制消息", "Copy message")}
                                onClick={() => {
                                  void navigator.clipboard?.writeText(parsedUser.body || m.content);
                                  showToast(pick("已复制消息", "Copied message"), "ok");
                                }}
                              >
                                <Copy size={13} />
                              </button>
                              {onForkFromHere && typeof m.id === "number" && (
                                <button
                                  type="button"
                                  className="ade-msg-action-btn"
                                  data-testid="user-msg-fork-btn"
                                  title={pick("从此处分叉出新会话（不改动原会话）", "Fork a new thread from here (non-destructive)")}
                                  aria-label={pick("从此处分叉出新会话", "Fork thread from here")}
                                  onClick={() => void onForkFromHere(m.id as number)}
                                >
                                  <GitFork size={13} />
                                </button>
                              )}
                              <button
                                type="button"
                                className="ade-msg-action-btn"
                                title={pick("撤回并重新编辑 (Alt+Z 撤回最近一条)", "Rewind & re-edit (Alt+Z for latest)")}
                                aria-label={pick("撤回并重新编辑", "Rewind & edit")}
                                onClick={() => void onRewindToUserMessage(m, block.origIdx)}
                              >
                                <RotateCcw size={13} />
                              </button>
                            </div>
                            {parsedUser.body.trim() && (
                              <div className="ade-msg-user-bubble">{parsedUser.body}</div>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  }

                  if (block.type === "trace") {
                    const isActiveTail = attachLiveToLastTrace && bIdx === blocks.length - 1;
                    const nextBlk = blocks[bIdx + 1];
                    const isTurnEnd =
                      !nextBlk || nextBlk.type === "user" || nextBlk.type === "switch_group";
                    const isEmptyCompletedTurn =
                      !isActiveTail &&
                      !block.hasFinalReply &&
                      !block.wasCancelled &&
                      isTurnEnd &&
                      !(bIdx === blocks.length - 1 && (turning || connecting || showLiveAssistant));
                    let retryPromptForTurn = "";
                    if (isEmptyCompletedTurn) {
                      for (let k = bIdx - 1; k >= 0; k -= 1) {
                        const prevBlk = blocks[k];
                        if (prevBlk.type === "user") {
                          const parsedPrev = parseUserMessageContent(prevBlk.msg.content || "");
                          retryPromptForTurn = (parsedPrev.body || prevBlk.msg.content || "").trim();
                          break;
                        }
                      }
                      if (!retryPromptForTurn && bIdx === blocks.length - 1) {
                        retryPromptForTurn = lastUserPrompt.trim();
                      }
                    }
                    return (
                      <React.Fragment key={block.id}>
                        {block.isTurnStart && (
                          <div className="ade-turn-provider-eyebrow" data-testid="turn-provider-eyebrow">
                            <span className="ade-ai-avatar">
                              <HarnessAvatar providerId={block.providerId || currentProviderId} size={14} />
                            </span>
                            <span className="ade-msg-ai-name">
                              {resolveProviderDisplayName(block.providerId || currentProviderId, acpProviders, isEn)}
                            </span>
                          </div>
                        )}
                        <TurnTraceGroup
                          items={block.items}
                          startTs={block.startTs}
                          endTs={block.endTs}
                          isLive={isActiveTail}
                          turnActive={Boolean((connecting || turning) && bIdx > lastUserBlockIdx)}
                          isContinuation={Boolean(block.isTurnContinuation)}
                          unified={block.unified}
                          segments={block.segments}
                          hasFinalReply={block.hasFinalReply}
                          wasCancelled={block.wasCancelled}
                          turnPlan={block.turnPlan}
                          liveThought={isActiveTail ? thoughtBuf : ""}
                          providerLabel={block.providerId || currentProviderId}
                        />
                        {isEmptyCompletedTurn && (
                          <div className="ade-empty-reply-notice" data-testid="empty-reply-notice">
                            <span className="ade-empty-reply-notice-text">
                              {pick(
                                "模型本轮未返回可见正文，可展开上方思考过程查看详情",
                                "No visible reply was returned for this turn. Expand thoughts above for details."
                              )}
                            </span>
                            {retryPromptForTurn && (
                              <button
                                type="button"
                                className="btn btn-xs btn-ghost"
                                onClick={() =>
                                  void onSendInThread(retryPromptForTurn, retryPromptForTurn, [])
                                }
                              >
                                <RotateCcw size={11} />
                                <span>{pick("重试", "Retry")}</span>
                              </button>
                            )}
                          </div>
                        )}
                      </React.Fragment>
                    );
                  }

                  if (block.type === "switch_group") {
                    return <SystemSwitchDivider key={block.id} block={block} />;
                  }

                  if (block.type === "system") {
                    const m = block.msg;
                    if (m.kind === "workflow_milestone") {
                      const meta = (m.meta || {}) as Record<string, any>;
                      const wfId = String(meta.workflow_id || "");
                      const runId = String(meta.run_id || "");
                      const statusRaw = String(meta.status || "").toUpperCase();
                      const stepId = String(meta.step_id || "");
                      const rawSummary = String(meta.summary || "");
                      const wfName =
                        workflows.find((w) => w.id === wfId)?.name || wfId || "工作流";
                      const statusMeta =
                        statusRaw === "WAITING_HUMAN"
                          ? { label: "待人工审批", badge: "badge-amber", tone: "tone-amber" }
                          : statusRaw === "WAITING_AI"
                            ? { label: "待 AI 处理", badge: "badge-violet", tone: "" }
                            : statusRaw === "RUNNING"
                              ? { label: "运行中", badge: "badge-accent", tone: "" }
                              : statusRaw === "SUCCEEDED" || statusRaw === "COMPLETED"
                                ? { label: "已完成", badge: "badge-emerald", tone: "tone-emerald" }
                                : statusRaw === "FAILED"
                                  ? { label: "执行失败", badge: "badge-danger", tone: "tone-danger" }
                                  : statusRaw === "CANCELLED"
                                    ? { label: "已取消", badge: "badge-muted", tone: "" }
                                    : { label: statusRaw || "进度更新", badge: "badge-muted", tone: "" };
                      const friendlySummary = rawSummary
                        .replace(/^Awaiting human L2 approval at gate\s+'([^']+)'\.?/i, "等待人工确认节点「$1」批准继续")
                        .replace(/^Waiting AI resolution at\s+'([^']+)'\.?/i, "等待 AI 处理节点「$1」");
                      const stepLabel = stepId ? `节点 ${stepId}` : "";
                      return (
                        <div
                          key={m.id ?? block.origIdx}
                          className={`ade-wf-milestone-card ${statusMeta.tone}`}
                        >
                          <div className="ade-wf-milestone-main">
                            <div className="ade-wf-milestone-head">
                              <Workflow size={13.5} className="ade-wf-milestone-ico" />
                              <span className="ade-wf-milestone-title" title={wfName}>
                                {wfName}
                              </span>
                              <span className={`badge ${statusMeta.badge}`}>{statusMeta.label}</span>
                              {stepLabel && (
                                <span className="badge badge-muted mono">{stepLabel}</span>
                              )}
                            </div>
                            {friendlySummary && (
                              <div className="ade-wf-milestone-summary">{friendlySummary}</div>
                            )}
                          </div>
                          {(wfId || runId) && (
                            <div className="ade-wf-milestone-actions">
                              {statusRaw === "WAITING_HUMAN" && (
                                <button
                                  type="button"
                                  className="btn btn-xs btn-primary"
                                  onClick={() => {
                                    if (runId) void onSelectRun(runId);
                                    onSetActiveTab("inbox");
                                  }}
                                >
                                  <span>去审批</span>
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-xs btn-secondary"
                                onClick={() => {
                                  if (wfId) void onLoadGraph(wfId);
                                  if (runId) void onSelectRun(runId);
                                  onSetStudioMode("run");
                                  onSetActiveTab("studio");
                                }}
                              >
                                <span>查看画布</span>
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    }
                    if (m.kind === "session_compacted" || m.kind === "native_compacted") {
                      return (
                        <CompactionDivider
                          key={m.id ?? block.origIdx}
                          message={m}
                        />
                      );
                    }
                    if (m.kind === "thread_forked") {
                      const meta = (m.meta || {}) as Record<string, any>;
                      const srcSid = String(meta.source_session_id || "");
                      const srcTitle = String(meta.source_title || srcSid || pick("原会话", "Original thread"));
                      return (
                        <div
                          key={m.id ?? block.origIdx}
                          className="ade-switch-divider-wrap"
                          data-testid="thread-forked-divider"
                        >
                          <div className="ade-switch-divider-row">
                            <span className="ade-switch-divider-line is-left" aria-hidden="true" />
                            <button
                              type="button"
                              className="ade-switch-divider-btn"
                              disabled={!srcSid}
                              title={
                                srcSid
                                  ? pick(`点击跳转回原会话「${srcTitle}」`, `Click to jump back to "${srcTitle}"`)
                                  : undefined
                              }
                              onClick={() => {
                                if (srcSid) useWorkbenchStore.getState().selectThread(srcSid);
                              }}
                            >
                              <GitFork size={11.5} />
                              <span className="ade-switch-divider-text">
                                {pick(`从「${srcTitle}」分叉`, `Forked from "${srcTitle}"`)}
                              </span>
                            </button>
                            <span className="ade-switch-divider-line is-right" aria-hidden="true" />
                          </div>
                        </div>
                      );
                    }
                    if (m.kind === "context_pressure") {
                      const meta = (m.meta || {}) as Record<string, any>;
                      const pct = Math.round(Number(meta.used_pct ?? meta.pct ?? 0));
                      const th = meta.auto_compact_threshold;
                      const thText =
                        typeof th === "number" && th > 0
                          ? pick(
                              `（接近约 ${formatCompactTokens(th)} 自动压缩线）`,
                              ` (near ~${formatCompactTokens(th)} auto-compact line)`
                            )
                          : "";
                      return (
                        <div
                          key={m.id ?? block.origIdx}
                          className="ade-chat-system-divider is-pressure"
                          data-testid="context-pressure-divider"
                        >
                          <RefreshCw size={11.5} />
                          <span>
                            {pct > 0
                              ? pick(
                                  `上下文占用已达 ${pct}%${thText}，建议压缩上下文或输入 /compact`,
                                  `Context reached ${pct}%${thText} — compact context or run /compact`
                                )
                              : m.content}
                          </span>
                          {onCompactSession && (
                            <button
                              type="button"
                              className="ade-pressure-compact-btn"
                              disabled={turning || compacting}
                              onClick={() => void onCompactSession("auto")}
                            >
                              {compacting
                                ? pick("压缩中…", "Compacting…")
                                : pick("立即压缩", "Compact now")}
                            </button>
                          )}
                        </div>
                      );
                    }
                    const isBreaker = m.kind === "storm_breaker";
                    return (
                      <div
                        key={m.id ?? block.origIdx}
                        className={`ade-chat-system-divider ${isBreaker ? "is-warn" : ""}`}
                      >
                        {isBreaker ? <Shield size={12} /> : <RefreshCw size={11.5} />}
                        <span>{m.content}</span>
                      </div>
                    );
                  }

                  if (block.type === "error") {
                    const m = block.msg;
                    const errProviderId = block.providerId || currentProviderId;
                    return (
                      <div key={m.id ?? block.origIdx} className="agent-error-card">
                        <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, color: "var(--danger)" }}>
                          <AlertCircle size={14} />
                          <span>{errProviderId} 执行异常</span>
                        </div>
                        <div className="mono" style={{ fontSize: 11.5, wordBreak: "break-all" }}>
                          {m.content}
                        </div>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                          {isAuthErrorText(m.content) && (
                            <button
                              type="button"
                              className="btn btn-xs btn-primary"
                              onClick={() => void onQuickAuthLogin(errProviderId)}
                            >
                              <KeyRound size={11} />
                              <span>检查登录 / 去登录</span>
                            </button>
                          )}
                          {lastUserPrompt && (
                            <button
                              type="button"
                              className="btn btn-xs"
                              onClick={() => void onSendInThread(lastUserPrompt, lastUserPrompt, [])}
                            >
                              <RotateCcw size={11} />
                              <span>重试上条</span>
                            </button>
                          )}
                          {fallbackProviders.slice(0, 2).map((alt) => (
                            <button
                              key={alt}
                              type="button"
                              className="btn btn-xs btn-tinted"
                              onClick={() => void onSwitchProviderAndRetry(alt, lastUserPrompt)}
                            >
                              <RefreshCw size={11} />
                              <span>切换至 {alt} 接力</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  }

                  const m = block.msg;
                  const msgKey = String(m.id ?? block.origIdx);
                  const relTime = formatCompactAgo(m.created_at, isEn);
                  const isHistorical =
                    m.id !== undefined &&
                    m.id !== null &&
                    historicalAssistantKeysRef.current.has(String(m.id));
                  let handoff = msgHandoffMapRef.current.get(msgKey);
                  if (!handoff) {
                    if (isHistorical) {
                      handoff = { seedLen: m.content.length, fromLive: false };
                    } else {
                      handoff = computeLiveHandoffSeed(m.content, lastLiveMsgProgressRef.current);
                      if (handoff.fromLive) {
                        lastLiveMsgProgressRef.current = { text: "", revealedLen: 0 };
                      }
                    }
                    msgHandoffMapRef.current.set(msgKey, handoff);
                  }
                  const effIsIntermediate = Boolean(
                    block.isIntermediate ||
                      (hasLiveAfterLastBlock && bIdx === blocks.length - 1)
                  );
                  const effHideHeader = Boolean(block.isTurnContinuation || effIsIntermediate);
                  return (
                    <AssistantMessageItem
                      key={msgKey}
                      msgKey={`${activeThreadId || "msg"}-${msgKey}`}
                      providerId={block.providerId || currentProviderId}
                      content={m.content}
                      relTime={relTime}
                      smoothReveal={!isHistorical}
                      initialRevealLen={handoff.seedLen}
                      skipEnterAnim={handoff.fromLive}
                      isIntermediate={effIsIntermediate}
                      hideHeader={effHideHeader}
                      onRevealTick={onLiveRevealScrollTick}
                      onCopy={onCopyAssistantContent}
                      onOpenSplit={onOpenMarkdownInSplit}
                      onForkFromHere={onForkFromHere}
                      backgroundTasks={
                        !showLiveAssistant &&
                        bIdx === lastAssistantBlockIdx &&
                        (lastAssistantBlockIdx > lastUserBlockIdx || (!turning && !connecting))
                          ? sessionBgTasks
                          : undefined
                      }
                      onOpenBackgroundTasks={onOpenBgTasks}
                      onStopBackgroundTask={onStopBgTask}
                      changedFiles={
                        !showLiveAssistant &&
                        !effIsIntermediate &&
                        bIdx === lastAssistantBlockIdx &&
                        activeProject?.is_git &&
                        diffFiles.length > 0
                          ? diffFiles
                          : undefined
                      }
                      onReviewChanges={onReviewChanges}
                      onSelectChangedFile={onSelectChangedFile}
                      onExpandArtifact={onExpandArtifact}
                      dataMsgSeq={m.id}
                      isHighlighted={
                        m.id !== undefined &&
                        m.id !== null &&
                        highlightedMsgSeq === String(m.id)
                      }
                    />
                  );
                })}

                {/* Live Thinking Trace (aligned flush at 0px with finalized turns) */}
                {(connecting || turning) && !attachLiveToLastTrace && !streamBuf && (
                  <div className="ade-live-turn">
                    {!liveTurnHasPriorBlock && (
                      <div className="ade-turn-provider-eyebrow">
                        <span className="ade-ai-avatar">
                          <HarnessAvatar providerId={currentProviderId} size={14} />
                        </span>
                        <span className="ade-msg-ai-name">
                          {resolveProviderDisplayName(currentProviderId, acpProviders, isEn)}
                        </span>
                      </div>
                    )}
                    <TurnTraceGroup
                      items={[]}
                      isLive
                      isContinuation={liveTurnHasPriorBlock}
                      unified={traceDisplayMode === "unified"}
                      liveThought={thoughtBuf}
                      providerLabel={currentProviderId}
                    />
                  </div>
                )}

                {/* Live Streaming Assistant Reply (direct sibling of finalized AssistantMessageItem -> 0px shift on handoff) */}
                {showLiveAssistant && (
                  <AssistantMessageItem
                    key="live-assistant-stream"
                    msgKey="live-assistant-stream"
                    providerId={currentProviderId}
                    content={streamBuf}
                    isLive
                    hideHeader={liveTurnHasPriorBlock}
                    backgroundTasks={sessionBgTasks}
                    liveTurnContext={{
                      stopping,
                      permissions,
                      inflightTools: activeTurnInflightTools,
                      thoughtBuf,
                    }}
                    onOpenBackgroundTasks={onOpenBgTasks}
                    onStopBackgroundTask={onStopBgTask}
                    onRevealProgress={onLiveMsgRevealProgress}
                    onRevealTick={onLiveRevealScrollTick}
                  />
                )}
              </>
            );
          })()}
        </div>
      </div>
  );
});

export const DailyConversationStream: React.FC<DailyConversationStreamProps> = React.memo((props) => {
  const {
    threadTitle,
    userTurns,
    activeTurnKey,
    onJumpToTurn,
    scrollRef,
    onQuoteSelectionToMain,
    onOpenSideQuestionWithSelection,
    ...bodyProps
  } = props;
  return (
    <div className="ade-chat-stage-wrap">
      <TurnMinimap
        turns={userTurns}
        activeTurnKey={activeTurnKey}
        threadTitle={threadTitle}
        onJumpToTurn={onJumpToTurn}
      />
      <AgentStepsFloatingOverlay
        blocks={bodyProps.groupedBlocks}
        turnActive={Boolean(bodyProps.turning || bodyProps.connecting)}
      />
      <ConversationScrollBody
        {...bodyProps}
        scrollRef={scrollRef}
        hasMinimap={userTurns.length >= 2}
      />
      <ChatOverlayScrollbar scrollRef={scrollRef} />
      <SelectionActionBar
        containerRef={scrollRef}
        onQuoteToMain={onQuoteSelectionToMain}
        onSideQuestion={onOpenSideQuestionWithSelection}
      />
    </div>
  );
});
