import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Check,
  Copy,
  CornerUpLeft,
  Loader2,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Plus,
  Quote,
  Square,
  X,
} from "lucide-react";
import { api, appendAuthToken } from "../../api/client";
import { AgentMarkdown } from "../../components/AgentMarkdown";
import { HarnessAvatar } from "../../components/HarnessAvatar";
import { SelectPopover, type SelectOption } from "../../components/SelectPopover";
import { useI18n } from "../../i18n";
import type { ProjectInfo, SupervisorMessage } from "../../types";
import { eventsToMessages, mergeSupervisorMessage, rawEventToMessage } from "../../utils/supervisorEvents";

export interface SideQuestionQuote {
  text: string;
  excerpt?: string;
  nonce: number;
}

export interface SideQuestionProviderOption {
  id: string;
  label?: string;
  name?: string;
  enabled?: boolean;
  available?: boolean;
}

export interface SideQuestionPaneProps {
  parentThreadId: string | null;
  parentThreadTitle?: string;
  activeProject: ProjectInfo | null;
  defaultProviderId: string;
  providers: SideQuestionProviderOption[];
  pendingQuote: SideQuestionQuote | null;
  onClearPendingQuote: () => void;
  layoutMode: "split" | "full";
  onToggleLayout: () => void;
  onClose: () => void;
  onQuoteToMain: (content: string, label?: string) => void;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

interface SideConfigOption {
  id: string;
  name?: string;
  category?: string;
  currentValue?: string;
  options?: Array<{
    value?: string;
    name?: string;
    label?: string;
    options?: Array<{ value?: string; name?: string; label?: string }>;
  }>;
}

function flattenConfigOptions(opt: SideConfigOption | null): SelectOption[] {
  if (!opt || !Array.isArray(opt.options)) return [];
  const out: SelectOption[] = [];
  for (const item of opt.options) {
    if (Array.isArray(item.options)) {
      for (const sub of item.options) {
        if (sub.value) {
          out.push({ value: sub.value, label: sub.name || sub.label || sub.value });
        }
      }
    } else if (item.value) {
      out.push({ value: item.value, label: item.name || item.label || item.value });
    }
  }
  return out;
}

function compactQuotePreview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 96 ? `${flat.slice(0, 95)}…` : flat;
}

/**
 * Right-hand non-blocking Side Question split pane (Issue #18).
 * Runs an ephemeral read-only `scope_kind="side_question"` ACP session concurrently
 * alongside the main thread without interrupting its stream or polluting its history.
 */
export const SideQuestionPane: React.FC<SideQuestionPaneProps> = ({
  parentThreadId,
  parentThreadTitle,
  activeProject,
  defaultProviderId,
  providers,
  pendingQuote,
  onClearPendingQuote,
  layoutMode,
  onToggleLayout,
  onClose,
  onQuoteToMain,
  showToast,
}) => {
  const { pick } = useI18n();
  const [sideSessionId, setSideSessionId] = useState<string | null>(null);
  const [providerId, setProviderId] = useState<string>(() => defaultProviderId || "mock-acp");
  const [configOptions, setConfigOptions] = useState<SideConfigOption[]>([]);
  const [messages, setMessages] = useState<SupervisorMessage[]>([]);
  const [streamBuf, setStreamBuf] = useState("");
  const [thoughtBuf, setThoughtBuf] = useState("");
  const [turning, setTurning] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [draft, setDraft] = useState("");
  const [activeQuote, setActiveQuote] = useState<{ text: string; excerpt?: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [streamNonce, setStreamNonce] = useState(0);

  const feedRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const sideSessionIdRef = useRef<string | null>(null);
  sideSessionIdRef.current = sideSessionId;

  // Keep default provider aligned when no side session has started yet
  useEffect(() => {
    if (!sideSessionId && defaultProviderId && !providerId) {
      setProviderId(defaultProviderId);
    }
  }, [defaultProviderId, providerId, sideSessionId]);

  // Attach newly selected quote from main thread and focus input
  useEffect(() => {
    if (!pendingQuote) return;
    setActiveQuote({ text: pendingQuote.text, excerpt: pendingQuote.excerpt });
    onClearPendingQuote();
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, [pendingQuote, onClearPendingQuote]);

  // Auto-focus textarea when pane opens fresh
  useEffect(() => {
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  // Clean up ephemeral side session on unmount
  useEffect(() => {
    return () => {
      const sid = sideSessionIdRef.current;
      if (sid) {
        void api.closeSession(sid).catch(() => {});
      }
    };
  }, []);

  // Dedicated independent SSE stream for the side-question session
  useEffect(() => {
    if (!sideSessionId) return;
    let disposed = false;
    const url = appendAuthToken(
      `/api/supervisor/sessions/${encodeURIComponent(sideSessionId)}/stream`
    );
    const es = new EventSource(url);
    es.onmessage = (ev) => {
      if (disposed) return;
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "snapshot") {
          if (Array.isArray(msg.events)) {
            setMessages(eventsToMessages(msg.events));
          }
          if (Array.isArray(msg.session?.config_options)) {
            setConfigOptions(msg.session.config_options);
          }
          setTurning(String(msg.session?.status || "").toUpperCase() === "RUNNING");
          return;
        }
        if (msg.type === "delta") {
          const ch = String(msg.channel || "message");
          const txt = String(msg.text || "");
          if (ch === "thought") {
            setThoughtBuf((prev) => prev + txt);
          } else {
            setStreamBuf((prev) => prev + txt);
          }
          return;
        }
        if (msg.type === "event" && msg.event) {
          const kind = String(msg.event.kind || "");
          if (kind === "assistant_message") {
            setStreamBuf("");
            setThoughtBuf("");
          }
          if (kind === "turn_end") {
            setTurning(false);
            setStreamBuf("");
            setThoughtBuf("");
          }
          const parsed = rawEventToMessage(msg.event);
          if (parsed && (parsed.role === "user" || parsed.role === "assistant" || parsed.role === "error")) {
            setMessages((prev) => mergeSupervisorMessage(prev, parsed));
          }
          return;
        }
        if (msg.type === "config_options" && Array.isArray(msg.config_options)) {
          setConfigOptions(msg.config_options);
          return;
        }
        if (msg.type === "status") {
          const st = String(msg.status || "").toUpperCase();
          if (st === "RUNNING") setTurning(true);
          else if (st === "READY" || st === "CLOSED" || st === "ERROR") {
            setTurning(false);
            setStreamBuf("");
            setThoughtBuf("");
          }
        }
      } catch {
        // ignore keepalive
      }
    };
    return () => {
      disposed = true;
      es.close();
    };
  }, [sideSessionId, streamNonce]);

  // Smoothly scroll to bottom as side answers stream in
  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [messages.length, streamBuf, thoughtBuf]);

  const providerOptions: SelectOption[] = useMemo(() => {
    const list = (providers || []).filter((p) => p.enabled !== false);
    if (list.length === 0) {
      return [{ value: providerId || "mock-acp", label: providerId || "mock-acp" }];
    }
    return list.map((p) => ({
      value: p.id,
      label: p.label || p.name || p.id,
    }));
  }, [providers, providerId]);

  const modelOption = useMemo(
    () =>
      configOptions.find((o) => o.category === "model" || o.id === "model") || null,
    [configOptions]
  );
  const modelChoices = useMemo(() => flattenConfigOptions(modelOption), [modelOption]);

  const handleResetSideQuestion = useCallback(async () => {
    const prevSid = sideSessionIdRef.current;
    setSideSessionId(null);
    setMessages([]);
    setStreamBuf("");
    setThoughtBuf("");
    setTurning(false);
    setConnecting(false);
    setConfigOptions([]);
    setActiveQuote(null);
    setDraft("");
    if (prevSid) {
      void api.closeSession(prevSid).catch(() => {});
    }
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const handleSwitchSideProvider = async (nextPid: string) => {
    if (!nextPid || nextPid === providerId) return;
    setProviderId(nextPid);
    if (!sideSessionId) return;
    setConnecting(true);
    try {
      const res: any = await api.switchSessionProvider(sideSessionId, nextPid);
      const s = res?.session || res;
      if (Array.isArray(s?.config_options)) {
        setConfigOptions(s.config_options);
      }
      setStreamNonce((n) => n + 1);
      showToast(pick(`侧边提问已切换至 ${nextPid}`, `Side Question switched to ${nextPid}`), "ok");
    } catch (err: any) {
      showToast(err?.message || pick("切换侧边引擎失败", "Failed to switch side provider"), "error");
    } finally {
      setConnecting(false);
    }
  };

  const handleSwitchSideModel = async (nextVal: string) => {
    if (!sideSessionId || !modelOption) return;
    try {
      const res: any = await api.setSessionConfig(sideSessionId, modelOption.id, nextVal);
      if (Array.isArray(res?.config_options)) {
        setConfigOptions(res.config_options);
      } else if (Array.isArray(res?.session?.config_options)) {
        setConfigOptions(res.session.config_options);
      } else {
        setConfigOptions((prev) =>
          prev.map((o) => (o.id === modelOption.id ? { ...o, currentValue: nextVal } : o))
        );
      }
    } catch (err: any) {
      showToast(err?.message || pick("切换模型失败", "Failed to switch model"), "error");
    }
  };

  const handleSend = async () => {
    const clean = draft.trim();
    if ((!clean && !activeQuote) || turning || connecting) return;

    const quoteToUse = activeQuote;
    const promptBody =
      quoteToUse && sideSessionId
        ? `> ${quoteToUse.text.replace(/\n/g, "\n> ")}\n\n${clean || pick("请解释上面这段内容。", "Please explain the quoted snippet above.")}`
        : clean || pick("请解释上面选中的片段。", "Please explain the selected snippet above.");

    setDraft("");
    setActiveQuote(null);
    setTurning(true);
    setStreamBuf("");
    setThoughtBuf("");

    try {
      let sid = sideSessionId;
      if (!sid) {
        setConnecting(true);
        const created = await api.createSideQuestion(parentThreadId, {
          provider_id: providerId || defaultProviderId || undefined,
          selection_text: quoteToUse?.text,
          source_message_excerpt: quoteToUse?.excerpt,
          project_id: activeProject?.id,
          cwd: activeProject?.path,
        });
        sid = created?.session?.session_id || null;
        if (!sid) {
          throw new Error(pick("创建侧边提问会话失败", "Failed to start side question session"));
        }
        setSideSessionId(sid);
        if (Array.isArray(created?.session?.config_options)) {
          setConfigOptions(created.session.config_options);
        }
        setConnecting(false);
      }

      await api.sendPrompt(sid, promptBody, null, false);
    } catch (err: any) {
      setConnecting(false);
      setTurning(false);
      setDraft(clean);
      if (quoteToUse) setActiveQuote(quoteToUse);
      showToast(err?.message || pick("侧边提问发送失败", "Side question failed"), "error");
    }
  };

  const handleStop = async () => {
    if (!sideSessionId) return;
    try {
      await api.cancelSession(sideSessionId);
    } catch {
      // ignore
    } finally {
      setTurning(false);
    }
  };

  const visibleMessages = useMemo(
    () => messages.filter((m) => m.role === "user" || m.role === "assistant" || m.role === "error"),
    [messages]
  );

  return (
    <section
      className={`ade-side-q-pane ${layoutMode}`}
      data-testid="side-question-pane"
      aria-label={pick("侧边提问面板", "Side Question panel")}
    >
      <header className="ade-side-q-head">
        <div className="ade-side-q-title-group">
          <MessageSquarePlus size={14} className="ade-side-q-ico" />
          <h3 className="ade-side-q-title">
            {pick("侧边提问", "New Side Question")}
          </h3>
          {parentThreadTitle && (
            <span
              className="ade-side-q-parent-tag"
              title={pick(`只读借用主对话上下文：${parentThreadTitle}`, `Read-only context from: ${parentThreadTitle}`)}
            >
              {pick("只读支线", "Read-only")}
            </span>
          )}
        </div>
        <div className="ade-side-q-head-actions">
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            data-testid="side-question-new-btn"
            title={pick("开启新的侧边提问", "Start a fresh side question")}
            onClick={() => void handleResetSideQuestion()}
          >
            <Plus size={13} />
            <span>{pick("新建", "New")}</span>
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost ade-header-icon-btn"
            title={layoutMode === "full" ? pick("恢复分屏", "Split view") : pick("展开全宽", "Expand full width")}
            aria-label={layoutMode === "full" ? pick("恢复分屏", "Split view") : pick("展开全宽", "Expand full width")}
            onClick={onToggleLayout}
          >
            {layoutMode === "full" ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost ade-header-icon-btn"
            data-testid="side-question-close-btn"
            title={pick("关闭侧边提问", "Close side question")}
            aria-label={pick("关闭侧边提问", "Close side question")}
            onClick={() => {
              const sid = sideSessionIdRef.current;
              if (sid) {
                sideSessionIdRef.current = null;
                void api.closeSession(sid).catch(() => {});
              }
              onClose();
            }}
          >
            <X size={13.5} />
          </button>
        </div>
      </header>

      <div ref={feedRef} className="ade-side-q-feed" data-testid="side-question-feed">
        {visibleMessages.length === 0 && !streamBuf && !turning ? (
          <div className="ade-side-q-empty">
            <div className="ade-side-q-empty-ico">
              <MessageSquarePlus size={20} strokeWidth={1.6} />
            </div>
            <p className="ade-side-q-empty-title">
              {pick(
                "在不打断主对话的情况下发起支线提问",
                "Ask a side question without interrupting the main conversation"
              )}
            </p>
            <p className="ade-side-q-empty-sub">
              {pick(
                "主对话流式生成时也可并发追问；支线内容严格隔离，不写入主会话历史与 Token 预算。",
                "Runs concurrently even while the main chat streams; strictly isolated from main history and token budget."
              )}
            </p>
          </div>
        ) : (
          <div className="ade-side-q-list">
            {visibleMessages.map((m, idx) => {
              const key = String(m.id ?? idx);
              if (m.role === "user") {
                return (
                  <div key={key} className="ade-side-q-user" data-testid="side-question-user-msg">
                    <div className="ade-side-q-user-bubble">{m.content}</div>
                  </div>
                );
              }
              if (m.role === "error") {
                return (
                  <div key={key} className="ade-side-q-error">
                    {m.content}
                  </div>
                );
              }
              return (
                <div key={key} className="ade-side-q-ai" data-testid="side-question-ai-msg">
                  <div className="ade-side-q-ai-head">
                    <HarnessAvatar providerId={providerId} size={14} />
                    <span className="mono">{providerId}</span>
                  </div>
                  <div className="ade-side-q-ai-body">
                    <AgentMarkdown content={m.content} />
                  </div>
                  <div className="ade-side-q-ai-foot">
                    <button
                      type="button"
                      className="ade-side-q-foot-btn"
                      onClick={() => {
                        void navigator.clipboard?.writeText(m.content).then(() => {
                          setCopiedKey(key);
                          window.setTimeout(() => setCopiedKey(null), 1500);
                        });
                      }}
                    >
                      {copiedKey === key ? <Check size={11.5} /> : <Copy size={11.5} />}
                      <span>{copiedKey === key ? pick("已复制", "Copied") : pick("复制", "Copy")}</span>
                    </button>
                    <button
                      type="button"
                      className="ade-side-q-foot-btn"
                      data-testid="side-question-quote-main-btn"
                      onClick={() =>
                        onQuoteToMain(
                          m.content,
                          pick("侧边提问结论", "Side Question takeaway")
                        )
                      }
                    >
                      <CornerUpLeft size={11.5} />
                      <span>{pick("引用回主对话", "Quote to Main")}</span>
                    </button>
                  </div>
                </div>
              );
            })}

            {(turning || streamBuf) && (
              <div className="ade-side-q-ai is-live">
                <div className="ade-side-q-ai-head">
                  <HarnessAvatar providerId={providerId} size={14} />
                  <span className="mono">{providerId}</span>
                  {turning && (
                    <span className="ade-side-q-live-badge">
                      <Loader2 size={11} className="spin" />
                      <span>
                        {connecting
                          ? pick("连接中…", "Connecting…")
                          : thoughtBuf && !streamBuf
                            ? pick("思考中…", "Thinking…")
                            : pick("回复中…", "Replying…")}
                      </span>
                    </span>
                  )}
                </div>
                {streamBuf && (
                  <div className="ade-side-q-ai-body">
                    <AgentMarkdown content={streamBuf} />
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="ade-side-q-composer">
        {activeQuote && (
          <div className="ade-side-q-quote-pill" data-testid="side-question-quote-pill">
            <Quote size={12} className="ade-side-q-quote-ico" />
            <span className="ade-side-q-quote-text" title={activeQuote.text}>
              {compactQuotePreview(activeQuote.text)}
            </span>
            <button
              type="button"
              className="ade-side-q-quote-x"
              aria-label={pick("移除引用片段", "Remove quoted snippet")}
              onClick={() => setActiveQuote(null)}
            >
              <X size={11} />
            </button>
          </div>
        )}

        <textarea
          ref={inputRef}
          className="ade-side-q-input"
          data-testid="side-question-input"
          rows={2}
          value={draft}
          placeholder={pick(
            "输入支线问题，Enter 发送 / Shift+Enter 换行…",
            "Ask a side question (Enter to send, Shift+Enter for newline)…"
          )}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void handleSend();
            }
          }}
        />

        <div className="ade-side-q-composer-foot">
          <div className="ade-side-q-selectors">
            <SelectPopover
              value={providerId}
              options={providerOptions}
              onChange={(val) => void handleSwitchSideProvider(val)}
              disabled={turning || connecting}
              size="xs"
              preferDirection="up"
              ariaLabel={pick("侧边提问引擎", "Side Question provider")}
              testId="side-question-provider-select"
            />
            {modelOption && modelChoices.length > 0 && (
              <SelectPopover
                value={modelOption.currentValue || modelChoices[0]?.value || ""}
                options={modelChoices}
                onChange={(val) => void handleSwitchSideModel(val)}
                disabled={turning || connecting}
                size="xs"
                preferDirection="up"
                ariaLabel={pick("侧边提问模型", "Side Question model")}
                testId="side-question-model-select"
              />
            )}
          </div>

          {turning ? (
            <button
              type="button"
              className="ade-side-q-send is-stop"
              data-testid="side-question-stop-btn"
              title={pick("停止生成", "Stop")}
              aria-label={pick("停止生成", "Stop")}
              onClick={() => void handleStop()}
            >
              <Square size={11} fill="currentColor" />
            </button>
          ) : (
            <button
              type="button"
              className="ade-side-q-send"
              data-testid="side-question-send-btn"
              disabled={(!draft.trim() && !activeQuote) || connecting}
              title={pick("发送支线提问", "Send side question")}
              aria-label={pick("发送支线提问", "Send side question")}
              onClick={() => void handleSend()}
            >
              {connecting ? <Loader2 size={13} className="spin" /> : <ArrowUp size={14} />}
            </button>
          )}
        </div>
      </div>
    </section>
  );
};
