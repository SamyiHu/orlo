import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Compass,
  GitBranch,
  Loader2,
  Lock,
  MessageSquarePlus,
  Pause,
  Play,
  RefreshCw,
  Send,
  ShieldAlert,
  Trash2,
  Unlock,
  User,
} from "lucide-react";
import { api } from "../api/client";
import { useRunStore } from "../stores/runStore";
import { HarnessAvatar } from "./HarnessAvatar";
import { SelectPopover, type SelectOption } from "./SelectPopover";
import { useI18n } from "../i18n";
import {
  SwarmBeeSprite,
  SwarmGraphView,
  SwarmMarkdownBody,
  SwarmOverviewPanel,
  extractBoardMentions,
  formatModelChipLabel,
  getMemberBeeTone,
} from "./SwarmGraphView";
import type {
  BackgroundTaskItem,
  DelegationItem,
  OrchestratorProfile,
  SwarmBoardControlAction,
  SwarmBoardMember,
  SwarmBoardMessage,
  SwarmBoardSnapshot,
  SwarmBoardSummary,
} from "../types";

export type SwarmBoardViewTab = "overview" | "graph" | "board" | "roster";

export interface SwarmBoardPaneProps {
  scopeId?: string | null;
  /** Controlled view when embedded inside unified BackgroundTaskSplitPane chrome; omit for standalone/replay header. */
  activeView?: SwarmBoardViewTab;
  onChangeView?: (view: SwarmBoardViewTab) => void;
  /** Optional refresh counter incremented by host split bar's refresh/control buttons */
  refreshNonce?: number;
  parentSessionId?: string | null;
  profileId?: string | null;
  activeProfile?: OrchestratorProfile | null;
  isSwarmMode?: boolean;
  replayHistoricalBoard?: boolean;
  onOpenHistoricalReplay?: () => void;
  onExitHistoricalReplay?: () => void;
  delegations?: DelegationItem[];
  bgTasks?: BackgroundTaskItem[];
  projectId?: string | null;
  cwd?: string | null;
  readOnly?: boolean;
  boards?: SwarmBoardSummary[];
  onScopeChange?: (scopeId: string) => void;
  onSnapshotChange?: (snapshot: SwarmBoardSnapshot | null) => void;
  onOpenSubSession?: (subSessionId: string) => void;
}

const MEMBER_STATE_META: Record<string, { label: string; dot: string }> = {
  spawning: { label: "启动中", dot: "is-info" },
  working: { label: "工作中", dot: "is-working" },
  waiting: { label: "休眠 · 0 Token", dot: "is-idle" },
  paused: { label: "已暂停", dot: "is-warn" },
  quarantined: { label: "已隔离", dot: "is-danger" },
  pruned: { label: "已剪枝", dot: "is-muted" },
  done: { label: "已收官", dot: "is-ok" },
};

export function formatDurationMMSS(totalSec: number): string {
  const safe = Math.max(0, Math.floor(totalSec || 0));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatMessageTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 19) || "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(
    d.getSeconds()
  ).padStart(2, "0")}`;
}

function authorDisplay(author: string): string {
  if (author === "human") return "人工干预";
  if (author === "system") return "系统护栏";
  return author;
}

export const SwarmBoardPane: React.FC<SwarmBoardPaneProps> = ({
  scopeId,
  activeView,
  onChangeView,
  refreshNonce = 0,
  parentSessionId,
  profileId,
  activeProfile,
  isSwarmMode,
  replayHistoricalBoard = false,
  onOpenHistoricalReplay,
  onExitHistoricalReplay,
  delegations = [],
  bgTasks = [],
  projectId,
  cwd,
  readOnly = false,
  boards = [],
  onScopeChange,
  onSnapshotChange,
  onOpenSubSession,
}) => {
  const { pick } = useI18n();
  const showToast = useRunStore((s) => s.showToast);
  const [internalTab, setInternalTab] = useState<SwarmBoardViewTab>("graph");
  const effectiveView: SwarmBoardViewTab = activeView ?? internalTab;
  const setView = useCallback(
    (next: SwarmBoardViewTab) => {
      setInternalTab(next);
      onChangeView?.(next);
    },
    [onChangeView]
  );

  const [snapshot, setSnapshot] = useState<SwarmBoardSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [errText, setErrText] = useState("");
  const [postDraft, setPostDraft] = useState("");
  const [posting, setPosting] = useState(false);
  const [busyControlKey, setBusyControlKey] = useState<string | null>(null);
  const [focusSeqRequest, setFocusSeqRequest] = useState<number | null>(null);

  // Empty-state quick spawn form
  const [spawnTitle, setSpawnTitle] = useState("");
  const [spawnBrief, setSpawnBrief] = useState("");
  const [spawning, setSpawning] = useState(false);

  const [tickOffset, setTickOffset] = useState(0);
  const streamRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const autoFollowRef = useRef(true);
  const onSnapshotChangeRef = useRef(onSnapshotChange);
  onSnapshotChangeRef.current = onSnapshotChange;

  const fetchBoard = useCallback(async (targetScope: string, silent = false) => {
    if (!targetScope) {
      setSnapshot(null);
      onSnapshotChangeRef.current?.(null);
      return;
    }
    if (!silent) {
      setLoading(true);
      setErrText("");
    }
    try {
      const res = await api.getSwarmBoard(targetScope, { since_seq: 0, limit: 200 });
      setSnapshot(res);
      setTickOffset(0);
      setErrText("");
      onSnapshotChangeRef.current?.(res.exists === false ? null : res);
    } catch (err: any) {
      if (!silent) {
        setErrText(err?.message || "加载蜂群留言板失败");
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!scopeId) {
      setSnapshot(null);
      setErrText("");
      onSnapshotChangeRef.current?.(null);
      return;
    }
    autoFollowRef.current = true;
    void fetchBoard(scopeId, false);
  }, [scopeId, refreshNonce, fetchBoard]);

  useEffect(() => {
    if (!scopeId) return;
    let timer: number | null = null;
    const onSwarmEvent = (ev: Event) => {
      const detail = (ev as CustomEvent).detail || {};
      const evScope = detail?.payload?.scope_id;
      const evParent = detail?.parent_session_id;
      const matchesScope = evScope && evScope === scopeId;
      const matchesParent = !evScope && parentSessionId && evParent === parentSessionId;
      if (!matchesScope && !matchesParent) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void fetchBoard(scopeId, true);
      }, 120);
    };
    window.addEventListener("wf:swarm_board_event", onSwarmEvent);
    return () => {
      window.removeEventListener("wf:swarm_board_event", onSwarmEvent);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [scopeId, parentSessionId, fetchBoard]);

  useEffect(() => {
    if (!scopeId || readOnly || snapshot?.closed || snapshot?.exists === false) return;
    const poll = window.setInterval(() => {
      void fetchBoard(scopeId, true);
    }, 3000);
    return () => window.clearInterval(poll);
  }, [scopeId, readOnly, snapshot?.closed, snapshot?.exists, fetchBoard]);

  const hasWorkingMember = useMemo(
    () => (snapshot?.members || []).some((m) => m.state === "working" || m.state === "spawning"),
    [snapshot?.members]
  );

  useEffect(() => {
    if (!snapshot || snapshot.exists === false || snapshot.closed || readOnly) return;
    const id = window.setInterval(() => setTickOffset((t) => t + 1), 1000);
    return () => window.clearInterval(id);
  }, [snapshot?.scope_id, snapshot?.exists, snapshot?.closed, readOnly]);

  useEffect(() => {
    if (effectiveView !== "board" || !autoFollowRef.current) return;
    const el = streamRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [snapshot?.messages?.length, effectiveView, scopeId]);

  const memberIndexMap = useMemo(() => {
    const map = new Map<string, { member: SwarmBoardMember; idx: number }>();
    (snapshot?.members || []).forEach((m, idx) => {
      map.set(m.member_name, { member: m, idx });
    });
    return map;
  }, [snapshot?.members]);

  const boardOptions = useMemo<SelectOption[]>(() => {
    return boards.map((b) => ({
      value: b.scope_id,
      label: b.title || b.scope_id,
      subtitle: `${b.member_count} 成员 · ${b.message_count} 消息${b.closed ? " · 已收官" : ""}`,
      statusDot: b.closed ? "offline" : "online",
    }));
  }, [boards]);

  const insertMention = useCallback((handle: string) => {
    const token = `@${handle.replace(/^@/, "")} `;
    setPostDraft((prev) => {
      if (!prev) return token;
      const needsSpace = !/\s$/.test(prev);
      return `${prev}${needsSpace ? " " : ""}${token}`;
    });
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  }, []);

  const handleSendHumanPost = async () => {
    const text = postDraft.trim();
    if (!scopeId || !text || posting || readOnly) return;
    setPosting(true);
    try {
      const explicitMentions = extractBoardMentions(text);
      const res = await api.postSwarmBoard(scopeId, {
        author: "human",
        kind: "human",
        body: text,
        mentions: explicitMentions,
      });
      setPostDraft("");
      autoFollowRef.current = true;
      await fetchBoard(scopeId, true);
      if (res.fuse_escalated) {
        showToast("已发送人工留言（检测到部分自动唤醒触发熔断保护）", "info");
      } else if (res.woken_members?.length > 0) {
        showToast(
          `已发送人工留言，已唤醒 ${res.woken_members.map((m) => `@${m}`).join(" ")}`,
          "ok"
        );
      } else {
        showToast("已发布人工留言至共享留言板", "ok");
      }
    } catch (err: any) {
      showToast(err?.message || "发送留言失败", "error");
    } finally {
      setPosting(false);
    }
  };

  const handleControl = useCallback(
    async (action: SwarmBoardControlAction, targetMember?: string) => {
      if (!scopeId || readOnly) return;
      const key = `${action}:${targetMember || "board"}`;
      setBusyControlKey(key);
      try {
        const res = await api.controlSwarmBoard(scopeId, {
          action,
          ...(targetMember ? { target_member: targetMember } : {}),
        });
        if (res.board) {
          setSnapshot({ ...res.board, exists: true });
          onSnapshotChangeRef.current?.({ ...res.board, exists: true });
        } else {
          await fetchBoard(scopeId, true);
        }
        const actionLabel: Record<SwarmBoardControlAction, string> = {
          pause: `已暂停 @${targetMember}`,
          resume: `已恢复 @${targetMember}`,
          quarantine: `已隔离 @${targetMember}（禁止收发唤醒）`,
          unquarantine: `已解除 @${targetMember} 隔离`,
          prune: `已剪枝 @${targetMember}`,
          close_board: "已关闭蜂群留言板并收官",
          reopen_board: "已重开蜂群留言板",
        };
        showToast(actionLabel[action] || "操作已执行", "ok");
      } catch (err: any) {
        showToast(err?.message || "控制蜂群失败", "error");
      } finally {
        setBusyControlKey(null);
      }
    },
    [scopeId, readOnly, fetchBoard, showToast]
  );

  const handleQuickSpawn = async (e: React.FormEvent) => {
    e.preventDefault();
    const brief = spawnBrief.trim();
    if (!brief || spawning || readOnly) return;
    setSpawning(true);
    try {
      const res = await api.spawnSwarmBoard({
        title: spawnTitle.trim() || undefined,
        brief,
        parent_session_id: parentSessionId || undefined,
        profile_id: profileId || undefined,
        project_id: projectId || undefined,
        cwd: cwd || undefined,
      });
      setSpawnTitle("");
      setSpawnBrief("");
      if (res.board) {
        setSnapshot({ ...res.board, exists: true });
        onSnapshotChangeRef.current?.({ ...res.board, exists: true });
      }
      onScopeChange?.(res.scope_id);
      showToast(`已启动异构蜂群（${res.members_spawned} 名成员就绪）`, "ok");
    } catch (err: any) {
      showToast(err?.message || "启动蜂群留言板失败", "error");
    } finally {
      setSpawning(false);
    }
  };

  const boardExists = Boolean(scopeId && snapshot && snapshot.exists !== false);
  const members = snapshot?.members || [];
  const messages = snapshot?.messages || [];
  const policy = snapshot?.policy;
  const maxWakeups = policy?.max_wakeups_total ?? 24;
  const wakeupsUsed = snapshot?.wakeups_used ?? 0;
  const wakeupRatio = maxWakeups > 0 ? wakeupsUsed / maxWakeups : 0;
  const displayedElapsed =
    (snapshot?.elapsed_sec ?? 0) + (snapshot?.closed || readOnly ? 0 : tickOffset);

  const isHostedInSplitBar = Boolean(activeView);
  const showSwarmChrome = Boolean(
    replayHistoricalBoard ||
      isSwarmMode ||
      (!activeProfile && boardExists) ||
      activeProfile?.mode === "swarm_board"
  );

  const humanComposerEl = !readOnly && boardExists ? (
    <div className="ade-sb-composer" data-testid="swarm-board-composer">
      <div className="ade-sb-mention-bar" aria-label="快捷插入 @成员">
        <button
          type="button"
          className="ade-sb-quick-chip mono"
          disabled={snapshot?.closed}
          onClick={() => insertMention("coordinator")}
        >
          @coordinator
        </button>
        {members
          .filter((m) => m.state !== "pruned")
          .map((m) => {
            const sm = MEMBER_STATE_META[m.state] || MEMBER_STATE_META.waiting;
            return (
              <button
                key={m.member_name}
                type="button"
                className="ade-sb-quick-chip mono"
                data-testid={`swarm-quick-mention-${m.member_name}`}
                disabled={snapshot?.closed}
                title={`点击插入 @${m.member_name}（${sm.label}）`}
                onClick={() => insertMention(m.member_name)}
              >
                <span className={`ade-sb-dot ${sm.dot}`} aria-hidden="true" />
                <span>@{m.member_name}</span>
              </button>
            );
          })}
      </div>

      <div className="ade-sb-input-row">
        <textarea
          ref={inputRef}
          className="input ade-sb-input"
          rows={1}
          data-testid="swarm-board-input"
          disabled={posting || Boolean(snapshot?.closed)}
          placeholder={
            snapshot?.closed
              ? "留言板已关闭收官，点击上方「重开」可恢复协作…"
              : "输入指令或 @成员名 实时纠偏（Enter 发送，Shift+Enter 换行）…"
          }
          value={postDraft}
          onChange={(e) => setPostDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void handleSendHumanPost();
            }
          }}
        />
        <button
          type="button"
          className="btn btn-sm btn-primary ade-sb-send-btn"
          data-testid="swarm-board-send-btn"
          disabled={posting || Boolean(snapshot?.closed) || !postDraft.trim()}
          onClick={() => void handleSendHumanPost()}
        >
          {posting ? <Loader2 size={13} className="spin" /> : <Send size={13} />}
          <span>发送</span>
        </button>
      </div>
    </div>
  ) : null;

  return (
    <div
      className={`ade-sb-root ${readOnly ? "is-readonly" : ""}`}
      data-testid="swarm-board-pane"
    >
      {/* Standalone / ProgramsView L2 Replay: ONE single compact header + underline tabs */}
      {!isHostedInSplitBar && boardExists && (
        <header className="ade-sb-header">
          <div className="ade-sb-header-row">
            <div className="ade-sb-header-left">
              <h3 className="ade-sb-title" title={`${snapshot?.title || ""} (${scopeId})`}>
                {snapshot?.title || scopeId || "异构蜂群留言板"}
              </h3>
              {readOnly && <span className="ade-sb-subtle-tag">只读复盘</span>}
            </div>

            <div className="ade-sb-header-right" data-testid="swarm-board-telemetry">
              <span className="ade-sb-compact-stats mono">
                <span className={wakeupRatio >= 1 ? "is-danger" : wakeupRatio >= 0.8 ? "is-warn" : ""}>
                  {wakeupsUsed}/{maxWakeups}
                </span>
                <span className="ade-sb-meta-sep">·</span>
                <span>{formatDurationMMSS(displayedElapsed)}</span>
              </span>
              <span className="ade-sb-live-indicator">
                <span
                  className={`ade-sb-dot ${
                    snapshot?.closed ? "is-muted" : hasWorkingMember ? "is-working" : "is-ok"
                  }`}
                  aria-hidden="true"
                />
                <span>{snapshot?.closed ? pick("已关闭", "Closed") : pick("实时", "Live")}</span>
              </span>
              <button
                type="button"
                className="ade-sb-ghost-ico"
                data-testid="swarm-board-refresh-btn"
                title="刷新蜂群留言板"
                aria-label="刷新蜂群留言板"
                disabled={loading}
                onClick={() => scopeId && void fetchBoard(scopeId, false)}
              >
                <RefreshCw size={12.5} className={loading ? "spin" : ""} />
              </button>
              {!readOnly && (
                <button
                  type="button"
                  className="ade-sb-ghost-action"
                  data-testid="swarm-board-toggle-close-btn"
                  disabled={busyControlKey !== null}
                  onClick={() =>
                    void handleControl(snapshot?.closed ? "reopen_board" : "close_board")
                  }
                >
                  {snapshot?.closed ? <Unlock size={11.5} /> : <Lock size={11.5} />}
                  <span>{snapshot?.closed ? "重开" : "关闭"}</span>
                </button>
              )}
            </div>
          </div>

          <nav className="ade-sb-underline-tabs" role="tablist" aria-label="蜂群视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={effectiveView === "overview"}
              data-testid="swarm-replay-tab-overview"
              className={`ade-sb-underline-tab ${effectiveView === "overview" ? "active" : ""}`}
              onClick={() => setView("overview")}
            >
              <span>总视图</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveView === "graph"}
              data-testid="swarm-replay-tab-graph"
              className={`ade-sb-underline-tab ${effectiveView === "graph" ? "active" : ""}`}
              onClick={() => setView("graph")}
            >
              <span>蜂巢图谱</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveView === "board"}
              data-testid="swarm-replay-tab-board"
              className={`ade-sb-underline-tab ${effectiveView === "board" ? "active" : ""}`}
              onClick={() => setView("board")}
            >
              <span>留言板</span>
              <span className="ade-sb-utab-count mono">{messages.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveView === "roster"}
              data-testid="swarm-replay-tab-roster"
              className={`ade-sb-underline-tab ${effectiveView === "roster" ? "active" : ""}`}
              onClick={() => setView("roster")}
            >
              <span>成员</span>
              <span className="ade-sb-utab-count mono">{members.length}</span>
            </button>
          </nav>
        </header>
      )}

      {/* Multi-board switcher strip ONLY when hosted AND in swarm/replay mode AND >1 board exists */}
      {isHostedInSplitBar && showSwarmChrome && boardExists && !readOnly && boards.length > 1 && onScopeChange && (
        <div className="ade-sb-multi-bar">
          <span className="ade-sb-multi-label">当前蜂群</span>
          <SelectPopover
            size="xs"
            value={scopeId || ""}
            options={boardOptions}
            minMenuWidth={220}
            maxMenuWidth={320}
            ariaLabel="切换当前蜂群留言板"
            testId="swarm-board-scope-select"
            onChange={(val) => onScopeChange(val)}
          />
        </div>
      )}

      {/* Main Content Area */}
      {effectiveView === "overview" ? (
        <SwarmOverviewPanel
          profile={activeProfile}
          snapshot={boardExists ? snapshot : null}
          historicalReplay={replayHistoricalBoard}
          hasHistoricalBoard={boardExists || boards.length > 0}
          historicalBoardTitle={snapshot?.title || boards[0]?.title || scopeId || undefined}
          historicalBoardMessageCount={
            snapshot?.total_messages ??
            snapshot?.messages?.length ??
            boards[0]?.message_count ??
            0
          }
          onOpenHistoricalReplay={onOpenHistoricalReplay}
          onExitHistoricalReplay={onExitHistoricalReplay}
          delegations={delegations}
          bgTasks={bgTasks}
          readOnly={readOnly}
          onJumpToView={(v) => setView(v)}
          onOpenSubSession={onOpenSubSession}
          quickSpawnSlot={
            !readOnly && !boardExists && activeProfile?.mode === "swarm_board" ? (
              <div className="ade-sb-launch-inline" data-testid="swarm-board-empty-launch">
                <form className="ade-sb-launch-card" onSubmit={(e) => void handleQuickSpawn(e)}>
                  <div className="ade-sb-launch-head">
                    <span className="ade-sb-launch-bee-badge" aria-hidden="true">
                      <SwarmBeeSprite variant="queen" tone="amber" size={34} />
                    </span>
                    <div>
                      <h3 className="ade-sb-launch-title">启动异构蜂群协作</h3>
                      <p className="ade-sb-launch-desc">
                        按当前编排预设拉起跨引擎并行施工成员与独立只读验收，通过共享留言板与{" "}
                        <code className="ade-sb-inline-code mono">@成员名</code>{" "}
                        休眠唤醒协作，写角色自动隔离 Worktree。
                      </p>
                    </div>
                  </div>
                  <div className="ade-sb-launch-fields">
                    <label className="ade-sb-field">
                      <span className="ade-sb-field-label">蜂群主题（可选）</span>
                      <input
                        className="input"
                        data-testid="swarm-board-spawn-title"
                        placeholder="例如：前后端接口联调与独立验收"
                        value={spawnTitle}
                        onChange={(e) => setSpawnTitle(e.target.value)}
                      />
                    </label>
                    <label className="ade-sb-field">
                      <span className="ade-sb-field-label">初始协作简报（Brief）</span>
                      <textarea
                        className="input ade-sb-launch-textarea"
                        rows={3}
                        data-testid="swarm-board-spawn-brief"
                        placeholder="描述本次并行施工目标与验收口径，可使用 @backend / @frontend / @verifier 指定初始分工…"
                        value={spawnBrief}
                        onChange={(e) => setSpawnBrief(e.target.value)}
                      />
                    </label>
                  </div>
                  <div className="ade-sb-launch-foot">
                    <span className="ade-sb-launch-meta mono">预设：{profileId || "当前默认"}</span>
                    <button
                      type="submit"
                      className="btn btn-sm btn-primary"
                      data-testid="swarm-board-spawn-btn"
                      disabled={spawning || !spawnBrief.trim()}
                    >
                      {spawning ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
                      <span>{spawning ? "正在建组…" : "启动蜂群协作"}</span>
                    </button>
                  </div>
                </form>
              </div>
            ) : undefined
          }
        />
      ) : loading && !snapshot ? (
        <div className="ade-sb-empty-state">
          <Loader2 size={16} className="spin" aria-hidden="true" />
          <span>正在加载蜂群留言板…</span>
        </div>
      ) : errText && !snapshot ? (
        <div className="ade-sb-empty-state is-error">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{errText}</span>
        </div>
      ) : !boardExists ? (
        readOnly ? (
          <div className="ade-sb-empty-state">
            <span>未找到对应的蜂群留言板复盘记录{scopeId ? `（${scopeId}）` : ""}。</span>
          </div>
        ) : (
          <div className="ade-sb-launch-wrap" data-testid="swarm-board-empty-launch">
            <form className="ade-sb-launch-card" onSubmit={(e) => void handleQuickSpawn(e)}>
              <div className="ade-sb-launch-head">
                <span className="ade-sb-launch-bee-badge" aria-hidden="true">
                  <SwarmBeeSprite variant="queen" tone="amber" size={34} />
                </span>
                <div>
                  <h3 className="ade-sb-launch-title">启动异构蜂群协作</h3>
                  <p className="ade-sb-launch-desc">
                    按当前编排预设拉起跨引擎并行施工成员与独立只读验收，通过共享留言板与{" "}
                    <code className="ade-sb-inline-code mono">@成员名</code>{" "}
                    休眠唤醒协作，写角色自动隔离 Worktree。
                  </p>
                </div>
              </div>

              <div className="ade-sb-launch-fields">
                <label className="ade-sb-field">
                  <span className="ade-sb-field-label">蜂群主题（可选）</span>
                  <input
                    className="input"
                    data-testid="swarm-board-spawn-title"
                    placeholder="例如：前后端接口联调与独立验收"
                    value={spawnTitle}
                    onChange={(e) => setSpawnTitle(e.target.value)}
                  />
                </label>
                <label className="ade-sb-field">
                  <span className="ade-sb-field-label">初始协作简报（Brief）</span>
                  <textarea
                    className="input ade-sb-launch-textarea"
                    rows={3}
                    data-testid="swarm-board-spawn-brief"
                    placeholder="描述本次并行施工目标与验收口径，可使用 @backend / @frontend / @verifier 指定初始分工…"
                    value={spawnBrief}
                    onChange={(e) => setSpawnBrief(e.target.value)}
                  />
                </label>
              </div>

              <div className="ade-sb-launch-foot">
                <span className="ade-sb-launch-meta mono">预设：{profileId || "当前默认"}</span>
                <button
                  type="submit"
                  className="btn btn-sm btn-primary"
                  data-testid="swarm-board-spawn-btn"
                  disabled={spawning || !spawnBrief.trim()}
                >
                  {spawning ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
                  <span>{spawning ? "正在建组…" : "启动蜂群协作"}</span>
                </button>
              </div>
            </form>
          </div>
        )
      ) : effectiveView === "graph" ? (
        <SwarmGraphView
          snapshot={snapshot!}
          activeProfile={activeProfile}
          readOnly={readOnly}
          busyControlKey={busyControlKey}
          focusSeqRequest={focusSeqRequest}
          onClearFocusSeqRequest={() => setFocusSeqRequest(null)}
          onMentionMember={readOnly ? undefined : insertMention}
          onControlMember={
            readOnly ? undefined : (act, target) => void handleControl(act, target)
          }
          onOpenSubSession={onOpenSubSession}
          composerSlot={humanComposerEl}
        />
      ) : effectiveView === "board" ? (
        <div
          className="ade-sb-panel"
          role="tabpanel"
          aria-label="共享留言板消息流"
          data-testid="swarm-board-panel-messages"
        >
          <div
            ref={streamRef}
            className="ade-sb-stream"
            onScroll={(e) => {
              const el = e.currentTarget;
              autoFollowRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 36;
            }}
          >
            {messages.length === 0 ? (
              <div className="ade-sb-empty-state">
                <span>留言板暂无消息，发布初始简报或手动 @成员名 即可唤醒协作。</span>
              </div>
            ) : (
              messages.map((msg: SwarmBoardMessage) => {
                const memEntry = memberIndexMap.get(msg.author);
                const isSystem = msg.kind === "system" || msg.author === "system";
                const isHuman = msg.kind === "human" || msg.author === "human";
                const targets =
                  msg.mentions && msg.mentions.length > 0
                    ? msg.mentions
                    : extractBoardMentions(msg.body || "");
                return (
                  <article
                    key={msg.msg_id || msg.seq}
                    className={`ade-sb-msg-card ${
                      isSystem ? "is-system" : isHuman ? "is-human" : ""
                    }`}
                    data-testid={`swarm-board-msg-${msg.seq}`}
                  >
                    <header className="ade-sb-msg-head">
                      <div className="ade-sb-msg-route">
                        {isSystem ? (
                          <AlertTriangle size={13} className="ade-sb-author-ico is-warn" aria-hidden="true" />
                        ) : isHuman ? (
                          <User size={13} className="ade-sb-author-ico is-accent" aria-hidden="true" />
                        ) : memEntry ? (
                          <SwarmBeeSprite
                            variant="worker"
                            tone={getMemberBeeTone(
                              memEntry.member.member_name,
                              memEntry.member.role,
                              memEntry.idx
                            )}
                            role={memEntry.member.role}
                            name={memEntry.member.member_name}
                            size={20}
                          />
                        ) : (
                          <SwarmBeeSprite variant="queen" tone="amber" size={20} />
                        )}
                        <strong className="ade-sb-author-name" title={msg.author}>
                          {authorDisplay(msg.author)}
                        </strong>
                        {targets.length > 0 && (
                          <>
                            <span className="ade-sb-focus-arrow" aria-hidden="true">
                              →
                            </span>
                            <span
                              className="ade-sb-route-targets mono"
                              title={targets.map((t) => `@${t}`).join(" ")}
                            >
                              {targets.map((t) => `@${t}`).join(" ")}
                            </span>
                          </>
                        )}
                        {(isSystem || isHuman || msg.kind === "verdict" || msg.kind === "brief") && (
                          <span className={`ade-sb-kind-tag is-${msg.kind}`}>
                            {isSystem
                              ? "熔断"
                              : isHuman
                                ? "人工"
                                : msg.kind === "verdict"
                                  ? "验收"
                                  : "简报"}
                          </span>
                        )}
                      </div>

                      <div className="ade-sb-msg-head-right">
                        <button
                          type="button"
                          className="ade-sb-seq-jump"
                          data-testid={`swarm-msg-locate-${msg.seq}`}
                          title="在蜂巢图谱中定位此消息"
                          onClick={() => {
                            setFocusSeqRequest(msg.seq);
                            setView("graph");
                          }}
                        >
                          <Compass size={11} aria-hidden="true" />
                          <span className="mono">#{msg.seq}</span>
                        </button>
                        <time className="ade-sb-msg-time mono" dateTime={msg.created_at}>
                          {formatMessageTime(msg.created_at)}
                        </time>
                      </div>
                    </header>

                    <div className="ade-sb-msg-body">
                      <SwarmMarkdownBody
                        body={msg.body || ""}
                        onClickSeqRef={(seqNum) => {
                          setFocusSeqRequest(seqNum);
                          setView("graph");
                        }}
                      />
                    </div>

                    {msg.artifacts && msg.artifacts.length > 0 && (
                      <footer className="ade-sb-msg-foot">
                        <span className="ade-sb-foot-label">产物</span>
                        {msg.artifacts.map((art, i) => (
                          <span key={`${art}-${i}`} className="ade-sb-foot-chip mono" title={art}>
                            {art}
                          </span>
                        ))}
                      </footer>
                    )}
                  </article>
                );
              })
            )}
          </div>

          {humanComposerEl}
        </div>
      ) : (
        <div
          className="ade-sb-panel"
          role="tabpanel"
          aria-label="蜂群成员名册与控制"
          data-testid="swarm-board-panel-roster"
        >
          <div className="ade-sb-roster-list">
            {members.length === 0 ? (
              <div className="ade-sb-empty-state">当前留言板暂无已登记成员。</div>
            ) : (
              members.map((m, idx) => {
                const sm = MEMBER_STATE_META[m.state] || MEMBER_STATE_META.waiting;
                const isWritable = m.supervision_mode === "dev";
                const isPaused = m.state === "paused";
                const isQuarantined = m.state === "quarantined";
                const isTerminal = m.state === "pruned" || m.state === "done";
                const maxMemberWake = policy?.max_wakeups_per_member ?? 6;
                const beeTone = getMemberBeeTone(m.member_name, m.role, idx);
                const modelShort = formatModelChipLabel(m.model);
                const providerModelText = [m.provider_id, modelShort].filter(Boolean).join(" · ");

                return (
                  <article
                    key={m.member_name}
                    className={`ade-sb-member-card ${isQuarantined ? "is-quarantined" : ""} ${
                      m.state === "pruned" ? "is-pruned" : ""
                    }`}
                    data-testid={`swarm-board-member-${m.member_name}`}
                  >
                    <div className="ade-sb-member-head">
                      <div className="ade-sb-member-id">
                        <span className="ade-sb-member-bee" aria-hidden="true">
                          <SwarmBeeSprite
                            variant="worker"
                            tone={beeTone}
                            role={m.role}
                            name={m.member_name}
                            size={24}
                          />
                        </span>
                        <div className="ade-sb-member-titles">
                          <div className="ade-sb-member-name-row">
                            <span className="ade-sb-member-name mono" title={`@${m.member_name}`}>
                              @{m.member_name}
                            </span>
                            <span className="ade-sb-member-status-inline">
                              <span className={`ade-sb-dot ${sm.dot}`} aria-hidden="true" />
                              <span>{sm.label}</span>
                            </span>
                          </div>
                          {/* Single nowrap editorial metadata line: avatar + truncated engine/model + non-shrinking perm */}
                          <div className="ade-sb-member-meta-line">
                            <HarnessAvatar providerId={m.provider_id} size={11.5} />
                            <span
                              className="ade-sb-member-meta-text mono"
                              title={`${m.role ? `${m.role} · ` : ""}${m.provider_id}${
                                m.model ? ` · ${m.model}` : ""
                              } · ${isWritable ? "可写 dev" : "只读 triage"}`}
                            >
                              {providerModelText}
                            </span>
                            <span
                              className={`ade-sb-member-perm ${isWritable ? "is-writable" : "is-readonly"}`}
                            >
                              {isWritable ? "可写" : "只读"}
                            </span>
                          </div>
                          {m.worktree_branch && (
                            <div className="ade-sb-member-branch-row">
                              <span
                                className="ade-sb-branch-inline mono"
                                title={m.worktree_path || m.worktree_branch}
                              >
                                <GitBranch size={10.5} aria-hidden="true" />
                                <span className="ade-sb-branch-inline-text">{m.worktree_branch}</span>
                              </span>
                            </div>
                          )}
                        </div>
                      </div>
                      <span
                        className="ade-sb-member-wake mono"
                        title={`唤醒次数 ${m.wakeup_count} / 上限 ${maxMemberWake}`}
                      >
                        {m.wakeup_count}/{maxMemberWake}
                      </span>
                    </div>

                    {m.last_summary && (
                      <p className="ade-sb-member-summary" title={m.last_summary}>
                        {m.last_summary}
                      </p>
                    )}

                    {(!readOnly || (m.sub_session_id && onOpenSubSession)) && (
                      <div className="ade-sb-member-actions">
                        {!readOnly && !snapshot?.closed && !isTerminal && (
                          <button
                            type="button"
                            className="ade-sb-ctrl-btn"
                            onClick={() => {
                              setView("board");
                              insertMention(m.member_name);
                            }}
                          >
                            <MessageSquarePlus size={11} />
                            <span>@它</span>
                          </button>
                        )}
                        {!readOnly && !isTerminal && (
                          <>
                            <button
                              type="button"
                              className="ade-sb-ctrl-btn"
                              data-testid={`swarm-member-pause-${m.member_name}`}
                              disabled={busyControlKey !== null}
                              onClick={() =>
                                void handleControl(isPaused ? "resume" : "pause", m.member_name)
                              }
                            >
                              {isPaused ? <Play size={11} /> : <Pause size={11} />}
                              <span>{isPaused ? "恢复" : "暂停"}</span>
                            </button>
                            <button
                              type="button"
                              className={`ade-sb-ctrl-btn ${isQuarantined ? "" : "is-warn-hover"}`}
                              data-testid={`swarm-member-quarantine-${m.member_name}`}
                              disabled={busyControlKey !== null}
                              onClick={() =>
                                void handleControl(
                                  isQuarantined ? "unquarantine" : "quarantine",
                                  m.member_name
                                )
                              }
                            >
                              <ShieldAlert size={11} />
                              <span>{isQuarantined ? "解除隔离" : "隔离"}</span>
                            </button>
                            <button
                              type="button"
                              className="ade-sb-ctrl-btn is-danger-hover"
                              data-testid={`swarm-member-prune-${m.member_name}`}
                              disabled={busyControlKey !== null}
                              onClick={() => void handleControl("prune", m.member_name)}
                            >
                              <Trash2 size={11} />
                              <span>剪枝</span>
                            </button>
                          </>
                        )}
                        {m.sub_session_id && onOpenSubSession && (
                          <button
                            type="button"
                            className="ade-sb-ctrl-btn ade-sb-ctrl-right"
                            onClick={() => onOpenSubSession(m.sub_session_id)}
                          >
                            <ArrowUpRight size={11} />
                            <span>子会话</span>
                          </button>
                        )}
                      </div>
                    )}
                  </article>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
};
