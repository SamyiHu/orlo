import React, { useEffect, useRef, useState } from "react";
import {
  FolderOpen,
  ImagePlus,
  Loader2,
  Pencil,
  Plug,
  RotateCcw,
  Save,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { useI18n } from "../i18n";
import { useRunStore } from "../stores/runStore";
import type { AcpProviderInfo, AcpProviderUpsertPayload } from "../types";
import {
  PROVIDER_ICON_PRESETS,
  fileToProviderIconDataUrl,
  resolveProviderDisplayName,
} from "../utils/providerIdentity";
import { HarnessAvatar } from "./HarnessAvatar";
import { ModalDialog } from "./ModalDialog";
import { SelectPopover } from "./SelectPopover";

interface ProviderPreset {
  key: string;
  label: string;
  transport: "acp" | "cli";
  provider_id: string;
  display_label: string;
  icon?: string;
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
    label: "Trae (ACP)",
    transport: "acp",
    provider_id: "trae-acp",
    display_label: "Trae",
    icon: "preset:trae",
    description: "字节官方 Trae CLI 标准 ACP v1 会话",
    command: "traecli",
    args: ["acp", "serve"],
    multiplex: false,
    pass_mcp_servers: true,
    startup_timeout_sec: 25,
  },
  {
    key: "codebuddy-acp",
    label: "CodeBuddy (ACP)",
    transport: "acp",
    provider_id: "codebuddy-acp",
    display_label: "CodeBuddy",
    icon: "preset:codebuddy",
    description: "腾讯 CodeBuddy / WorkBuddy CLI 标准 ACP v1 会话",
    command: "codebuddy",
    args: ["--acp"],
    multiplex: false,
    pass_mcp_servers: true,
    startup_timeout_sec: 25,
  },
  {
    key: "claude-cli",
    label: "Claude Code (直连)",
    transport: "cli",
    provider_id: "claude-cli",
    display_label: "Claude Code",
    icon: "preset:claude",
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
    label: "Codex (直连)",
    transport: "cli",
    provider_id: "codex-cli",
    display_label: "Codex",
    icon: "preset:codex",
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
    label: "Gemini (直连)",
    transport: "cli",
    provider_id: "gemini-cli",
    display_label: "Gemini",
    icon: "preset:agy",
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
    key: "custom-cli",
    label: "自定义 CLI / 脚本",
    transport: "cli",
    provider_id: "custom-cli",
    display_label: "自定义引擎",
    icon: "preset:terminal",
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
  const { isEn, pick } = useI18n();
  const openFsPicker = useRunStore((s) => s.openFsPicker);
  const showToast = useRunStore((s) => s.showToast);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [providerId, setProviderId] = useState("");
  const [label, setLabel] = useState("");
  const [customIcon, setCustomIcon] = useState<string>("");
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [badgeInput, setBadgeInput] = useState("");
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
    setIconPickerOpen(false);
    if (editing) {
      const pid = editing.provider_id || editing.id || "";
      const friendly = resolveProviderDisplayName(pid, [editing], isEn);
      const ic = String(editing.icon || "").trim();
      setActivePreset("");
      setProviderId(pid);
      setLabel(friendly);
      setCustomIcon(ic);
      setBadgeInput(ic.startsWith("text:") ? ic.slice(5) : "");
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
      setCustomIcon("");
      setBadgeInput("");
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
  }, [open, editing, isEn]);

  if (!open) return null;

  const applyPreset = (preset: ProviderPreset) => {
    setActivePreset(preset.key);
    setProviderId(preset.provider_id);
    setLabel(preset.display_label);
    setCustomIcon(preset.icon || "");
    setBadgeInput("");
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

  const handleUploadIcon = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const dataUrl = await fileToProviderIconDataUrl(file);
      setCustomIcon(dataUrl);
      setBadgeInput("");
    } catch (err: any) {
      showToast(err?.message || pick("读取图标失败", "Failed to load icon"), "error");
    }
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
      label: label.trim() || resolveProviderDisplayName(pid, null, isEn),
      icon: customIcon.trim() || null,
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
  const headerName = label.trim() || resolveProviderDisplayName(providerId, editing ? [editing] : null, isEn);

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      ariaLabel={isEdit ? pick(`配置引擎 · ${headerName}`, `Configure Engine · ${headerName}`) : pick("新建引擎或 CLI 绑定", "New Engine / CLI Binding")}
      testId="acp-provider-modal"
    >
      <div className="modal-card ade-provider-modal">
        <div className="modal-header">
          <h3 style={{ margin: 0, textWrap: "balance" }}>
            {isEdit
              ? pick(`配置引擎 · ${headerName}`, `Configure Engine · ${headerName}`)
              : pick("新建 AI 引擎 / CLI 绑定", "New AI Engine / CLI Binding")}
          </h3>
          <button type="button" className="ade-icon-btn" aria-label={pick("关闭", "Close")} onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body ade-prov-modal-body">
          {/* Quick-fill Preset Strip (Create Mode Only) */}
          {!isEdit && (
            <div className="ade-prov-presets-block">
              <div className="ade-prov-sub-label">
                {pick("快捷模板（一键填充常用引擎参数）", "Quick Templates")}
              </div>
              <div className="ade-preset-strip">
                {PROVIDER_PRESETS.map((p) => (
                  <button
                    key={p.key}
                    type="button"
                    className={`ade-preset-chip ${activePreset === p.key ? "active" : ""}`}
                    onClick={() => applyPreset(p)}
                  >
                    <HarnessAvatar providerId={p.provider_id} icon={p.icon} size={13} />
                    <span>{p.label}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Section 1: Identity Hero Card (Custom Icon + Display Name + Transport Switch) */}
          <div className="ade-prov-identity-card">
            <div className="ade-prov-identity-top">
              <button
                type="button"
                className={`ade-prov-avatar-btn ${iconPickerOpen ? "is-open" : ""}`}
                data-testid="provider-icon-trigger"
                title={pick("点击自定义引擎图标（支持矢量预设、本地图片或字符徽章）", "Customize engine icon")}
                aria-expanded={iconPickerOpen}
                onClick={() => setIconPickerOpen((v) => !v)}
              >
                <HarnessAvatar
                  providerId={providerId || "generic"}
                  icon={customIcon || null}
                  size={24}
                />
                <span className="ade-prov-avatar-edit-dot" aria-hidden="true">
                  <Pencil size={9.5} />
                </span>
              </button>

              <div className="ade-prov-identity-main">
                <div className="ade-prov-identity-row1">
                  {isEdit ? (
                    <div className="ade-prov-id-meta">
                      <span className="ade-prov-id-pill mono" title={pick("内部唯一引擎 ID", "Engine ID")}>
                        {providerId}
                      </span>
                      <span className="ade-prov-transport-hint">
                        {transport === "acp"
                          ? pick("ACP v1 长连接协议", "Standard ACP v1")
                          : pick("非交互式直连 CLI", "Direct CLI")}
                      </span>
                    </div>
                  ) : (
                    <span className="ade-prov-sub-label" style={{ margin: 0 }}>
                      {pick("引擎名称、标识与接入协议", "Engine Identity & Protocol")}
                    </span>
                  )}

                  <div className="ag-seg-pill" role="radiogroup" aria-label={pick("引擎接入方式", "Transport")}>
                    <button
                      type="button"
                      className={`ag-seg-opt ${transport === "acp" ? "active" : ""}`}
                      onClick={() => setTransport("acp")}
                    >
                      <Plug size={11.5} />
                      <span>{pick("ACP 协议", "ACP")}</span>
                    </button>
                    <button
                      type="button"
                      className={`ag-seg-opt ${transport === "cli" ? "active" : ""}`}
                      onClick={() => setTransport("cli")}
                    >
                      <Terminal size={11.5} />
                      <span>{pick("直连 CLI", "CLI")}</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div className={isEdit ? "ade-prov-name-single" : "ade-prov-name-dual"}>
              <label className="ade-prov-field">
                <span>{pick("显示名称（界面对话头与选择器展示）", "Display Name")}</span>
                <input
                  className="input"
                  data-testid="provider-display-name-input"
                  placeholder={pick("如 Antigravity / DeepSeek / Claude Code", "e.g. Antigravity / DeepSeek")}
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                />
              </label>
              {!isEdit && (
                <label className="ade-prov-field">
                  <span>{pick("引擎 ID（英文唯一标识）", "Engine ID")}</span>
                  <input
                    className="input mono"
                    data-testid="provider-id-input"
                    placeholder={pick("如 my-agent-acp / claude-cli", "e.g. my-agent-acp")}
                    value={providerId}
                    onChange={(e) => setProviderId(e.target.value)}
                  />
                </label>
              )}
            </div>

            {iconPickerOpen && (
              <div className="ade-prov-icon-studio" data-testid="provider-icon-studio">
                <div className="ade-prov-icon-studio-head">
                  <span className="ade-prov-icon-studio-title">
                    <Sparkles size={12} aria-hidden="true" />
                    <span>{pick("自定义引擎图标", "Custom Engine Icon")}</span>
                  </span>
                  <div className="ade-prov-icon-studio-tools">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/png,image/webp,image/jpeg,image/gif,image/x-icon"
                      style={{ display: "none" }}
                      onChange={(e) => void handleUploadIcon(e)}
                    />
                    <button
                      type="button"
                      className="btn btn-xs btn-secondary"
                      data-testid="provider-icon-upload-btn"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <ImagePlus size={11.5} />
                      <span>{pick("上传图片", "Upload Image")}</span>
                    </button>
                    <input
                      className="input ade-prov-badge-input"
                      maxLength={2}
                      placeholder={pick("字/Emoji", "AB")}
                      aria-label={pick("1-2 字字符或 Emoji 图标", "1-2 char monogram or emoji")}
                      value={badgeInput}
                      onChange={(e) => {
                        const v = e.target.value;
                        setBadgeInput(v);
                        setCustomIcon(v.trim() ? `text:${v.trim()}` : "");
                      }}
                    />
                    {customIcon && (
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        onClick={() => {
                          setCustomIcon("");
                          setBadgeInput("");
                        }}
                      >
                        <RotateCcw size={11} />
                        <span>{pick("默认", "Reset")}</span>
                      </button>
                    )}
                  </div>
                </div>
                <div className="ade-prov-icon-grid" role="radiogroup" aria-label={pick("预设矢量图标", "Preset Icons")}>
                  {PROVIDER_ICON_PRESETS.map((opt) => {
                    const active = customIcon === opt.value;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        data-testid={`provider-icon-opt-${opt.id}`}
                        className={`ade-orch-icon-opt ${active ? "active" : ""}`}
                        title={isEn ? opt.labelEn : opt.label}
                        onClick={() => {
                          setCustomIcon(opt.value);
                          setBadgeInput("");
                        }}
                      >
                        <HarnessAvatar providerId={providerId || "generic"} icon={opt.value} size={15} />
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Section 2: Command, Timeout & Description */}
          <div className="ade-prov-section">
            <div className="ade-prov-cmd-row">
              <label className="ade-prov-field" style={{ flex: 1, minWidth: 0 }}>
                <span>{pick("启动命令（可执行文件名或绝对路径）", "Executable Command or Path")}</span>
                <div className="ade-prov-input-with-btn">
                  <input
                    className="input mono"
                    placeholder={transport === "acp" ? "agy / dsh / traecli / codebuddy" : "claude / codex / gemini / python"}
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                  />
                  <button
                    type="button"
                    className="ade-prov-browse-btn"
                    title={pick("浏览本机可执行文件", "Browse local executable")}
                    aria-label={pick("浏览本机可执行文件", "Browse local executable")}
                    onClick={() =>
                      openFsPicker({
                        title: pick("选择本机 CLI 可执行文件", "Select CLI Executable"),
                        mode: "file",
                        onPick: (picked) => setCommand(picked),
                      })
                    }
                  >
                    <FolderOpen size={13.5} />
                  </button>
                </div>
              </label>

              <label className="ade-prov-field ade-prov-timeout-field">
                <span>{pick("探测超时", "Timeout")}</span>
                <div className="ade-prov-unit-input">
                  <input
                    type="number"
                    min={5}
                    max={120}
                    className="input mono"
                    value={timeoutSec}
                    onChange={(e) => setTimeoutSec(Number(e.target.value) || 25)}
                  />
                  <span className="ade-prov-unit">{pick("秒", "s")}</span>
                </div>
              </label>
            </div>

            <label className="ade-prov-field">
              <span>{pick("简介说明（可选）", "Description (optional)")}</span>
              <input
                className="input"
                placeholder={pick("简要说明该引擎或 CLI 的用途、接入模型或备注", "Short note on usage or connected models")}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>
          </div>

          {/* Section 3: Arguments & Environment Variables */}
          <div className="ade-prov-two-col">
            <label className="ade-prov-field">
              <span>
                {transport === "acp"
                  ? pick("启动参数（每行一个 arg）", "Startup Args (one per line)")
                  : pick("CLI 参数（支持 {{prompt}} / {{model}}）", "CLI Args ({{prompt}} / {{model}})")}
              </span>
              <textarea
                className="input textarea ade-prov-codearea mono"
                rows={3}
                placeholder={transport === "acp" ? "acp" : "-p\n{{prompt}}\n--output-format\nstream-json"}
                value={argsText}
                onChange={(e) => setArgsText(e.target.value)}
              />
            </label>

            <label className="ade-prov-field">
              <span>{pick("环境变量（每行 KEY=VALUE，可选）", "Environment Variables (KEY=VALUE)")}</span>
              <textarea
                className="input textarea ade-prov-codearea mono"
                rows={3}
                placeholder={"ANTHROPIC_BASE_URL=https://...\nHTTP_PROXY=http://127.0.0.1:7890"}
                value={envText}
                onChange={(e) => setEnvText(e.target.value)}
              />
            </label>
          </div>

          {/* Section 4: Transport-Specific Capabilities & Guardrails */}
          {transport === "acp" ? (
            <div className="ade-prov-cap-panel">
              <div className="ade-prov-cap-toggles">
                <label className="ade-prov-toggle-card">
                  <div className="ade-prov-toggle-copy">
                    <span className="ade-prov-toggle-title">{pick("长连接多路复用池", "Multiplex Connection Pool")}</span>
                    <span className="ade-prov-toggle-sub">{pick("复用常驻 ACP 进程，消除多轮冷启动耗时", "Reuse warm ACP process across sessions")}</span>
                  </div>
                  <span className="ade-switch">
                    <input
                      type="checkbox"
                      checked={multiplex}
                      onChange={(e) => setMultiplex(e.target.checked)}
                    />
                  </span>
                </label>

                <label className="ade-prov-toggle-card">
                  <div className="ade-prov-toggle-copy">
                    <span className="ade-prov-toggle-title">{pick("自动挂载本地 MCP", "Mount Local MCP Servers")}</span>
                    <span className="ade-prov-toggle-sub">{pick("向会话自动注入工作台已启用的 MCP 工具", "Pass enabled workbench MCP tools automatically")}</span>
                  </div>
                  <span className="ade-switch">
                    <input
                      type="checkbox"
                      checked={passMcp}
                      onChange={(e) => setPassMcp(e.target.checked)}
                    />
                  </span>
                </label>
              </div>

              <div className="ade-prov-sandbox-row">
                <span className="ade-prov-sandbox-label">
                  {pick("只读排障额外参数（可选，空格分隔）", "Read-Only Triage Extra Args (optional)")}
                </span>
                <input
                  className="input mono ade-prov-sandbox-input"
                  placeholder="--sandbox"
                  value={triageArgsText}
                  onChange={(e) => setTriageArgsText(e.target.value)}
                />
              </div>
            </div>
          ) : (
            <div className="ade-prov-section">
              <div className="ade-prov-two-col">
                <div className="ade-prov-field">
                  <span>{pick("提示词传递方式", "Prompt Delivery")}</span>
                  <SelectPopover
                    size="md"
                    minMenuWidth={280}
                    ariaLabel={pick("提示词传递方式", "Prompt Delivery")}
                    value={promptMode}
                    options={[
                      { value: "auto", label: pick("自动（含 {{prompt}} 走参数，否则 stdin）", "Auto (arg or stdin)") },
                      { value: "arg", label: pick("命令行参数 ({{prompt}})", "CLI Argument ({{prompt}})") },
                      { value: "stdin", label: pick("标准输入管道 (stdin)", "Standard Input (stdin)") },
                    ]}
                    onChange={(val) => setPromptMode(val as "auto" | "arg" | "stdin")}
                  />
                </div>

                <div className="ade-prov-field">
                  <span>{pick("输出流格式", "Output Stream Format")}</span>
                  <SelectPopover
                    size="md"
                    minMenuWidth={240}
                    ariaLabel={pick("输出流格式", "Output Stream Format")}
                    value={outputFormat}
                    options={[
                      { value: "text", label: pick("纯文本实时流 (text)", "Plain Text Stream") },
                      { value: "stream_json", label: pick("NDJSON 事件流 (stream-json)", "NDJSON Stream") },
                    ]}
                    onChange={(val) => setOutputFormat(val as "text" | "stream_json")}
                  />
                </div>

                <label className="ade-prov-field">
                  <span>{pick("模型切换参数（如 --model 或 -m）", "Model Flag (e.g. --model)")}</span>
                  <input
                    className="input mono"
                    placeholder="--model"
                    value={modelFlag}
                    onChange={(e) => setModelFlag(e.target.value)}
                  />
                </label>

                <label className="ade-prov-field">
                  <span>{pick("版本探测参数（默认 --version）", "Version Probe Flag")}</span>
                  <input
                    className="input mono"
                    placeholder="--version"
                    value={versionArgsText}
                    onChange={(e) => setVersionArgsText(e.target.value)}
                  />
                </label>
              </div>

              <div className="ade-prov-two-col">
                <label className="ade-prov-field">
                  <span>{pick("可选模型列表（每行一个，可选）", "Optional Model List (one per line)")}</span>
                  <textarea
                    className="input textarea ade-prov-codearea mono"
                    rows={2}
                    placeholder={"claude-sonnet-4-5\nclaude-opus-4-1"}
                    value={modelsText}
                    onChange={(e) => setModelsText(e.target.value)}
                  />
                </label>

                <div className="ade-prov-cap-toggles" style={{ gridTemplateColumns: "1fr" }}>
                  <label className="ade-prov-toggle-card">
                    <div className="ade-prov-toggle-copy">
                      <span className="ade-prov-toggle-title">{pick("自动折叠多轮历史上下文", "Multi-Turn History Folding")}</span>
                      <span className="ade-prov-toggle-sub">{pick("为无状态 CLI 自动拼接会话上下文", " carry conversation context across turns")}</span>
                    </div>
                    <span className="ade-switch">
                      <input
                        type="checkbox"
                        checked={multiTurnHistory}
                        onChange={(e) => setMultiTurnHistory(e.target.checked)}
                      />
                    </span>
                  </label>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="modal-footer ade-prov-modal-footer">
          <span className="ade-mcp-readonly-hint">
            {pick("保存至 ", "Saved to ")}
            <code className="mono">registry/custom_providers.json</code>
          </span>
          <div className="ade-mcp-form-actions">
            <button type="button" className="btn btn-sm btn-ghost" onClick={onClose}>
              {pick("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={saving || !canSubmit}
              onClick={() => submit(false)}
            >
              {saving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
              <span>{pick("保存", "Save")}</span>
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={saving || !canSubmit}
              onClick={() => submit(true)}
            >
              {saving ? <Loader2 size={13} className="spin" /> : <Plug size={13} />}
              <span>{pick("保存并测试", "Save & Test")}</span>
            </button>
          </div>
        </div>
      </div>
    </ModalDialog>
  );
};
