import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { FolderOpen, Loader2, Plug, Save, Terminal, X } from "lucide-react";
import { useRunStore } from "../stores/runStore";
import type { AcpProviderInfo, AcpProviderUpsertPayload } from "../types";
import { SelectPopover } from "./SelectPopover";

interface ProviderPreset {
  key: string;
  label: string;
  transport: "acp" | "cli";
  provider_id: string;
  display_label: string;
  description: string;
  command: string;
  args: string[];
  multiplex?: boolean;
  pass_mcp_servers?: boolean;
  prompt_mode?: "auto" | "arg" | "stdin";
  output_format?: "text" | "stream_json";
  model_flag?: string;
  models?: string[];
  triage_extra_args?: string[];
  startup_timeout_sec?: number;
}

const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    key: "trae-acp",
    label: "Trae CLI (ACP)",
    transport: "acp",
    provider_id: "trae-acp",
    display_label: "Trae CLI (traecli acp serve)",
    description: "字节官方 Trae CLI 标准 ACP v1 会话",
    command: "traecli",
    args: ["acp", "serve"],
    multiplex: false,
    pass_mcp_servers: true,
    startup_timeout_sec: 25,
  },
  {
    key: "codebuddy-acp",
    label: "CodeBuddy / WorkBuddy (ACP)",
    transport: "acp",
    provider_id: "codebuddy-acp",
    display_label: "CodeBuddy / WorkBuddy (codebuddy --acp)",
    description: "腾讯 CodeBuddy / WorkBuddy CLI 标准 ACP v1 会话",
    command: "codebuddy",
    args: ["--acp"],
    multiplex: false,
    pass_mcp_servers: true,
    startup_timeout_sec: 25,
  },
  {
    key: "claude-cli",
    label: "Claude Code (直连 CLI)",
    transport: "cli",
    provider_id: "claude-cli",
    display_label: "Claude Code CLI (直连)",
    description: "直接调用 claude -p --output-format stream-json，无需额外 ACP 适配器",
    command: "claude",
    args: ["-p", "{{prompt}}", "--output-format", "stream-json", "--verbose"],
    prompt_mode: "auto",
    output_format: "stream_json",
    model_flag: "--model",
    models: ["claude-sonnet-4-5", "claude-opus-4-1"],
    startup_timeout_sec: 25,
  },
  {
    key: "codex-cli",
    label: "Codex (直连 CLI)",
    transport: "cli",
    provider_id: "codex-cli",
    display_label: "Codex CLI (直连)",
    description: "直接调用 codex exec 执行非交互式任务并实时回传输出",
    command: "codex",
    args: ["exec", "{{prompt}}"],
    prompt_mode: "auto",
    output_format: "text",
    model_flag: "-m",
    models: [],
    startup_timeout_sec: 25,
  },
  {
    key: "gemini-cli",
    label: "Gemini (直连 CLI)",
    transport: "cli",
    provider_id: "gemini-cli",
    display_label: "Gemini CLI (直连)",
    description: "直接调用 gemini -p 执行提示词并流式输出",
    command: "gemini",
    args: ["-p", "{{prompt}}"],
    prompt_mode: "auto",
    output_format: "text",
    model_flag: "-m",
    models: [],
    startup_timeout_sec: 25,
  },
  {
    key: "codebuddy-cli",
    label: "CodeBuddy (直连 CLI)",
    transport: "cli",
    provider_id: "codebuddy-cli",
    display_label: "CodeBuddy CLI (直连)",
    description: "直接通过 codebuddy -p 非交互式模式运行",
    command: "codebuddy",
    args: ["-p", "{{prompt}}"],
    prompt_mode: "auto",
    output_format: "text",
    model_flag: "--model",
    models: [],
    startup_timeout_sec: 25,
  },
  {
    key: "custom-cli",
    label: "自定义 CLI / 脚本",
    transport: "cli",
    provider_id: "custom-cli",
    display_label: "自定义本地 CLI 引擎",
    description: "直连任意本地可执行文件或脚本（支持 {{prompt}} 传参或 stdin 管道）",
    command: "",
    args: ["{{prompt}}"],
    prompt_mode: "auto",
    output_format: "text",
    startup_timeout_sec: 20,
  },
];

interface AcpProviderModalProps {
  open: boolean;
  editing: AcpProviderInfo | null;
  saving: boolean;
  onClose: () => void;
  onSave: (payload: AcpProviderUpsertPayload, testAfterSave: boolean) => Promise<void>;
}

export const AcpProviderModal: React.FC<AcpProviderModalProps> = ({
  open,
  editing,
  saving,
  onClose,
  onSave,
}) => {
  const openFsPicker = useRunStore((s) => s.openFsPicker);

  const [providerId, setProviderId] = useState("");
  const [label, setLabel] = useState("");
  const [description, setDescription] = useState("");
  const [transport, setTransport] = useState<"acp" | "cli">("acp");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [triageArgsText, setTriageArgsText] = useState("");
  const [envText, setEnvText] = useState("");
  const [multiplex, setMultiplex] = useState(false);
  const [passMcp, setPassMcp] = useState(true);
  const [promptMode, setPromptMode] = useState<"auto" | "arg" | "stdin">("auto");
  const [outputFormat, setOutputFormat] = useState<"text" | "stream_json">("text");
  const [modelFlag, setModelFlag] = useState("");
  const [modelsText, setModelsText] = useState("");
  const [multiTurnHistory, setMultiTurnHistory] = useState(true);
  const [versionArgsText, setVersionArgsText] = useState("");
  const [timeoutSec, setTimeoutSec] = useState(25);
  const [enabled, setEnabled] = useState(true);
  const [activePreset, setActivePreset] = useState<string>("");

  useEffect(() => {
    if (!open) return;
    if (editing) {
      setActivePreset("");
      setProviderId(editing.provider_id || editing.id || "");
      setLabel(editing.label || editing.name || editing.provider_id || "");
      setDescription(editing.description || "");
      setTransport(editing.transport === "cli" ? "cli" : "acp");
      setCommand(editing.command || "");
      setArgsText((editing.args || []).join("\n"));
      setTriageArgsText((editing.triage_extra_args || []).join(" "));
      setEnvText(
        Object.entries(editing.env || {})
          .map(([k, v]) => `${k}=${v}`)
          .join("\n")
      );
      setMultiplex(Boolean(editing.multiplex));
      setPassMcp(editing.pass_mcp_servers !== false);
      setPromptMode(editing.prompt_mode || "auto");
      setOutputFormat(editing.output_format || "text");
      setModelFlag(editing.model_flag || "");
      setModelsText((editing.models || []).join("\n"));
      setMultiTurnHistory(editing.multi_turn_history !== false);
      setVersionArgsText((editing.version_args || []).join(" "));
      setTimeoutSec(editing.startup_timeout_sec || 25);
      setEnabled(editing.enabled !== false);
    } else {
      setActivePreset("");
      setProviderId("");
      setLabel("");
      setDescription("");
      setTransport("acp");
      setCommand("");
      setArgsText("");
      setTriageArgsText("");
      setEnvText("");
      setMultiplex(false);
      setPassMcp(true);
      setPromptMode("auto");
      setOutputFormat("text");
      setModelFlag("");
      setModelsText("");
      setMultiTurnHistory(true);
      setVersionArgsText("");
      setTimeoutSec(25);
      setEnabled(true);
    }
  }, [open, editing]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector(".sp-popover, .model-picker-popover")) return;
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const applyPreset = (preset: ProviderPreset) => {
    setActivePreset(preset.key);
    setProviderId(preset.provider_id);
    setLabel(preset.display_label);
    setDescription(preset.description);
    setTransport(preset.transport);
    setCommand(preset.command);
    setArgsText(preset.args.join("\n"));
    setTriageArgsText((preset.triage_extra_args || []).join(" "));
    setMultiplex(Boolean(preset.multiplex));
    setPassMcp(preset.pass_mcp_servers !== false);
    setPromptMode(preset.prompt_mode || "auto");
    setOutputFormat(preset.output_format || "text");
    setModelFlag(preset.model_flag || "");
    setModelsText((preset.models || []).join("\n"));
    setMultiTurnHistory(true);
    setTimeoutSec(preset.startup_timeout_sec || 25);
    setEnabled(true);
  };

  const buildPayload = (): AcpProviderUpsertPayload | null => {
    const pid = providerId.trim();
    const cmd = command.trim();
    if (!pid) return null;
    if (!cmd && pid !== "mock-acp") return null;

    const args = argsText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const triage_extra_args = triageArgsText
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const version_args = versionArgsText
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const models = modelsText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const env: Record<string, string> = {};
    for (const line of envText.split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx > 0) {
        const k = line.slice(0, idx).trim();
        if (k) env[k] = line.slice(idx + 1).trim();
      }
    }

    return {
      provider_id: pid,
      label: label.trim() || pid,
      description: description.trim(),
      enabled,
      transport,
      command: cmd,
      args,
      triage_extra_args,
      env,
      multiplex: transport === "acp" ? multiplex : false,
      pass_mcp_servers: transport === "acp" ? passMcp : false,
      prompt_mode: promptMode,
      output_format: outputFormat,
      model_flag: modelFlag.trim() || null,
      models,
      default_model: models[0] || null,
      multi_turn_history: multiTurnHistory,
      version_args,
      startup_timeout_sec: Math.max(5, Math.min(120, Number(timeoutSec) || 25)),
    };
  };

  const submit = (testAfterSave: boolean) => {
    const payload = buildPayload();
    if (!payload) return;
    void onSave(payload, testAfterSave);
  };

  const isEdit = Boolean(editing);
  const canSubmit = Boolean(providerId.trim() && (command.trim() || providerId.trim() === "mock-acp"));

  return createPortal(
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card ade-provider-modal"
        role="dialog"
        aria-modal="true"
        aria-label={isEdit ? "编辑 Agent 引擎" : "新建 Agent 引擎或 CLI 绑定"}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3>{isEdit ? `配置引擎 · ${editing?.label || editing?.provider_id}` : "新建 ACP 引擎 / 直连 CLI 绑定"}</h3>
          <button type="button" className="ade-icon-btn" aria-label="关闭" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body" style={{ overflowY: "auto", maxHeight: "74vh" }}>
          {/* Quick-fill Preset Strip (Create Mode) */}
          {!isEdit && (
            <div style={{ marginBottom: 14 }}>
              <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginBottom: 6 }}>
                快捷模板（一键填充常用 ACP 引擎或直连 CLI 参数）
              </div>
              <div className="ade-preset-strip">
                {PROVIDER_PRESETS.map((p) => (
                  <button
                    key={p.key}
                    type="button"
                    className={`ade-preset-chip ${activePreset === p.key ? "active" : ""}`}
                    onClick={() => applyPreset(p)}
                  >
                    {p.transport === "cli" ? <Terminal size={11} /> : <Plug size={11} />}
                    <span>{p.label}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Transport Switch: Standard ACP vs Direct CLI */}
          <div style={{ marginBottom: 14, display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <span style={{ fontSize: 12, fontWeight: 500, color: "var(--text-secondary)" }}>接入方式</span>
              <div className="ag-seg-pill" role="radiogroup" aria-label="引擎接入方式">
                <button
                  type="button"
                  className={`ag-seg-opt ${transport === "acp" ? "active" : ""}`}
                  onClick={() => setTransport("acp")}
                >
                  <Plug size={12} />
                  <span>标准 ACP 协议</span>
                </button>
                <button
                  type="button"
                  className={`ag-seg-opt ${transport === "cli" ? "active" : ""}`}
                  onClick={() => setTransport("cli")}
                >
                  <Terminal size={12} />
                  <span>直接调用 CLI</span>
                </button>
              </div>
            </div>
            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              {transport === "acp"
                ? "通过 stdio JSON-RPC (ACP v1) 长连接接入，支持多路复用、动态模型探测、工具权限审批与 MCP 自动挂载。"
                : "直接调用任意非交互式 CLI（如 claude -p / codex exec / gemini -p / 自定义脚本），支持 {{prompt}} 参数或 stdin 管道、实时流式回传与多轮上下文。"}
            </div>
          </div>

          <div className="ade-mcp-form-grid">
            <label className="ade-mcp-field">
              <span>引擎 ID（唯一英文标识）</span>
              <input
                className="input mono"
                placeholder="如 trae-acp / codebuddy-acp / claude-cli"
                value={providerId}
                readOnly={isEdit}
                onChange={(e) => setProviderId(e.target.value)}
              />
            </label>

            <label className="ade-mcp-field">
              <span>显示名称</span>
              <input
                className="input"
                placeholder="如 Trae CLI 或 Claude Code (直连)"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </label>

            <label className="ade-mcp-field">
              <span>启动命令（command 或绝对路径）</span>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  className="input mono"
                  style={{ flex: 1, minWidth: 0 }}
                  placeholder={transport === "acp" ? "如 traecli / codebuddy / agy / dsh" : "如 claude / codex / gemini / python"}
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  title="选择本机可执行文件"
                  onClick={() =>
                    openFsPicker({
                      title: "选择本机 CLI 可执行文件",
                      mode: "file",
                      onPick: (picked) => setCommand(picked),
                    })
                  }
                >
                  <FolderOpen size={13} />
                </button>
              </div>
            </label>

            <label className="ade-mcp-field">
              <span>启动 / 探测超时（秒）</span>
              <input
                type="number"
                min={5}
                max={120}
                className="input mono"
                value={timeoutSec}
                onChange={(e) => setTimeoutSec(Number(e.target.value) || 25)}
              />
            </label>

            <label className="ade-mcp-field" style={{ gridColumn: "1 / -1" }}>
              <span>简介说明（可选）</span>
              <input
                className="input"
                placeholder="简要说明该引擎或 CLI 的用途与特点"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>

            <label className="ade-mcp-field">
              <span>
                {transport === "acp"
                  ? "启动参数（每行一个 arg）"
                  : "CLI 参数（每行一个，可用 {{prompt}} / {{model}} / {{cwd}}）"}
              </span>
              <textarea
                className="input mono"
                rows={4}
                placeholder={
                  transport === "acp"
                    ? "acp\nserve"
                    : "-p\n{{prompt}}\n--output-format\nstream-json\n--verbose"
                }
                value={argsText}
                onChange={(e) => setArgsText(e.target.value)}
              />
            </label>

            <label className="ade-mcp-field">
              <span>环境变量（每行 KEY=VALUE，可选）</span>
              <textarea
                className="input mono"
                rows={4}
                placeholder={"ANTHROPIC_BASE_URL=https://...\nHTTP_PROXY=http://127.0.0.1:7890"}
                value={envText}
                onChange={(e) => setEnvText(e.target.value)}
              />
            </label>

            {transport === "acp" ? (
              <>
                <label className="ade-mcp-field">
                  <span>只读排障额外参数（空格分隔，可选）</span>
                  <input
                    className="input mono"
                    placeholder="如 --sandbox"
                    value={triageArgsText}
                    onChange={(e) => setTriageArgsText(e.target.value)}
                  />
                </label>

                <div className="ade-mcp-field" style={{ justifyContent: "center", gap: 8 }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--text)", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={multiplex}
                      onChange={(e) => setMultiplex(e.target.checked)}
                    />
                    <span>启用长连接多路复用池 (multiplex)</span>
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--text)", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={passMcp}
                      onChange={(e) => setPassMcp(e.target.checked)}
                    />
                    <span>自动向会话挂载本地 MCP 服务</span>
                  </label>
                </div>
              </>
            ) : (
              <>
                <div className="ade-mcp-field">
                  <span>提示词传递方式</span>
                  <SelectPopover
                    size="md"
                    minMenuWidth={300}
                    ariaLabel="提示词传递方式"
                    value={promptMode}
                    options={[
                      { value: "auto", label: "自动（含 {{prompt}} 走参数，超长或未写走 stdin）" },
                      { value: "arg", label: "命令行参数（{{prompt}}）" },
                      { value: "stdin", label: "标准输入管道（stdin）" },
                    ]}
                    onChange={(val) => setPromptMode(val as "auto" | "arg" | "stdin")}
                  />
                </div>

                <div className="ade-mcp-field">
                  <span>输出流解析格式</span>
                  <SelectPopover
                    size="md"
                    minMenuWidth={260}
                    ariaLabel="输出流解析格式"
                    value={outputFormat}
                    options={[
                      { value: "text", label: "纯文本实时流 (text)" },
                      { value: "stream_json", label: "NDJSON 事件流 (stream-json)" },
                    ]}
                    onChange={(val) => setOutputFormat(val as "text" | "stream_json")}
                  />
                </div>

                <label className="ade-mcp-field">
                  <span>模型切换标志（可选，如 --model 或 -m）</span>
                  <input
                    className="input mono"
                    placeholder="如 --model 或 -m"
                    value={modelFlag}
                    onChange={(e) => setModelFlag(e.target.value)}
                  />
                </label>

                <label className="ade-mcp-field">
                  <span>版本探测参数（默认 --version）</span>
                  <input
                    className="input mono"
                    placeholder="--version"
                    value={versionArgsText}
                    onChange={(e) => setVersionArgsText(e.target.value)}
                  />
                </label>

                <label className="ade-mcp-field">
                  <span>可选模型列表（每行一个，可选，供弹窗切换）</span>
                  <textarea
                    className="input mono"
                    rows={3}
                    placeholder={"claude-sonnet-4-5\nclaude-opus-4-1"}
                    value={modelsText}
                    onChange={(e) => setModelsText(e.target.value)}
                  />
                </label>

                <div className="ade-mcp-field" style={{ justifyContent: "center", gap: 8 }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--text)", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={multiTurnHistory}
                      onChange={(e) => setMultiTurnHistory(e.target.checked)}
                    />
                    <span>自动折叠历史轮次实现多轮对话</span>
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--text)", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(e) => setEnabled(e.target.checked)}
                    />
                    <span>保存后立即启用</span>
                  </label>
                </div>
              </>
            )}
          </div>

          <div className="ade-mcp-form-footer">
            <span className="ade-mcp-readonly-hint">
              配置持久化到 <code className="mono">registry/custom_providers.json</code>，保存后立即可用于对话与工作流。
            </span>
            <div className="ade-mcp-form-actions">
              <button type="button" className="btn btn-sm btn-secondary" onClick={onClose}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                disabled={saving || !canSubmit}
                onClick={() => submit(false)}
              >
                {saving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
                <span>仅保存</span>
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={saving || !canSubmit}
                onClick={() => submit(true)}
              >
                {saving ? <Loader2 size={13} className="spin" /> : <Plug size={13} />}
                <span>保存并测试</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};
