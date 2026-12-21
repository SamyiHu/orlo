import React, { useEffect, useRef, useState } from "react";
import { SelectPopover, type SelectOption } from "./SelectPopover";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Plug,
  PowerOff,
  RotateCcw,
  Send,
  Sliders,
  Square,
  Wrench,
} from "lucide-react";
import { api, appendAuthToken } from "../api/client";
import { useRunStore } from "../stores/runStore";
import { useWindowStore } from "../stores/windowStore";
import type { SupervisorMessage, SupervisorPermission, SupervisorSessionDetail } from "../types";
import { eventsToMessages, extractParamPatch, rawEventToMessage } from "../utils/supervisorEvents";
import { ModelPickerPopover } from "./ModelPickerPopover";

interface AcpTerminalWindowProps {
  windowId: string;
  runId: string;
  stepId?: string;
  initialProviderId?: string;
  initialSessionId?: string;
}

const RichTextBlock: React.FC<{ text: string; onApplyPatch?: (patch: Record<string, unknown>) => void }> = ({
  text,
  onApplyPatch,
}) => {
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const patchObj = extractParamPatch(text);
  const parts = text.split(/(```[\s\S]*?```)/g);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {parts.map((part, idx) => {
        const fence = part.match(/^```([^\n]*)\n([\s\S]*?)```$/);
        if (!fence) {
          return part ? <span key={idx}>{part}</span> : null;
        }
        const lang = fence[1].trim() || "text";
        const code = fence[2];
        return (
          <div key={idx} className="code-block">
            <div className="code-block-head">
              <span className="mono">{lang}</span>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={() => {
                  void navigator.clipboard?.writeText(code);
                  setCopiedIdx(idx);
                  setTimeout(() => setCopiedIdx(null), 1200);
                }}
              >
                {copiedIdx === idx ? <Check size={11} /> : <Copy size={11} />}
                <span>{copiedIdx === idx ? "已复制" : "复制"}</span>
              </button>
            </div>
            <pre className="mono">{code}</pre>
          </div>
        );
      })}
      {patchObj && onApplyPatch && (
        <button
          type="button"
          className="btn btn-sm btn-primary"
          style={{ alignSelf: "flex-start" }}
          onClick={() => onApplyPatch(patchObj)}
        >
          <Wrench size={13} />
          <span>应用建议参数补丁并重试</span>
        </button>
      )}
    </div>
  );
};

export const AcpTerminalWindow: React.FC<AcpTerminalWindowProps> = ({
  windowId,
  runId,
  stepId,
  initialProviderId,
  initialSessionId,
}) => {
  const overview = useRunStore((s) => s.overview);
  const showToast = useRunStore((s) => s.showToast);
  const selectRun = useRunStore((s) => s.selectRun);
  const patchWindow = useWindowStore((s) => s.patchWindow);

  const providers = overview?.acp_providers || [];
  const [providerId, setProviderId] = useState(
    initialProviderId || providers[0]?.provider_id || providers[0]?.id || "agy-acp"
  );
  const [supervisionMode, setSupervisionMode] = useState<"triage" | "dev">("dev");
  const [policy, setPolicy] = useState("ask_all");
  const [sessionId, setSessionId] = useState<string>(initialSessionId || "");
  const [detail, setDetail] = useState<SupervisorSessionDetail | null>(null);
  const [messages, setMessages] = useState<SupervisorMessage[]>([]);
  const [streamBuf, setStreamBuf] = useState("");
  const [thoughtBuf, setThoughtBuf] = useState("");
  const [permissions, setPermissions] = useState<SupervisorPermission[]>([]);
  const [connecting, setConnecting] = useState(false);
  const [turning, setTurning] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [draft, setDraft] = useState("");
  const [expandedThoughts, setExpandedThoughts] = useState<Record<number, boolean>>({});

  const scrollRef = useRef<HTMLDivElement>(null);
  const stickyRef = useRef(true);

  const scrollBottom = () => {
    const el = scrollRef.current;
    if (el && stickyRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  };

  useEffect(() => {
    scrollBottom();
  }, [messages, streamBuf, permissions]);

  // Discover existing session for (runId, stepId) if not given
  useEffect(() => {
    if (sessionId) return;
    let cancelled = false;
    void api.listRunSessions(runId).then((res) => {
      if (cancelled) return;
      const list = res.sessions || [];
      const match =
        list.find((s) => stepId && s.step_id === stepId) ||
        list.find((s) => s.status === "ACTIVE") ||
        list[0];
      if (match) {
        setSessionId(match.session_id);
        setProviderId(match.provider_id);
        setSupervisionMode(match.supervision_mode);
        setPolicy(match.permission_policy);
        patchWindow(windowId, { sessionId: match.session_id });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [runId, stepId, sessionId, windowId, patchWindow]);

  // Subscribe to session SSE stream whenever sessionId is present
  useEffect(() => {
    if (!sessionId) return;
    const es = new EventSource(appendAuthToken(`/api/supervisor/sessions/${encodeURIComponent(sessionId)}/stream`));
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "snapshot") {
          const s = msg.session || msg;
          setDetail({ ...s, live: Boolean(s.is_live ?? s.live) });
          setMessages(msg.events ? eventsToMessages(msg.events) : msg.messages || []);
          setPermissions(s.pending_permissions || msg.pending_permissions || []);
          setTurning(s.status === "RUNNING" || Boolean(msg.turning));
          setPolicy(s.permission_policy || "ask_all");
          setSupervisionMode(s.supervision_mode || "triage");
          setStreamBuf("");
          setThoughtBuf("");
          return;
        }
        if (msg.type === "delta" && msg.text) {
          setTurning(true);
          if (msg.channel === "thought") {
            setThoughtBuf((prev) => prev + String(msg.text));
          } else {
            setStreamBuf((prev) => prev + String(msg.text));
          }
          return;
        }
        if (msg.type === "event" && msg.event) {
          const parsed = rawEventToMessage(msg.event);
          if (msg.event.kind === "assistant_message") setStreamBuf("");
          if (msg.event.kind === "assistant_thought") setThoughtBuf("");
          if (msg.event.kind === "permission_decision" && msg.event.payload?.request_id) {
            setPermissions((prev) => prev.filter((p) => p.request_id !== msg.event.payload.request_id));
          }
          if (parsed && parsed.content) {
            setMessages((prev) => [...prev, parsed]);
          }
          return;
        }
        if (msg.type === "permission_request" && msg.permission) {
          setPermissions((prev) => [
            ...prev.filter((p) => p.request_id !== msg.permission.request_id),
            msg.permission,
          ]);
          return;
        }
        if (msg.type === "status") {
          setTurning(msg.status === "RUNNING");
          if (msg.status === "READY") {
            setStreamBuf("");
            setThoughtBuf("");
          }
          if (msg.status === "CLOSED") {
            setDetail((d) => (d ? { ...d, live: false, status: "CLOSED" } : null));
          }
          return;
        }
        if (msg.type === "closed") {
          setTurning(false);
          setStreamBuf("");
          setThoughtBuf("");
          setDetail((d) => (d ? { ...d, live: false, status: "CLOSED" } : null));
        }
      } catch {
        // ignore
      }
    };
    return () => es.close();
  }, [sessionId]);

  const handleConnect = async () => {
    setConnecting(true);
    try {
      const res: any = await api.createSession(runId, {
        provider_id: providerId,
        step_id: stepId || null,
        permission_policy: policy,
        supervision_mode: supervisionMode,
      });
      const s = res.session || res;
      setSessionId(s.session_id);
      setDetail({ ...s, live: Boolean(s.is_live ?? true) });
      setMessages(res.events ? eventsToMessages(res.events) : []);
      patchWindow(windowId, { sessionId: s.session_id, providerId });
      showToast(`已连接 ${providerId} 会话`, "ok");
    } catch (err: any) {
      showToast(err?.message || "连接 ACP 会话失败", "error");
    } finally {
      setConnecting(false);
    }
  };

  const handleResume = async () => {
    if (!sessionId) return;
    setConnecting(true);
    try {
      const res: any = await api.resumeSession(sessionId);
      const s = res.session || res;
      setDetail({ ...s, live: Boolean(s.is_live ?? true) });
      setMessages(res.events ? eventsToMessages(res.events) : []);
      showToast("已恢复历史 ACP 会话", "ok");
    } catch (err: any) {
      showToast(err?.message || "恢复会话失败", "error");
    } finally {
      setConnecting(false);
    }
  };

  const handleCloseSession = async () => {
    if (!sessionId) return;
    try {
      await api.closeSession(sessionId);
      setDetail((d) => (d ? { ...d, live: false, status: "CLOSED" } : null));
      showToast("已断开 ACP 会话", "info");
    } catch (err: any) {
      showToast(err?.message || "断开失败", "error");
    }
  };

  const handleSend = async () => {
    const text = draft.trim();
    if (!text) return;
    let sid = sessionId;
    if (!sid || !detail?.live) {
      setConnecting(true);
      try {
        const res: any = await api.createSession(runId, {
          provider_id: providerId,
          step_id: stepId || null,
          permission_policy: policy,
          supervision_mode: supervisionMode,
        });
        const s = res.session || res;
        sid = s.session_id;
        setSessionId(sid);
        setDetail({ ...s, live: Boolean(s.is_live ?? true) });
        patchWindow(windowId, { sessionId: sid, providerId });
      } catch (err: any) {
        showToast(err?.message || "连接失败", "error");
        setConnecting(false);
        return;
      } finally {
        setConnecting(false);
      }
    }
    setDraft("");
    try {
      await api.sendPrompt(sid, text, stepId || null, true);
    } catch (err: any) {
      showToast(err?.message || "发送失败", "error");
    }
  };

  const handleApplyPatch = async (patch: Record<string, unknown>) => {
    if (!sessionId) return;
    try {
      await api.applyPatch(sessionId, patch, "Applied from ACP Studio terminal");
      showToast("已应用参数补丁并触发重试", "ok");
      void selectRun(runId);
    } catch (err: any) {
      showToast(err?.message || "应用补丁失败", "error");
    }
  };

  const isLive = Boolean(detail?.live);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      {/* Compact Session Controls */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          padding: "7px 10px",
          borderBottom: "1px solid var(--border)",
          background: "var(--bg-panel)",
          flexWrap: "wrap",
        }}
      >
        <span className={`dot ${isLive ? "online" : ""}`} />
        <SelectPopover
          size="xs"
          mono
          style={{ width: 132 }}
          disabled={isLive}
          value={providerId}
          options={providers.map((p) => {
            const pid = p.provider_id || p.id || "";
            return {
              value: pid,
              label: pid,
              statusDot: p.available ? "online" : "offline",
              badge: p.available ? "就绪" : "未装",
            };
          })}
          onChange={(val) => setProviderId(val)}
        />

        <SelectPopover
          size="xs"
          style={{ width: 96 }}
          disabled={isLive}
          value={supervisionMode}
          options={[
            { value: "dev", label: "开发模式" },
            { value: "triage", label: "分诊模式" },
          ]}
          onChange={(val) => setSupervisionMode(val as "triage" | "dev")}
        />

        <button
          type="button"
          className="btn btn-xs btn-ghost"
          title="策略与模型配置"
          onClick={() => setShowSettings((v) => !v)}
        >
          <Sliders size={12} />
        </button>

        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 5 }}>
          {!isLive && sessionId && (
            <button type="button" className="btn btn-xs" disabled={connecting} onClick={() => void handleResume()}>
              <RotateCcw size={11} />
              <span>续聊</span>
            </button>
          )}
          {!isLive ? (
            <button
              type="button"
              className="btn btn-xs btn-primary"
              disabled={connecting}
              onClick={() => void handleConnect()}
            >
              <Plug size={11} />
              <span>{connecting ? "连接中" : "新会话"}</span>
            </button>
          ) : (
            <button type="button" className="btn btn-xs btn-danger" onClick={() => void handleCloseSession()}>
              <PowerOff size={11} />
              <span>断开</span>
            </button>
          )}
        </div>
      </div>

      {/* Collapsible Config Tray */}
      {showSettings && (
        <div
          style={{
            padding: "8px 10px",
            borderBottom: "1px solid var(--border)",
            background: "var(--bg-input)",
            display: "flex",
            flexWrap: "wrap",
            gap: 8,
            alignItems: "center",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>权限:</span>
            <SelectPopover
              size="xs"
              style={{ width: 146 }}
              value={policy}
              options={[
                { value: "ask_all", label: "全部人工确认" },
                { value: "auto_wf_read", label: "自动放行 wf_* 只读" },
                { value: "auto_safe_all", label: "自动放行安全读" },
              ]}
              onChange={(val) => {
                setPolicy(val);
                if (sessionId && isLive) void api.setSessionPolicy(sessionId, val);
              }}
            />
          </div>
          {(detail?.config_options || []).map((opt: any) => {
            const isModelOpt = opt.id === "model" || opt.category === "model";
            return (
              <div key={opt.id} style={{ display: "flex", alignItems: "center", gap: 5 }}>
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{opt.name}:</span>
                {isModelOpt ? (
                  <ModelPickerPopover
                    option={opt}
                    placement="down"
                    maxWidth={168}
                    onSelect={(val, label) => {
                      if (!sessionId) return;
                      void api
                        .setSessionConfig(sessionId, opt.id, val)
                        .then((updated: any) => {
                          setDetail((d) =>
                            d ? { ...d, config_options: updated?.config_options || d.config_options } : d
                          );
                          showToast(`已切换模型：${label}`, "ok");
                        })
                        .catch((err: any) => showToast(err?.message || "切换模型失败", "error"));
                    }}
                  />
                ) : (
                  (() => {
                    const flatOpts: SelectOption[] = [];
                    for (const entry of opt.options || []) {
                      if (Array.isArray(entry.options)) {
                        for (const sub of entry.options) {
                          flatOpts.push({ value: sub.value, label: sub.name, group: entry.name || entry.group });
                        }
                      } else {
                        flatOpts.push({
                          value: entry.value,
                          label: entry.value === "" && entry.name === "Provider default" ? "默认深度" : entry.name,
                        });
                      }
                    }
                    return (
                      <SelectPopover
                        size="xs"
                        style={{ width: 136 }}
                        value={opt.currentValue || ""}
                        options={flatOpts}
                        onChange={(val) => {
                          if (!sessionId) return;
                          void api
                            .setSessionConfig(sessionId, opt.id, val)
                            .then((updated: any) => {
                              setDetail((d) =>
                                d ? { ...d, config_options: updated?.config_options || d.config_options } : d
                              );
                            })
                            .catch((err: any) => showToast(err?.message || "切换配置失败", "error"));
                        }}
                      />
                    );
                  })()
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Stream Body */}
      <div
        ref={scrollRef}
        className="acp-stream"
        onScroll={() => {
          const el = scrollRef.current;
          if (!el) return;
          stickyRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
      >
        {messages.length === 0 && !streamBuf && (
          <div style={{ padding: "24px 12px", textAlign: "center", color: "var(--text-subtle)", fontSize: 12 }}>
            {stepId ? `已绑定节点 ${stepId}；直接输入指令即可实时监督或纠偏。` : "连接 ACP 后可实时监督与干预。"}
          </div>
        )}

        {messages.map((m, idx) => {
          if (m.role === "thought" || m.kind === "thought") {
            const exp = !!expandedThoughts[idx];
            return (
              <div key={idx} className="msg-bubble thought">
                <button
                  type="button"
                  style={{
                    border: "none",
                    background: "transparent",
                    color: "var(--text-muted)",
                    display: "flex",
                    alignItems: "center",
                    gap: 4,
                    cursor: "pointer",
                    padding: 0,
                    fontSize: 11.5,
                  }}
                  onClick={() => setExpandedThoughts((s) => ({ ...s, [idx]: !s[idx] }))}
                >
                  {exp ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <span>思考过程 ({m.content.length} 字符)</span>
                </button>
                {exp && <div style={{ marginTop: 6 }}>{m.content}</div>}
              </div>
            );
          }
          if (m.role === "tool" || m.kind === "tool_call") {
            return (
              <div key={idx} className="msg-bubble thought mono" style={{ fontSize: 11.5 }}>
                [工具] {m.content}
              </div>
            );
          }
          return (
            <div key={idx} className={`msg-bubble ${m.role === "user" ? "user" : ""}`}>
              <RichTextBlock
                text={m.content}
                onApplyPatch={m.role === "assistant" ? (p) => void handleApplyPatch(p) : undefined}
              />
            </div>
          );
        })}

        {thoughtBuf && (
          <div className="msg-bubble thought">
            <div style={{ fontSize: 11, marginBottom: 4 }}>思考中...</div>
            {thoughtBuf.slice(-400)}
          </div>
        )}

        {streamBuf && (
          <div className="msg-bubble">
            <RichTextBlock text={streamBuf} />
          </div>
        )}

        {permissions.map((perm) => (
          <div
            key={perm.request_id}
            className={`perm-card ${perm.privacy_warning ? "privacy-danger" : ""}`}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 12.5 }}>
              <AlertTriangle size={14} />
              <span>权限请求：{perm.title || perm.kind || perm.request_id}</span>
            </div>
            {perm.privacy_warning && (
              <div style={{ fontSize: 12, color: "var(--danger)", fontWeight: 500 }}>
                {perm.privacy_warning}
              </div>
            )}
            {perm.raw_input && Object.keys(perm.raw_input).length > 0 && (
              <pre
                className="mono"
                style={{
                  margin: 0,
                  padding: 6,
                  borderRadius: "var(--radius-control)",
                  background: "var(--bg-code)",
                  fontSize: 11,
                  overflowX: "auto",
                }}
              >
                {JSON.stringify(perm.raw_input, null, 2)}
              </pre>
            )}
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {perm.options.map((opt) => (
                <button
                  key={opt.optionId}
                  type="button"
                  className={`btn btn-xs ${opt.kind?.includes("reject") ? "btn-danger" : "btn-primary"}`}
                  onClick={() => sessionId && void api.resolvePermission(sessionId, perm.request_id, opt.optionId)}
                >
                  {opt.name}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>

      {/* Composer */}
      <div
        style={{
          display: "flex",
          gap: 6,
          padding: "8px 10px",
          borderTop: "1px solid var(--border)",
          background: "var(--bg-panel)",
        }}
      >
        <input
          className="input"
          placeholder="向当前 ACP 会话发送监督/纠偏指令（Enter 发送）..."
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void handleSend();
            }
          }}
        />
        {turning ? (
          <button
            type="button"
            className="btn btn-sm btn-danger"
            onClick={() => sessionId && void api.cancelSession(sessionId)}
          >
            <Square size={12} />
            <span>停止</span>
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={!draft.trim()}
            onClick={() => void handleSend()}
          >
            <Send size={12} />
            <span>发送</span>
          </button>
        )}
      </div>
    </div>
  );
};
