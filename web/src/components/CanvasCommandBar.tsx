import React, { useEffect, useRef, useState } from "react";
import { AlertCircle, ArrowUp, Check, CheckCircle2, Loader2, Sparkles, Wand2, X } from "lucide-react";
import { api } from "../api/client";
import { SelectPopover } from "./SelectPopover";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import type { CopilotProposal } from "../types";

const QUICK_NODE_OPS = [
  { label: "加并行扇出", text: "基于当前选中节点补充一个 AI 并行扇出节点并自动排版" },
  { label: "加 AI 规划路由", text: "在当前流程加入 AI 动态规划路由节点按输入分流" },
  { label: "开启脚本自愈", text: "为脚本节点开启 AI 失败自动自愈闭环" },
];

export const CanvasCommandBar: React.FC = () => {
  const open = useGraphStore((s) => s.commandBarOpen);
  const setOpen = useGraphStore((s) => s.setCommandBarOpen);
  const activeGraph = useGraphStore((s) => s.activeGraph);
  const selectedNodeId = useGraphStore((s) => s.selectedNodeId);
  const validation = useGraphStore((s) => s.validation);
  const applyCopilotGraph = useGraphStore((s) => s.applyCopilotGraph);

  const overview = useRunStore((s) => s.overview);
  const showToast = useRunStore((s) => s.showToast);

  const providers = overview?.acp_providers || [];
  const defaultPid = overview?.default_provider_id || providers[0]?.provider_id || "agy-acp";

  const [providerId, setProviderId] = useState("");
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState("");
  const [error, setError] = useState("");
  const [proposal, setProposal] = useState<CopilotProposal | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!providerId && defaultPid) setProviderId(defaultPid);
  }, [defaultPid, providerId]);

  useEffect(() => {
    if (open) {
      setError("");
      setReply("");
      setProposal(null);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  if (!open || !activeGraph) return null;

  const selectedNode = activeGraph.nodes.find((n) => n.id === selectedNodeId) || null;
  const currentPid = providerId || defaultPid;

  const runCommand = async (rawPrompt?: string, overridePid?: string) => {
    const text = (rawPrompt ?? input).trim();
    if (!text || busy) return;
    const pid = overridePid || currentPid;
    if (overridePid) setProviderId(overridePid);
    setBusy(true);
    setError("");
    setReply("");
    setProposal(null);

    const focusedPrompt = selectedNode
      ? `【就地编辑聚焦节点】\`${selectedNode.id}\`（${selectedNode.name}，kind=${selectedNode.kind}）\n${text}`
      : text;

    let sid = "";
    try {
      const created = await api.createCopilotSession(pid);
      sid = created.session_id;
      const res = await api.chatCopilot(sid, {
        message: focusedPrompt,
        graph: activeGraph,
        validation_issues: validation?.issues || [],
        wait: true,
      });
      if (!res.ok) {
        setError(res.error || "执行失败");
      } else {
        setReply(
          String(res.reply || "")
            .replace(/```(?:wf_graph_patch|wf_graph_replace)[\s\S]*?```/gi, "")
            .trim()
        );
        if (res.proposal) setProposal(res.proposal);
      }
    } catch (err: any) {
      setError(err?.message || "请求失败");
    } finally {
      if (sid) void api.closeCopilot(sid).catch(() => {});
      setBusy(false);
    }
  };

  return (
    <div className="cmdk-backdrop" onClick={() => !busy && setOpen(false)}>
      <div className="cmdk-card" onClick={(e) => e.stopPropagation()}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "10px 12px",
            borderBottom: "1px solid var(--border)",
          }}
        >
          <Sparkles size={15} style={{ color: "var(--violet)", flexShrink: 0 }} />
          {selectedNode && (
            <span className="ctx-chip mono" style={{ flexShrink: 0 }}>
              @{selectedNode.id}
            </span>
          )}
          <input
            ref={inputRef}
            style={{
              flex: 1,
              border: "none",
              background: "transparent",
              color: "var(--text)",
              fontSize: 13,
              outline: "none",
            }}
            placeholder={
              selectedNode
                ? `告诉 AI 如何改造节点「${selectedNode.name}」...`
                : "直接输入指令就地改造当前画布（Enter 执行，Esc 关闭）..."
            }
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !busy) setOpen(false);
              if (e.key === "Enter") {
                e.preventDefault();
                void runCommand();
              }
            }}
          />
          <SelectPopover
            size="pill"
            mono
            preferDirection="down"
            value={currentPid}
            options={providers.map((p) => {
              const pid = p.provider_id || p.id || "";
              return { value: pid, label: pid, statusDot: p.available ? "online" : "offline", disabled: !p.available };
            })}
            onChange={(val) => setProviderId(val)}
          />
          <button
            type="button"
            className="composer-send-btn"
            disabled={!input.trim() || busy}
            onClick={() => void runCommand()}
          >
            {busy ? <Loader2 size={13} className="spin" /> : <ArrowUp size={14} />}
          </button>
          <button type="button" className="btn btn-xs btn-ghost" onClick={() => setOpen(false)}>
            <X size={14} />
          </button>
        </div>

        {/* Quick Actions when idle */}
        {!busy && !reply && !error && !proposal && (
          <div style={{ padding: "8px 12px", display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span style={{ fontSize: 11, color: "var(--text-subtle)" }}>快捷改造：</span>
            {QUICK_NODE_OPS.map((op) => (
              <button
                key={op.label}
                type="button"
                className="btn btn-xs"
                onClick={() => {
                  setInput(op.text);
                  void runCommand(op.text);
                }}
              >
                <Wand2 size={11} style={{ color: "var(--violet)" }} />
                <span>{op.label}</span>
              </button>
            ))}
          </div>
        )}

        {busy && (
          <div style={{ padding: "12px 14px", display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: "var(--text-secondary)" }}>
            <Loader2 size={14} className="spin" style={{ color: "var(--violet)" }} />
            <span>{currentPid} 正在生成画布变更并做静态校验...</span>
          </div>
        )}

        {error && (
          <div style={{ padding: "10px 12px" }}>
            <div className="agent-error-card">
              <div style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--danger)", fontWeight: 600 }}>
                <AlertCircle size={13} />
                <span>{currentPid} 执行失败</span>
              </div>
              <div className="mono" style={{ fontSize: 11, wordBreak: "break-all" }}>{error}</div>
              <div style={{ display: "flex", gap: 6 }}>
                {providers
                  .filter((p) => (p.provider_id || p.id) !== currentPid && p.available)
                  .slice(0, 2)
                  .map((p) => {
                    const alt = p.provider_id || p.id || "";
                    return (
                      <button
                        key={alt}
                        type="button"
                        className="btn btn-xs btn-tinted"
                        onClick={() => void runCommand(input, alt)}
                      >
                        切换至 {alt} 重试
                      </button>
                    );
                  })}
              </div>
            </div>
          </div>
        )}

        {(reply || proposal) && (
          <div style={{ padding: "10px 12px 12px", display: "flex", flexDirection: "column", gap: 8 }}>
            {reply && <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>{reply}</div>}
            {proposal?.next_graph && (
              <div className="proposal-card" style={{ marginTop: 0 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                  <span style={{ fontWeight: 600, fontSize: 12 }}>{proposal.diff?.summary_text || "画布变更就绪"}</span>
                  {proposal.validation && (
                    <span className={`badge ${proposal.validation.valid ? "badge-emerald" : "badge-danger"}`}>
                      <CheckCircle2 size={10} />
                      <span>{proposal.validation.valid ? "校验通过" : "有错误"}</span>
                    </span>
                  )}
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                  <button type="button" className="btn btn-xs" onClick={() => setOpen(false)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-primary"
                    onClick={() => {
                      applyCopilotGraph(proposal.next_graph!, proposal.validation || null);
                      showToast(`已应用变更：${proposal.diff?.summary_text || "画布已更新"}`, "ok");
                      setOpen(false);
                    }}
                  >
                    <Check size={12} />
                    <span>应用到画布</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
