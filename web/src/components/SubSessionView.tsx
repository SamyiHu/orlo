import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowLeft,
  Check,
  ChevronRight,
  Copy,
  FileText,
  Loader2,
  MessageSquare,
  Square,
  XCircle,
} from "lucide-react";
import { api, appendAuthToken } from "../api/client";
import type { DelegationItem, SupervisorMessage, SupervisorSessionDetail } from "../types";
import { eventsToMessages, mergeSupervisorMessage, rawEventToMessage } from "../utils/supervisorEvents";
import { groupMessagesForRender } from "../utils/messageGrouping";
import type { TraceDisplayMode } from "../utils/uiPrefs";
import { AgentMarkdown } from "./AgentMarkdown";
import { SelectPopover } from "./SelectPopover";
import { TurnTraceGroup } from "./TurnTraceGroup";

export interface SubSessionViewProps {
  parentSessionId: string | null;
  parentTitle: string;
  subSessionId: string;
  delegation: DelegationItem | null;
  siblings: DelegationItem[];
  traceDisplayMode: TraceDisplayMode;
  onBack: () => void;
  onSelectSibling: (subSessionId: string) => void;
  onStopDelegation: (dlg: DelegationItem) => Promise<void>;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

function splitRoleInstruction(rawText: string): { instruction: string; task: string } {
  const clean = String(rawText || "").trim();
  const match = clean.match(/^\[角色\/分组指令\]\s*([\s\S]*?)\s*\[任务\]\s*([\s\S]*)$/);
  if (!match) {
    return { instruction: "", task: clean };
  }
  return {
    instruction: match[1].trim(),
    task: match[2].trim(),
  };
}

function formatStatusLabel(status: string): string {
  const s = String(status || "").toLowerCase();
  if (s === "running") return "运行中";
  if (s === "completed" || s === "ready" || s === "succeeded" || s === "done") return "已完成";
  if (s === "failed" || s === "error") return "已失败";
  if (s === "stopped" || s === "cancelled" || s === "canceled") return "已停止";
  return status || "已完成";
}

function extractModelFromDetail(
  detail: SupervisorSessionDetail | null,
  delegation: DelegationItem | null
): string {
  if (delegation?.model && delegation.model.trim()) return delegation.model.trim();
  const sess = ((detail as any)?.session || detail) as any;
  const opts = Array.isArray(sess?.config_options) ? sess.config_options : [];
  const modelOpt = opts.find((o: any) => o?.id === "model" || o?.category === "model");
  if (modelOpt) {
    const cur = String(modelOpt.currentValue || modelOpt.value || "").trim();
    const list = Array.isArray(modelOpt.options) ? modelOpt.options : [];
    const hit = list.find((c: any) => String(c?.value || "") === cur);
    if (hit?.name) return String(hit.name).trim();
    if (cur) return cur;
  }
  const pid = delegation?.provider_id || sess?.provider_id || "subagent";
  return String(pid).replace(/-acp$/i, "");
}

function formatElapsed(delegation: DelegationItem | null, nowMs: number): string {
  if (!delegation) return "";
  if (typeof delegation.duration_ms === "number" && delegation.duration_ms > 0 && delegation.status !== "running") {
    const sec = Math.max(1, Math.round(delegation.duration_ms / 1000));
    if (sec < 60) return `${sec}s`;
    return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  }
  const startMs =
    delegation.started_at_ms > 0 ? delegation.started_at_ms : Date.parse(delegation.started_at || "");
  if (!startMs || !Number.isFinite(startMs)) return "";
  const endMs = delegation.finished_at ? Date.parse(delegation.finished_at) : nowMs;
  const sec = Math.max(0, Math.floor(((Number.isFinite(endMs) ? endMs : nowMs) - startMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${mins}m ${rem}s`;
}

export const SubSessionView: React.FC<SubSessionViewProps> = ({
  parentSessionId,
  parentTitle,
  subSessionId,
  delegation,
  siblings,
  traceDisplayMode,
  onBack,
  onSelectSibling,
  onStopDelegation,
  showToast,
}) => {
  const [detail, setDetail] = useState<SupervisorSessionDetail | null>(null);
  const [messages, setMessages] = useState<SupervisorMessage[]>([]);
  const [liveThought, setLiveThought] = useState("");
  const [liveMessage, setLiveMessage] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState("");
  const [viewMode, setViewMode] = useState<"chat" | "raw">("chat");
  const [instructionOpen, setInstructionOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [autoFollow, setAutoFollow] = useState(true);
  const [copiedRaw, setCopiedRaw] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const sessionObj = ((detail as any)?.session || detail) as Partial<SupervisorSessionDetail> | null;
  const isLive = Boolean((sessionObj as any)?.is_live ?? sessionObj?.live);
  const sessionStatus = String(sessionObj?.status || "").toUpperCase();
  const isRunning = delegation?.status === "running" || sessionStatus === "RUNNING";
  const resolvedStatus = isRunning
    ? "running"
    : delegation?.status || (sessionStatus === "ERROR" ? "failed" : "completed");
  const modelLabel = useMemo(() => extractModelFromDetail(detail, delegation), [detail, delegation]);
  const roleLabel = delegation?.role || "子委派";
  const elapsed = formatElapsed(delegation, nowMs);

  // Initial snapshot load
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadErr("");
    setDetail(null);
    setMessages([]);
    setLiveThought("");
    setLiveMessage("");
    setInstructionOpen(false);
    setAutoFollow(true);
    void api
      .getSession(subSessionId)
      .then((res) => {
        if (cancelled) return;
        const sess = (res as any)?.session || res;
        setDetail({ ...res, ...sess, live: Boolean(sess?.is_live ?? sess?.live) });
        const initialMsgs = Array.isArray(res?.events)
          ? eventsToMessages(res.events)
          : Array.isArray(res?.messages)
            ? res.messages
            : [];
        setMessages(initialMsgs);
        setLiveThought(typeof (res as any)?.live_thought === "string" ? (res as any).live_thought : "");
        setLiveMessage(typeof (res as any)?.live_message === "string" ? (res as any).live_message : "");
        setLoadErr("");
      })
      .catch((err: any) => {
        if (cancelled) return;
        setLoadErr(err?.message || "读取子会话失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [subSessionId]);

  // Open SSE stream strictly while live or actively running (avoids 404 console errors on closed history)
  const shouldStream = Boolean(subSessionId && (isRunning || isLive));
  useEffect(() => {
    if (!shouldStream) return;
    let disposed = false;
    const es = new EventSource(
      appendAuthToken(`/api/supervisor/sessions/${encodeURIComponent(subSessionId)}/stream`)
    );
    es.onmessage = (ev) => {
      if (disposed) return;
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "snapshot") {
          const s = msg.session || msg;
          setDetail((prev) => ({ ...(prev || {}), ...s, live: Boolean(s.is_live ?? s.live) }));
          const initMsgs = Array.isArray(msg.events)
            ? eventsToMessages(msg.events)
            : Array.isArray(msg.messages)
              ? msg.messages
              : [];
          setMessages(initMsgs);
          setLiveThought(typeof msg.live_thought === "string" ? msg.live_thought : "");
          setLiveMessage(typeof msg.live_message === "string" ? msg.live_message : "");
          return;
        }
        if (msg.type === "delta" && msg.text) {
          const chunk = String(msg.text);
          if (msg.channel === "thought") {
            setLiveThought((p) => p + chunk);
          } else {
            setLiveMessage((p) => p + chunk);
          }
          return;
        }
        if (msg.type === "status" && msg.status) {
          const nextSt = String(msg.status);
          setDetail((prev) => (prev ? { ...prev, status: nextSt, live: nextSt !== "CLOSED" } : prev));
          if (nextSt !== "RUNNING") {
            setLiveThought("");
            setLiveMessage("");
          }
          return;
        }
        if (msg.type === "usage" && msg.usage) {
          setDetail((prev) => (prev ? { ...prev, usage: msg.usage } : prev));
          return;
        }
        if (msg.type === "event" && msg.event) {
          const parsed = rawEventToMessage(msg.event);
          if (msg.event.kind === "assistant_message") setLiveMessage("");
          if (msg.event.kind === "thought") setLiveThought("");
          if (parsed && (parsed.kind === "turn_cancelled" || parsed.content || parsed.toolCall)) {
            setMessages((prev) => mergeSupervisorMessage(prev, parsed));
          }
        }
      } catch {
        // ignore malformed frame
      }
    };
    es.onerror = () => {
      if (!disposed) {
        es.close();
      }
    };
    return () => {
      disposed = true;
      es.close();
    };
  }, [subSessionId, shouldStream]);

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isRunning]);

  const groupedBlocks = useMemo(
    () =>
      groupMessagesForRender(
        messages,
        delegation?.provider_id || sessionObj?.provider_id || "subagent",
        traceDisplayMode
      ),
    [messages, delegation?.provider_id, sessionObj?.provider_id, traceDisplayMode]
  );

  const rawLines = useMemo(() => {
    const out: string[] = [];
    for (const m of messages) {
      if (m.role === "user") {
        const txt = String(m.content || "").trim();
        if (txt) {
          for (const ln of txt.split(/\r?\n/)) out.push(`[任务] ${ln}`);
        }
      } else if (m.role === "thought" || m.kind === "thought") {
        const txt = String(m.content || "").trim();
        if (txt) out.push(`[思考] ${txt.replace(/\r?\n/g, " ")}`);
      } else if (m.role === "tool" || m.kind === "tool_call") {
        const title = String(m.toolCall?.title || m.content || "tool");
        const st = String(m.toolCall?.status || "");
        out.push(st ? `[工具] ${title} (${st})` : `[工具] ${title}`);
      } else if (m.role === "assistant") {
        const txt = String(m.content || "").trim();
        if (txt) {
          for (const ln of txt.split(/\r?\n/)) out.push(`[输出] ${ln}`);
        }
      }
    }
    return out;
  }, [messages]);

  useEffect(() => {
    if (!autoFollow) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [groupedBlocks.length, liveThought, liveMessage, rawLines.length, autoFollow, viewMode]);

  const handleStop = useCallback(async () => {
    if (stopping) return;
    setStopping(true);
    try {
      if (delegation) {
        await onStopDelegation(delegation);
      } else {
        await api.stopDelegation(subSessionId, subSessionId);
      }
      showToast("已发送停止指令到子会话", "info");
    } catch (err: any) {
      showToast(err?.message || "停止子会话失败", "error");
    } finally {
      setStopping(false);
    }
  }, [stopping, delegation, onStopDelegation, subSessionId, showToast]);

  const handleCopyRaw = useCallback(() => {
    if (rawLines.length === 0) return;
    void navigator.clipboard?.writeText(rawLines.join("\n")).then(() => {
      setCopiedRaw(true);
      window.setTimeout(() => setCopiedRaw(false), 1200);
    });
  }, [rawLines]);

  const usageUsed =
    typeof sessionObj?.usage?.used === "number" && sessionObj.usage.used > 0
      ? `${Math.round(sessionObj.usage.used / 1000)}K`
      : typeof delegation?.usage?.used === "number" && delegation.usage.used > 0
        ? `${Math.round(delegation.usage.used / 1000)}K`
        : null;
  const cachePctRaw =
    sessionObj?.usage?.last_step_cache_hit_pct ??
    sessionObj?.usage?.cache_hit_pct ??
    delegation?.usage?.last_step_cache_hit_pct ??
    delegation?.usage?.cache_hit_pct;
  const cachePct = typeof cachePctRaw === "number" ? `${Math.round(cachePctRaw)}%` : null;

  const siblingOptions = useMemo(
    () =>
      siblings
        .filter((s) => Boolean(s.sub_session_id))
        .map((s) => ({
          value: s.sub_session_id as string,
          label: `${s.role || "specialist"} · ${s.model || s.provider_id.replace(/-acp$/i, "")}`,
          subtitle: `${formatStatusLabel(s.status)}${s.current_activity ? ` · ${s.current_activity}` : ""}`,
        })),
    [siblings]
  );

  return (
    <div className="ade-subsession-view" data-testid="subsession-view">
      <header className="ade-header ade-subsession-header">
        <div className="ade-header-left ade-subsession-header-left">
          <button
            type="button"
            className="btn btn-xs btn-ghost ade-subsession-back"
            data-testid="subsession-back-btn"
            title={`返回主会话「${parentTitle || parentSessionId || "主会话"}」(Esc)`}
            onClick={onBack}
          >
            <ArrowLeft size={13.5} aria-hidden="true" />
            <span>返回主会话</span>
          </button>
          <span className="ade-subsession-slash" aria-hidden="true">/</span>
          <span className="ade-subsession-role">{roleLabel}</span>
          <span className="ade-dlg-model-badge mono" title={`${delegation?.provider_id || ""} / ${modelLabel}`}>
            {modelLabel}
          </span>
          <span
            className={`ade-subsession-status-pill mono ${
              isRunning ? "is-running" : resolvedStatus === "failed" || resolvedStatus === "stopped" ? "is-fail" : ""
            }`}
          >
            {isRunning ? (
              <Loader2 size={10} className="spin" aria-hidden="true" />
            ) : resolvedStatus === "failed" || resolvedStatus === "stopped" ? (
              <XCircle size={10} aria-hidden="true" />
            ) : (
              <Check size={10} aria-hidden="true" />
            )}
            <span>
              {formatStatusLabel(resolvedStatus)}
              {elapsed ? ` · ${elapsed}` : ""}
            </span>
          </span>
        </div>

        <div className="ade-header-right ade-subsession-header-right">
          {siblingOptions.length > 1 && (
            <SelectPopover
              size="xs"
              preferDirection="down"
              minMenuWidth={240}
              maxMenuWidth={340}
              ariaLabel="切换同批委派子会话"
              value={subSessionId}
              options={siblingOptions}
              onChange={(val) => {
                if (val && val !== subSessionId) onSelectSibling(val);
              }}
            />
          )}

          {(usageUsed || cachePct) && (
            <span className="ade-subsession-telemetry mono">
              {usageUsed ? `上下文 ${usageUsed}` : ""}
              {usageUsed && cachePct ? " · " : ""}
              {cachePct ? `缓存 ${cachePct}` : ""}
            </span>
          )}

          <button
            type="button"
            className={`btn btn-xs btn-ghost ade-subsession-mode-btn ${viewMode === "raw" ? "ade-header-toggle-active" : ""}`}
            data-testid="subsession-view-mode-btn"
            title={viewMode === "chat" ? "切换到原始日志视图" : "返回对话消息视图"}
            onClick={() => setViewMode((m) => (m === "chat" ? "raw" : "chat"))}
          >
            {viewMode === "chat" ? <FileText size={12.5} /> : <MessageSquare size={12.5} />}
            <span>{viewMode === "chat" ? "日志" : "对话"}</span>
          </button>

          {isRunning && (
            <button
              type="button"
              className="btn btn-xs btn-danger-tinted ade-subsession-stop-btn"
              data-testid="subsession-stop-btn"
              disabled={stopping}
              onClick={() => void handleStop()}
            >
              {stopping ? (
                <Loader2 size={11} className="spin" />
              ) : (
                <Square size={9} fill="currentColor" />
              )}
              <span>停止</span>
            </button>
          )}
        </div>
      </header>

      <div className="ade-chat-stage-wrap ade-subsession-stage">
        <div
          ref={scrollRef}
          className="ade-chat-scroll ade-subsession-scroll"
          onScroll={(e) => {
            const el = e.currentTarget;
            const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 64;
            if (!nearBottom && autoFollow) setAutoFollow(false);
            else if (nearBottom && !autoFollow) setAutoFollow(true);
          }}
        >
          {viewMode === "raw" ? (
            <div className="ade-chat-column ade-subsession-raw-wrap">
              <div className="ade-subsession-raw-toolbar">
                <span className="ade-subsession-raw-title mono">
                  子会话原始日志 · {rawLines.length} 行
                </span>
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  onClick={handleCopyRaw}
                  disabled={rawLines.length === 0}
                >
                  {copiedRaw ? <Check size={11} /> : <Copy size={11} />}
                  <span>{copiedRaw ? "已复制" : "复制"}</span>
                </button>
              </div>
              <pre className="ade-subsession-raw mono" tabIndex={0} role="region" aria-label="子会话原始日志">
                {rawLines.length > 0 ? rawLines.join("\n") : loading ? "正在读取子会话日志…" : "（暂无日志记录）"}
              </pre>
            </div>
          ) : (
            <div className="ade-chat-column">
              {loading && groupedBlocks.length === 0 ? (
                <div className="ade-chat-empty">
                  <Loader2 size={16} className="spin" style={{ color: "var(--accent)" }} />
                  <div>正在加载子会话消息…</div>
                </div>
              ) : loadErr ? (
                <div className="agent-error-card">
                  <div style={{ fontWeight: 600, color: "var(--danger)" }}>读取子会话失败</div>
                  <div className="mono" style={{ fontSize: 12, color: "var(--text-muted)" }}>{loadErr}</div>
                </div>
              ) : groupedBlocks.length === 0 && !isRunning ? (
                <div className="ade-chat-empty">
                  <div>该委派子会话暂无消息记录。</div>
                </div>
              ) : (
                groupedBlocks.map((block, bIdx) => {
                  if (block.type === "user") {
                    const parsed = splitRoleInstruction(block.msg.content || "");
                    return (
                      <div key={`sub-u-${block.origIdx}`} className="ade-msg-row user ade-subsession-user-row">
                        {parsed.instruction && (
                          <div className="ade-subsession-inst-wrap">
                            <button
                              type="button"
                              className="ade-subsession-inst-toggle"
                              aria-expanded={instructionOpen}
                              onClick={() => setInstructionOpen((v) => !v)}
                            >
                              <ChevronRight
                                size={11}
                                className={instructionOpen ? "is-open" : ""}
                                aria-hidden="true"
                              />
                              <span>角色指令</span>
                            </button>
                            {instructionOpen && (
                              <pre className="ade-subsession-inst-body mono">{parsed.instruction}</pre>
                            )}
                          </div>
                        )}
                        <div className="ade-msg-user">
                          <div className="ade-msg-user-text">{parsed.task || block.msg.content}</div>
                        </div>
                      </div>
                    );
                  }
                  if (block.type === "trace") {
                    const isTail = isRunning && bIdx === groupedBlocks.length - 1;
                    return (
                      <TurnTraceGroup
                        key={block.id}
                        items={block.items}
                        startTs={block.startTs}
                        endTs={block.endTs}
                        isLive={isTail}
                        isContinuation={Boolean(block.isTurnContinuation)}
                        unified={block.unified}
                        segments={block.segments}
                        hasFinalReply={block.hasFinalReply}
                        wasCancelled={block.wasCancelled}
                        liveThought={isTail ? liveThought : ""}
                        providerLabel={block.providerId || delegation?.provider_id || "subagent"}
                      />
                    );
                  }
                  if (block.type === "assistant") {
                    return (
                      <div key={`sub-a-${block.origIdx}`} className="ade-msg-row assistant">
                        <div className="ade-msg-assistant-body">
                          <AgentMarkdown content={block.msg.content} />
                        </div>
                      </div>
                    );
                  }
                  if (block.type === "error") {
                    return (
                      <div key={`sub-e-${block.origIdx}`} className="agent-error-card">
                        <div className="mono" style={{ fontSize: 12, color: "var(--danger)" }}>
                          {block.msg.content}
                        </div>
                      </div>
                    );
                  }
                  return null;
                })
              )}

              {isRunning && liveThought && groupedBlocks[groupedBlocks.length - 1]?.type !== "trace" && (
                <TurnTraceGroup
                  items={[]}
                  isLive
                  unified={traceDisplayMode === "unified"}
                  liveThought={liveThought}
                  providerLabel={delegation?.provider_id || "subagent"}
                />
              )}

              {isRunning && liveMessage && (
                <div className="ade-msg-row assistant">
                  <div className="ade-msg-assistant-body">
                    <AgentMarkdown content={liveMessage} />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {!autoFollow && (
          <button
            type="button"
            className="ade-bg-jump-bottom ade-subsession-jump-btn"
            onClick={() => {
              setAutoFollow(true);
              const el = scrollRef.current;
              if (el) el.scrollTop = el.scrollHeight;
            }}
          >
            <ArrowDown size={11} aria-hidden="true" />
            <span>回到底部</span>
          </button>
        )}
      </div>

      <footer className="ade-subsession-footer">
        <div className="ade-subsession-footer-inner">
          <div className="ade-subsession-footer-info">
            {isRunning ? (
              <>
                <Loader2 size={12.5} className="spin ade-dlg-ico-run" aria-hidden="true" />
                <span className="ade-subsession-footer-text ade-bg-shimmer-text">
                  {delegation?.current_activity || "子会话正在执行中…"}
                </span>
              </>
            ) : (
              <>
                {resolvedStatus === "failed" || resolvedStatus === "stopped" ? (
                  <XCircle size={12.5} className="ade-dlg-ico-fail" aria-hidden="true" />
                ) : (
                  <Check size={12.5} className="ade-dlg-ico-ok" aria-hidden="true" />
                )}
                <span className="ade-subsession-footer-text">
                  子委派{formatStatusLabel(resolvedStatus)} · 结果已回传主会话「{parentTitle || "主会话"}」
                </span>
              </>
            )}
          </div>
          <div className="ade-subsession-footer-actions">
            {isRunning && (
              <button
                type="button"
                className="btn btn-xs btn-danger-tinted"
                disabled={stopping}
                onClick={() => void handleStop()}
              >
                停止子任务
              </button>
            )}
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              onClick={onBack}
            >
              <ArrowLeft size={12} aria-hidden="true" />
              <span>返回主会话</span>
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
};
