import React, { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  Undo2,
  Wand2,
} from "lucide-react";
import { api, appendAuthToken } from "../api/client";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { EMPTY_COPILOT_THREAD, useCopilotStore } from "../stores/copilotStore";
import type { CopilotMessage, CopilotProposal, CopilotSessionState } from "../types";
import { AgentComposer, type ContextChip, type SlashCommandDef } from "./AgentComposer";
import { AgentMarkdown } from "./AgentMarkdown";

const BUILD_SLASH_COMMANDS: SlashCommandDef[] = [
  { cmd: "swarm", label: "并行扇出", desc: "加入多 Agent 并行扇出节点", template: "帮我加一个 AI 并行扇出节点处理多个子单元" },
  { cmd: "router", label: "规划路由", desc: "加入 AI 动态语义路由节点", template: "加一个 AI 动态规划路由节点按输入智能分流" },
  { cmd: "heal", label: "脚本自愈", desc: "为脚本节点开启 AI 失败自愈", template: "为脚本节点开启 AI 失败自动自愈闭环" },
  { cmd: "fix", label: "修复报错", desc: "自动修复当前画布静态校验错误", template: "请检查当前静态校验问题并直接输出修复补丁" },
  { cmd: "audit", label: "精简审图", desc: "评审工作流结构并给出优化建议", template: "检查当前画布结构，找出冗余步骤并给出更高效的 AI-First 编排方案" },
];

const STARTER_CARDS = [
  { title: "添加 AI 并行扇出", prompt: "帮我加一个 AI 并行扇出节点处理多个子单元" },
  { title: "添加 AI 动态规划路由", prompt: "加一个 AI 动态规划路由节点按输入智能分流" },
  { title: "开启脚本失败自愈", prompt: "为脚本节点开启 AI 失败自动自愈闭环" },
  { title: "审图与结构优化", prompt: "检查当前画布结构并给出精简优化方案" },
];

export const CopilotPanel: React.FC = () => {
  const activeGraph = useGraphStore((s) => s.activeGraph);
  const validation = useGraphStore((s) => s.validation);
  const applyCopilotGraph = useGraphStore((s) => s.applyCopilotGraph);
  const selectNode = useGraphStore((s) => s.selectNode);
  const setCommandBarOpen = useGraphStore((s) => s.setCommandBarOpen);
  const undo = useGraphStore((s) => s.undo);
  const past = useGraphStore((s) => s.past);

  const overview = useRunStore((s) => s.overview);
  const showToast = useRunStore((s) => s.showToast);

  const providers = overview?.acp_providers || [];
  const defaultPid = overview?.default_provider_id || providers[0]?.provider_id || "agy-acp";

  const graphId = activeGraph?.id || "__no_graph__";
  const thread = useCopilotStore((s) => s.threads[graphId]) || EMPTY_COPILOT_THREAD;
  const patchThread = useCopilotStore((s) => s.patchThread);
  const ensureThread = useCopilotStore((s) => s.ensureThread);
  const { providerId, sessionId, messages, appliedSet, openThoughts, autoApply } = thread;

  const [session, setSession] = useState<CopilotSessionState | null>(null);
  const [streamBuf, setStreamBuf] = useState("");
  const [thoughtBuf, setThoughtBuf] = useState("");
  const [liveTool, setLiveTool] = useState("");
  const [turning, setTurning] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    ensureThread(graphId);
  }, [graphId, ensureThread]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const autoApplyRef = useRef(autoApply);
  autoApplyRef.current = autoApply;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const patchThreadRef = useRef(patchThread);
  patchThreadRef.current = patchThread;
  const [connectError, setConnectError] = useState<string>("");
  const [reconnectNonce, setReconnectNonce] = useState(0);

  const effectivePid = providerId || defaultPid;

  useEffect(() => {
    if (!providerId && defaultPid) patchThreadRef.current(graphId, { providerId: defaultPid });
  }, [defaultPid, providerId, graphId]);

  // Zero-token pre-connect on mount & effective provider change so real Model / Thinking dropdowns
  // appear immediately. Depend on `effectivePid` (not `providerId` + `defaultPid` separately) so
  // initializing `providerId` from `""` -> `defaultPid` never cancels and re-creates the session.
  useEffect(() => {
    if (graphId === "__no_graph__" || !effectivePid) return;
    const pid = effectivePid;
    const curSess = sessionRef.current;
    const existingSid = sessionIdRef.current;
    if (curSess?.live && curSess.provider_id === pid && (!existingSid || curSess.session_id === existingSid)) {
      if (!existingSid) {
        patchThreadRef.current(graphId, { sessionId: curSess.session_id });
      }
      setConnecting(false);
      return;
    }

    let cancelled = false;
    setConnecting(true);
    setConnectError("");

    const createFresh = () =>
      api
        .createCopilotSession(pid)
        .then((res) => {
          if (cancelled) {
            void api.closeCopilot(res.session_id).catch(() => {});
            return;
          }
          patchThreadRef.current(graphId, { sessionId: res.session_id });
          setSession(res);
          setConnectError("");
        })
        .catch((err: any) => {
          if (!cancelled) {
            setConnectError(err?.message || `无法连接 ${pid}`);
          }
        });

    const task = existingSid
      ? api
          .getCopilotSession(existingSid)
          .then((res) => {
            if (cancelled) return;
            if (res.live && res.provider_id === pid) {
              setSession(res);
              setTurning(Boolean(res.turning));
              setConnectError("");
              return;
            }
            patchThreadRef.current(graphId, { sessionId: "" });
            return createFresh();
          })
          .catch(() => {
            if (cancelled) return;
            patchThreadRef.current(graphId, { sessionId: "" });
            return createFresh();
          })
      : createFresh();

    void task.finally(() => {
      if (!cancelled) setConnecting(false);
    });

    return () => {
      cancelled = true;
    };
  }, [graphId, effectivePid, reconnectNonce]);

  useEffect(() => {
    if (!turning && !connecting) {
      setElapsedSec(0);
      return;
    }
    const t0 = Date.now();
    const timer = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - t0) / 100) / 10);
    }, 100);
    return () => clearInterval(timer);
  }, [turning, connecting]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, streamBuf, thoughtBuf, turning]);

  useEffect(() => {
    if (!sessionId) return;
    const es = new EventSource(appendAuthToken(`/api/copilot/sessions/${encodeURIComponent(sessionId)}/stream`));
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "snapshot") {
          setSession(msg);
          setTurning(Boolean(msg.turning));
          if (Array.isArray(msg.messages) && msg.messages.length > 0) {
            patchThreadRef.current(graphId, (prev) => {
              if (msg.messages.length <= prev.messages.length) return {};
              // Append only the missing tail: preserves local UI metadata (chips) on old messages.
              return { messages: [...prev.messages, ...msg.messages.slice(prev.messages.length)] };
            });
          }
          return;
        }
        if (msg.type === "turn_started") {
          setTurning(true);
          setStreamBuf("");
          setThoughtBuf("");
          setLiveTool("");
          return;
        }
        if (msg.type === "chunk" && msg.text) {
          setStreamBuf((prev) => prev + String(msg.text));
          return;
        }
        if (msg.type === "thought_chunk" && msg.text) {
          setThoughtBuf((prev) => prev + String(msg.text));
          return;
        }
        if (msg.type === "tool_step" && msg.title) {
          setLiveTool(`${msg.title} (${msg.status || "running"})`);
          return;
        }
        if (msg.type === "config_updated" && Array.isArray(msg.config_options)) {
          setSession((s) => (s ? { ...s, config_options: msg.config_options } : s));
          return;
        }
        if (msg.type === "message" && msg.message) {
          if (msg.message.role !== "user") {
            patchThreadRef.current(graphId, (prev) => ({
              messages: [
                ...prev.messages,
                { provider_id: sessionRef.current?.provider_id || providerId || defaultPid, ...msg.message },
              ],
            }));
          }
          return;
        }
        if (msg.type === "graph_proposal" && msg.proposal) {
          const prop: CopilotProposal = msg.proposal;
          if (autoApplyRef.current && prop.next_graph && prop.validation?.valid) {
            applyCopilotGraph(prop.next_graph, prop.validation);
            showToast(`已自动应用变更：${prop.diff?.summary_text || "画布已更新"}`, "ok");
          }
          return;
        }
        if (msg.type === "turn_finished" || msg.type === "turn_error" || msg.type === "closed") {
          setTurning(false);
          setStreamBuf("");
          setThoughtBuf("");
          setLiveTool("");
          if (msg.type === "closed") {
            setSession((s) => (s ? { ...s, live: false } : null));
          }
        }
      } catch {
        // ignore keepalive
      }
    };
    return () => es.close();
  }, [sessionId, applyCopilotGraph, showToast, graphId, providerId, defaultPid]);

  const connectWithProvider = async (targetPid: string): Promise<string | null> => {
    setConnecting(true);
    try {
      if (sessionId && session?.live && session.provider_id === targetPid) {
        return sessionId;
      }
      if (sessionId) {
        void api.closeCopilot(sessionId).catch(() => {});
      }
      const res = await api.createCopilotSession(targetPid);
      patchThread(graphId, { sessionId: res.session_id });
      setSession(res);
      return res.session_id;
    } catch (err: any) {
      patchThread(graphId, (prev) => ({
        messages: [
          ...prev.messages,
          {
            role: "error",
            content: err?.message || `连接 ${targetPid} 失败`,
            hint: "请检查该 Harness 登录状态或一键切换其他就绪引擎。",
            provider_id: targetPid,
          },
        ],
      }));
      return null;
    } finally {
      setConnecting(false);
    }
  };

  const handleChangeProvider = (nextPid: string) => {
    if (sessionId) {
      void api.closeCopilot(sessionId).catch(() => {});
    }
    patchThread(graphId, { providerId: nextPid, sessionId: "" });
    setSession(null);
  };

  const handleSend = async (
    composedPrompt: string,
    rawText: string,
    chips: ContextChip[] = [],
    overrideProvider?: string
  ) => {
    const pid = overrideProvider || providerId || defaultPid;
    if (overrideProvider && overrideProvider !== providerId) {
      patchThread(graphId, { providerId: overrideProvider });
    }
    patchThread(graphId, (prev) => ({
      messages: [
        ...prev.messages,
        {
          role: "user",
          content: rawText,
          chips: chips.map((c) => ({ kind: c.kind, label: c.label, value: c.value })),
        },
      ],
    }));
    const sid = await connectWithProvider(pid);
    if (!sid) return;
    try {
      await api.chatCopilot(sid, {
        message: composedPrompt,
        graph: activeGraph,
        validation_issues: validation?.issues || [],
        wait: false,
      });
    } catch (err: any) {
      patchThread(graphId, (prev) => ({
        messages: [
          ...prev.messages,
          {
            role: "error",
            content: err?.message || "发送失败",
            failed_prompt: rawText,
            provider_id: pid,
          },
        ],
      }));
    }
  };

  const handleApplyProposal = (idx: number, prop: CopilotProposal) => {
    if (!prop.next_graph) return;
    applyCopilotGraph(prop.next_graph, prop.validation || null);
    patchThread(graphId, (prev) => ({ appliedSet: { ...prev.appliedSet, [idx]: true } }));
    showToast(`已应用到画布：${prop.diff?.summary_text || "画布已更新"}`, "ok");
  };

  const isLive = Boolean(session?.live);
  const currentPid = providerId || defaultPid;
  const fallbackProviders = providers
    .filter((p) => (p.provider_id || p.id) !== currentPid && p.available)
    .map((p) => p.provider_id || p.id || "");

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      {/* Slim Modern Status Bar */}
      <div
        style={{
          padding: "6px 11px",
          borderBottom: "1px solid var(--border)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          background: "var(--bg-panel)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 11.5 }}>
          <span className={`dot ${turning ? "running" : isLive ? "online" : ""}`} />
          <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--text-secondary)", cursor: "pointer" }}>
            <input type="checkbox" checked={autoApply} onChange={(e) => patchThread(graphId, { autoApply: e.target.checked })} />
            <span>自动应用改图</span>
          </label>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="打开画布就地 AI 指令栏 (Ctrl+K)"
            onClick={() => setCommandBarOpen(true)}
          >
            <Wand2 size={11} />
            <span className="mono">Ctrl+K</span>
          </button>
          {past.length > 0 && (
            <button type="button" className="btn btn-xs btn-ghost" title="撤销上一次画布变更" onClick={undo}>
              <Undo2 size={12} />
            </button>
          )}
          {messages.length > 0 && (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              title="开启新对话"
              onClick={() => {
                if (sessionId) void api.closeCopilot(sessionId).catch(() => {});
                setSession(null);
                patchThread(graphId, {
                  sessionId: "",
                  messages: [],
                  appliedSet: {},
                  openThoughts: {},
                  draftText: "",
                  draftChips: [],
                });
              }}
            >
              <Trash2 size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Modern Full-Width Editorial Agent Feed */}
      <div ref={scrollRef} className="agent-feed">
        {connectError && !connecting && (
          <div className="agent-error-card">
            <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, color: "var(--danger)" }}>
              <AlertCircle size={14} />
              <span>ACP 引擎连接异常 ({currentPid})</span>
            </div>
            <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)", wordBreak: "break-all" }}>
              {connectError}
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => {
                  setSession(null);
                  patchThreadRef.current(graphId, { sessionId: "" });
                  setReconnectNonce((n) => n + 1);
                }}
              >
                <RotateCcw size={11} />
                <span>重新连接</span>
              </button>
              {fallbackProviders.slice(0, 2).map((alt) => (
                <button
                  key={alt}
                  type="button"
                  className="btn btn-xs btn-tinted"
                  onClick={() => handleChangeProvider(alt)}
                >
                  <RefreshCw size={11} />
                  <span>切换至 {alt}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.length === 0 && !turning && !connecting && (
          <div style={{ display: "flex", flexDirection: "column", gap: 12, paddingTop: 6 }}>
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 13.5 }}>
                <Sparkles size={15} style={{ color: "var(--violet)" }} />
                <span>对话即编排</span>
              </div>
              <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.55 }}>
                选中画布节点自动注入上下文；输入 <code className="md-inline-code mono">@</code> 引用节点/Skill，输入{" "}
                <code className="md-inline-code mono">/</code> 唤出快捷指令，或在画布按{" "}
                <code className="md-inline-code mono">Ctrl+K</code> 就地改图。
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
              {STARTER_CARDS.map((card) => (
                <button
                  key={card.title}
                  type="button"
                  className="btn"
                  style={{
                    height: "auto",
                    padding: "9px 10px",
                    flexDirection: "column",
                    alignItems: "flex-start",
                    gap: 3,
                    whiteSpace: "normal",
                    textAlign: "left",
                  }}
                  onClick={() => void handleSend(card.prompt, card.prompt)}
                >
                  <span style={{ fontSize: 12, fontWeight: 600 }}>{card.title}</span>
                  <span style={{ fontSize: 11, color: "var(--text-muted)", fontWeight: 400 }}>
                    {card.prompt.slice(0, 22)}...
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((m, idx) => {
          if (m.role === "user") {
            return (
              <div key={idx} className="agent-turn-user">
                {m.chips && m.chips.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                    {m.chips.map((c, ci) => (
                      <span key={ci} className={`ctx-chip ${c.kind === "skill" ? "ctx-skill" : ""}`}>
                        <span className="mono">{c.kind === "node" ? `@${c.value}` : c.label}</span>
                      </span>
                    ))}
                  </div>
                )}
                <div>{m.content}</div>
              </div>
            );
          }

          if (m.role === "thought") {
            const exp = !!openThoughts[idx];
            return (
              <div key={idx} style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                <button
                  type="button"
                  className="agent-thought-toggle"
                  onClick={() => patchThread(graphId, (prev) => ({ openThoughts: { ...prev.openThoughts, [idx]: !prev.openThoughts[idx] } }))}
                >
                  {exp ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <span>已思考 ({m.content.length} 字符)</span>
                </button>
                {exp && <div className="agent-thought-body">{m.content}</div>}
              </div>
            );
          }

          if (m.role === "error") {
            return (
              <div key={idx} className="agent-error-card">
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, color: "var(--danger)" }}>
                  <AlertCircle size={14} />
                  <span>{m.provider_id || currentPid} 执行失败</span>
                </div>
                {m.hint && <div style={{ color: "var(--text)" }}>{m.hint}</div>}
                <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)", wordBreak: "break-all" }}>
                  {m.content}
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
                  {m.failed_prompt && (
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => void handleSend(m.failed_prompt!, m.failed_prompt!)}
                    >
                      <RotateCcw size={11} />
                      <span>重试</span>
                    </button>
                  )}
                  {fallbackProviders.slice(0, 2).map((alt) => (
                    <button
                      key={alt}
                      type="button"
                      className="btn btn-xs btn-tinted"
                      onClick={() =>
                        m.failed_prompt
                          ? void handleSend(m.failed_prompt, m.failed_prompt, [], alt)
                          : handleChangeProvider(alt)
                      }
                    >
                      <RefreshCw size={11} />
                      <span>切换至 {alt}{m.failed_prompt ? " 重试" : ""}</span>
                    </button>
                  ))}
                </div>
              </div>
            );
          }

          const cleanText = m.content.replace(/```(?:wf_graph_patch|wf_graph_replace)[\s\S]*?```/gi, "").trim();
          const prop = m.proposal;

          return (
            <div key={idx} className="agent-turn-ai">
              <div className="agent-turn-head">
                <Sparkles size={12} style={{ color: "var(--violet)" }} />
                <span className="mono">{m.provider_id || currentPid}</span>
              </div>
              {cleanText && <AgentMarkdown content={cleanText} />}

              {prop && (
                <div className="proposal-card">
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <span style={{ fontWeight: 600, fontSize: 12, display: "flex", alignItems: "center", gap: 5 }}>
                      <Wand2 size={13} style={{ color: "var(--accent)" }} />
                      <span>画布变更提案</span>
                    </span>
                    {prop.validation && (
                      <span className={`badge ${prop.validation.valid ? "badge-emerald" : "badge-danger"}`}>
                        {prop.validation.valid ? (
                          <>
                            <CheckCircle2 size={10} />
                            <span>校验通过</span>
                          </>
                        ) : (
                          <>
                            <AlertCircle size={10} />
                            <span>存在校验错误</span>
                          </>
                        )}
                      </span>
                    )}
                  </div>

                  {prop.error ? (
                    <div style={{ fontSize: 11.5, color: "var(--danger)" }}>{prop.error}</div>
                  ) : (
                    <>
                      <div className="diff-chip-list">
                        {(prop.diff?.added_nodes || []).map((nid) => (
                          <button key={`+${nid}`} type="button" className="diff-chip add" onClick={() => selectNode(nid)}>
                            + {nid}
                          </button>
                        ))}
                        {(prop.diff?.updated_nodes || []).map((nid) => (
                          <button key={`~${nid}`} type="button" className="diff-chip mod" onClick={() => selectNode(nid)}>
                            ~ {nid}
                          </button>
                        ))}
                        {(prop.diff?.deleted_nodes || []).map((nid) => (
                          <span key={`-${nid}`} className="diff-chip del">
                            - {nid}
                          </span>
                        ))}
                        {(prop.diff?.added_edges?.length || 0) > 0 && (
                          <span className="diff-chip">+{prop.diff?.added_edges?.length} 连线</span>
                        )}
                      </div>

                      {prop.next_graph && (
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <button
                            type="button"
                            className={`btn btn-xs ${appliedSet[idx] ? "btn-emerald" : "btn-primary"}`}
                            disabled={!activeGraph?.editable}
                            onClick={() => handleApplyProposal(idx, prop)}
                          >
                            <Check size={12} />
                            <span>{appliedSet[idx] ? "已应用" : "应用到画布"}</span>
                          </button>
                          {past.length > 0 && (
                            <button type="button" className="btn btn-xs btn-ghost" onClick={undo}>
                              <Undo2 size={11} />
                              <span>撤销</span>
                            </button>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {(connecting || turning) && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div className="agent-thinking-bar">
              <Loader2 size={13} className="spin" style={{ color: "var(--violet)", flexShrink: 0 }} />
              <span>
                {connecting
                  ? `正在连接 ${currentPid}...`
                  : liveTool
                  ? `执行中 · ${liveTool}`
                  : `${currentPid} 思考与生成中...`}
              </span>
              <span className="mono" style={{ marginLeft: "auto", fontSize: 11, color: "var(--text-subtle)" }}>
                {elapsedSec.toFixed(1)}s
              </span>
            </div>
            {thoughtBuf && <div className="agent-thought-body">{thoughtBuf.slice(-320)}</div>}
            {streamBuf && (
              <div className="agent-turn-ai">
                <AgentMarkdown content={streamBuf} />
              </div>
            )}
          </div>
        )}
      </div>

      {/* Unified Modern Multi-line Composer */}
      <AgentComposer
        placeholder="描述要怎么建流或改图（@引用节点/Skill，/快捷命令）..."
        providerId={currentPid}
        onChangeProvider={handleChangeProvider}
        configOptions={session?.config_options || []}
        loadingModels={connecting}
        onChangeConfig={(cid, val, label) => {
          if (sessionId) {
            void api
              .configCopilot(sessionId, cid, val)
              .then((next) => {
                setSession(next);
                showToast(
                  cid === "model" ? `已切换模型：${label || val}` : `已切换 ${cid}：${label || val}`,
                  "ok"
                );
              })
              .catch((err: any) => showToast(err?.message || "切换配置失败", "error"));
          }
        }}
        turning={turning}
        disabled={connecting && !session?.live}
        slashCommands={BUILD_SLASH_COMMANDS}
        autoAttachSelectedNode
        draftText={thread.draftText}
        onDraftTextChange={(text) => patchThread(graphId, { draftText: text })}
        draftChips={thread.draftChips}
        onDraftChipsChange={(chips) => patchThread(graphId, { draftChips: chips })}
        onSend={(composed, raw, chips) => void handleSend(composed, raw, chips)}
        onStop={() => sessionId && void api.cancelCopilot(sessionId)}
      />
    </div>
  );
};
