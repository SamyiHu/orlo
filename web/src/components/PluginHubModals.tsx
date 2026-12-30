import React, { useEffect, useMemo, useState } from "react";
import {
  ArrowUpCircle,
  Check,
  ChevronRight,
  Download,
  ExternalLink,
  FolderOpen,
  GitBranch,
  Globe,
  Loader2,
  PackagePlus,
  RefreshCw,
  Settings2,
  Sparkles,
  Wand2,
  X,
} from "lucide-react";
import { api } from "../api/client";
import { useI18n } from "../i18n";
import { useRunStore } from "../stores/runStore";
import type {
  MarketplaceCatalogItem,
  PluginInfo,
  PluginInstallPayload,
  PluginScaffoldPayload,
  ProjectInfo,
} from "../types";
import { ModalDialog } from "./ModalDialog";
import { PluginGlyph } from "./PluginMiniWidget";
import { SelectPopover, type SelectOption } from "./SelectPopover";

const DEFAULT_INDEX_URL = "https://raw.githubusercontent.com/SamyiHu/orlo-plugins/main/plugins-index.json";

function slugifyId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

// ============================================================================
// 1. Install from GitHub / URL / Local Archive Modal
// ============================================================================

interface PluginInstallModalProps {
  open: boolean;
  onClose: () => void;
  onInstalled: (plugins: PluginInfo[], toastMsg: string) => void;
}

export const PluginInstallModal: React.FC<PluginInstallModalProps> = ({
  open,
  onClose,
  onInstalled,
}) => {
  const { pick } = useI18n();
  const openFsPicker = useRunStore((s) => s.openFsPicker);
  const showToast = useRunStore((s) => s.showToast);

  const [source, setSource] = useState("");
  const [version, setVersion] = useState("");
  const [sha256, setSha256] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSource("");
    setVersion("");
    setSha256("");
    setShowAdvanced(false);
    setInstalling(false);
  }, [open]);

  if (!open) return null;

  const handleInstall = async () => {
    const clean = source.trim();
    if (!clean) {
      showToast(
        pick(
          "请输入 GitHub 仓库（owner/repo）、Release 下载链接或本地压缩包路径",
          "Enter a GitHub repository (owner/repo), Release archive URL, or local archive path"
        ),
        "error"
      );
      return;
    }
    setInstalling(true);
    try {
      const payload: PluginInstallPayload = {
        source: clean,
        version: version.trim() || undefined,
        sha256: sha256.trim() || undefined,
        enable: true,
      };
      const res = await api.installPlugin(payload);
      const ids = res.installed_ids || [];
      onInstalled(
        res.plugins || [],
        pick(
          `已安装并启用插件：${ids.join("、")}${res.version ? ` (v${res.version})` : ""}`,
          `Installed and enabled plugin(s): ${ids.join(", ")}${res.version ? ` (v${res.version})` : ""}`
        )
      );
      onClose();
    } catch (err: any) {
      showToast(err?.message || pick("安装插件失败", "Failed to install plugin"), "error");
    } finally {
      setInstalling(false);
    }
  };

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      ariaLabel={pick("从 GitHub 或压缩包安装插件", "Install Plugin from GitHub or Archive")}
      testId="plugin-install-modal"
    >
      <div className="modal-card ade-mcp-modal" style={{ width: "min(560px, 94vw)" }}>
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Download size={16} style={{ color: "var(--accent)" }} />
            <h3 style={{ margin: 0, textWrap: "balance" }}>
              {pick("安装外部插件包", "Install External Plugin Package")}
            </h3>
          </div>
          <button
            type="button"
            className="ade-icon-btn"
            aria-label={pick("关闭", "Close")}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.55 }}>
            {pick(
              "支持 GitHub 仓库（自动拉取最新 Release 资产或源码包）、HTTPS .zip / .tgz 链接，或本机压缩包与目录。插件内置的 UI 面板、MCP 服务与 SKILL.md 将自动挂载。",
              "Supports GitHub repos (auto-resolves latest Release asset or source archive), HTTPS .zip / .tgz URLs, or local archives/folders. Bundled UI panels, MCP tools, and SKILL.md mount automatically."
            )}
          </p>

          <label className="ade-mcp-field">
            <span>{pick("插件来源（GitHub 仓库 / URL / 本地路径）", "Plugin Source (GitHub Repo / URL / Local Path)")}</span>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                className="input mono"
                style={{ flex: 1, minWidth: 0 }}
                data-testid="plugin-install-source-input"
                placeholder={pick(
                  "如 SamyiHu/dsh-visio、owner/repo@v1.0.0 或 C:\\path\\plugin.zip",
                  "e.g. owner/repo, owner/repo@v1.0.0, https://.../plugin.zip"
                )}
                value={source}
                onChange={(e) => setSource(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !installing) {
                    e.preventDefault();
                    void handleInstall();
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                title={pick("选择本地 .zip / .tgz 压缩包", "Pick local .zip / .tgz archive")}
                onClick={() =>
                  openFsPicker({
                    mode: "file",
                    title: pick("选择插件压缩包 (.zip / .tgz)", "Select Plugin Archive (.zip / .tgz)"),
                    accept: [".zip", ".tgz", ".gz", ".json"],
                    onPick: (picked) => setSource(picked),
                  })
                }
              >
                <FolderOpen size={13} />
                <span>{pick("本地包", "Browse")}</span>
              </button>
            </div>
          </label>

          <div>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              style={{ padding: "2px 6px", fontSize: 11.5, color: "var(--text-muted)" }}
              onClick={() => setShowAdvanced((v) => !v)}
            >
              <ChevronRight
                size={12}
                style={{
                  transform: showAdvanced ? "rotate(90deg)" : "none",
                  transition: "transform 140ms ease",
                }}
              />
              <span>{pick("可选：指定版本 Tag 或 SHA-256 校验", "Optional: Pin Version Tag or SHA-256 Checksum")}</span>
            </button>

            {showAdvanced && (
              <div className="ade-mcp-form-grid" style={{ marginTop: 8 }}>
                <label className="ade-mcp-field">
                  <span>{pick("版本 / Release Tag（可选）", "Version / Release Tag (optional)")}</span>
                  <input
                    className="input mono"
                    placeholder={pick("如 v1.2.0（留空取最新 Release）", "e.g. v1.2.0 (blank for latest)")}
                    value={version}
                    onChange={(e) => setVersion(e.target.value)}
                  />
                </label>
                <label className="ade-mcp-field">
                  <span>{pick("期望 SHA-256（可选）", "Expected SHA-256 (optional)")}</span>
                  <input
                    className="input mono"
                    placeholder="64-char hex"
                    value={sha256}
                    onChange={(e) => setSha256(e.target.value)}
                  />
                </label>
              </div>
            )}
          </div>

          <div className="ade-mcp-form-footer" style={{ justifyContent: "space-between" }}>
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {pick(
                "私有 GitHub 仓库会自动复用已配置的 GitHub Token 或本机 gh 登录态。",
                "Private GitHub repos automatically reuse your configured GitHub token or local gh CLI auth."
              )}
            </span>
            <div className="ade-mcp-form-actions">
              <button type="button" className="btn btn-sm btn-secondary" onClick={onClose}>
                {pick("取消", "Cancel")}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={installing || !source.trim()}
                data-testid="plugin-install-submit-btn"
                onClick={() => void handleInstall()}
              >
                {installing ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
                <span>{installing ? pick("下载安装中...", "Installing…") : pick("一键安装", "Install Plugin")}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </ModalDialog>
  );
};

// ============================================================================
// 2. Starter Plugin Scaffold Modal ("1-Prompt AI Plugin Development")
// ============================================================================

interface PluginScaffoldModalProps {
  open: boolean;
  onClose: () => void;
  onScaffolded: (result: {
    pluginId: string;
    label: string;
    targetDir: string;
    projectId?: string | null;
    plugins: PluginInfo[];
    projects?: ProjectInfo[];
    openInChat: boolean;
  }) => void;
}

export const PluginScaffoldModal: React.FC<PluginScaffoldModalProps> = ({
  open,
  onClose,
  onScaffolded,
}) => {
  const { pick } = useI18n();
  const openFsPicker = useRunStore((s) => s.openFsPicker);
  const showToast = useRunStore((s) => s.showToast);

  const [label, setLabel] = useState("");
  const [pluginId, setPluginId] = useState("");
  const [idTouched, setIdTouched] = useState(false);
  const [description, setDescription] = useState("");
  const [template, setTemplate] = useState<NonNullable<PluginScaffoldPayload["template"]>>("fullstack_ui_mcp");
  const [targetDir, setTargetDir] = useState("");
  const [registerNow, setRegisterNow] = useState(true);
  const [openInChat, setOpenInChat] = useState(true);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (!open) return;
    setLabel("");
    setPluginId("");
    setIdTouched(false);
    setDescription("");
    setTemplate("fullstack_ui_mcp");
    setTargetDir("");
    setRegisterNow(true);
    setOpenInChat(true);
    setCreating(false);
  }, [open]);

  const templateOptions: SelectOption[] = useMemo(
    () => [
      {
        value: "fullstack_ui_mcp",
        label: pick(
          "全栈插件 · 原生面板 + Node MCP + Skill（推荐）",
          "Full-Stack · Native UI + Node MCP + Skill (Recommended)"
        ),
        shortLabel: pick("全栈 UI + MCP + Skill", "Full-Stack UI + MCP + Skill"),
        subtitle: pick(
          "生成 client.js 分栏面板、零依赖 mcp_server.mjs 与双层 SKILL.md",
          "Generates client.js panel, zero-dep mcp_server.mjs, and operational + dev SKILL.md"
        ),
      },
      {
        value: "client_ui",
        label: pick("交互面板 · 原生 client.js + Skill", "Interactive Panel · Native client.js + Skill"),
        shortLabel: pick("交互面板 client.js", "Interactive Panel client.js"),
        subtitle: pick(
          "轻量级分栏/悬浮窗前端可视化工具，自动继承明暗主题",
          "Lightweight split-pane / floating UI widget inheriting host theme tokens"
        ),
      },
      {
        value: "stdio_mcp",
        label: pick("工具服务 · 纯后台 Stdio MCP + Skill", "Tool Server · Headless Stdio MCP + Skill"),
        shortLabel: pick("纯后台 Stdio MCP", "Headless Stdio MCP"),
        subtitle: pick(
          "为所有接入的 ACP 引擎提供跨订阅复用的自定义 MCP 工具集",
          "Exposes custom MCP tools across all connected ACP engines"
        ),
      },
      {
        value: "python_bridge",
        label: pick("Python 桥接 · client.js + bridge.py + Skill", "Python Bridge · client.js + bridge.py + Skill"),
        shortLabel: pick("Python 桥接面板", "Python Bridge Panel"),
        subtitle: pick(
          "零端口常驻 JSONL Python 进程桥接，适合串口、仪器与文档处理",
          "Portless JSONL Python worker ideal for hardware, instruments, or file automation"
        ),
      },
    ],
    [pick]
  );

  if (!open) return null;

  const handleCreate = async () => {
    const effId = slugifyId(pluginId || label);
    if (!effId) {
      showToast(
        pick("请填写插件英文 ID（如 can-bus-analyzer）", "Please enter an ASCII plugin ID (e.g. can-bus-analyzer)"),
        "error"
      );
      return;
    }
    setCreating(true);
    try {
      const res = await api.scaffoldPlugin({
        plugin_id: effId,
        label: label.trim() || effId,
        description: description.trim(),
        template,
        target_dir: targetDir.trim() || undefined,
        register_now: registerNow,
        add_as_project: openInChat,
      });
      onScaffolded({
        pluginId: res.plugin_id,
        label: res.label,
        targetDir: res.target_dir,
        projectId: res.project_id,
        plugins: res.plugins || [],
        projects: res.projects,
        openInChat,
      });
      onClose();
    } catch (err: any) {
      showToast(err?.message || pick("生成插件脚手架失败", "Failed to scaffold plugin template"), "error");
    } finally {
      setCreating(false);
    }
  };

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      ariaLabel={pick("创建插件开发模板", "Create Plugin Starter Template")}
      testId="plugin-scaffold-modal"
    >
      <div className="modal-card ade-mcp-modal" style={{ width: "min(600px, 94vw)" }}>
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Wand2 size={16} style={{ color: "var(--accent)" }} />
            <h3 style={{ margin: 0, textWrap: "balance" }}>
              {pick("创建插件开发模板（AI 一句话可扩展）", "Create Plugin Starter Template")}
            </h3>
          </div>
          <button
            type="button"
            className="ade-icon-btn"
            aria-label={pick("关闭", "Close")}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.55 }}>
            {pick(
              "自动生成含 plugin.json、主题自适应面板、MCP/Bridge 服务及 AI 开发规范（.agents/skills/orlo-plugin-dev/SKILL.md）的标准工程，创建后可直接在 Orlo 对话中让任意模型继续开发。",
              "Generates a ready-to-run plugin project with plugin.json, theme-adaptive UI, MCP/Bridge worker, and an embedded AI dev skill (.agents/skills/orlo-plugin-dev/SKILL.md) for 1-prompt AI iteration."
            )}
          </p>

          <div className="ade-mcp-form-grid">
            <label className="ade-mcp-field">
              <span>{pick("显示名称", "Display Name")}</span>
              <input
                className="input"
                data-testid="plugin-scaffold-label-input"
                placeholder={pick("如 CAN 总线分析仪", "e.g. CAN Bus Inspector")}
                value={label}
                onChange={(e) => {
                  const val = e.target.value;
                  setLabel(val);
                  if (!idTouched) {
                    const auto = slugifyId(val);
                    if (auto) setPluginId(auto);
                  }
                }}
              />
            </label>

            <label className="ade-mcp-field">
              <span>{pick("插件 ID（英文/数字/连字符）", "Plugin ID (ASCII slug)")}</span>
              <input
                className="input mono"
                data-testid="plugin-scaffold-id-input"
                placeholder="e.g. can-bus-inspector"
                value={pluginId}
                onChange={(e) => {
                  setIdTouched(true);
                  setPluginId(e.target.value);
                }}
              />
            </label>
          </div>

          <div className="ade-mcp-field">
            <span>{pick("插件架构模板", "Plugin Architecture Template")}</span>
            <SelectPopover
              value={template}
              options={templateOptions}
              onChange={(val) => setTemplate(val as NonNullable<PluginScaffoldPayload["template"]>)}
              size="md"
              minMenuWidth={320}
              maxMenuWidth={520}
              ariaLabel={pick("选择插件架构模板", "Select plugin architecture template")}
              testId="plugin-scaffold-template-select"
            />
          </div>

          <label className="ade-mcp-field">
            <span>{pick("功能简介（写入清单与 AI 提示词）", "Description (written to manifest & skill)")}</span>
            <input
              className="input"
              data-testid="plugin-scaffold-desc-input"
              placeholder={pick(
                "如 解析串口/CAN 报文并在右侧分栏实时绘制寄存器状态",
                "e.g. Decode bus frames and render live register states in the split pane"
              )}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>

          <label className="ade-mcp-field">
            <span>{pick("生成位置（可选，默认存放在 local_plugins/<id>）", "Target Parent Folder (optional, defaults to local_plugins/<id>)")}</span>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                className="input mono"
                style={{ flex: 1, minWidth: 0 }}
                placeholder={pick("留空使用默认 local_plugins 目录", "Leave blank to use default local_plugins folder")}
                value={targetDir}
                onChange={(e) => setTargetDir(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                onClick={() =>
                  openFsPicker({
                    mode: "dir",
                    title: pick("选择插件工程存放父目录", "Select Parent Directory for Plugin Project"),
                    onPick: (picked) => setTargetDir(picked),
                  })
                }
              >
                <FolderOpen size={13} />
                <span>{pick("浏览", "Browse")}</span>
              </button>
            </div>
          </label>

          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "8px 18px",
              padding: "8px 10px",
              borderRadius: "var(--radius-control, 8px)",
              border: "1px solid var(--border)",
              background: "var(--surface-rail, var(--bg-elevated))",
              fontSize: 12,
            }}
          >
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={registerNow}
                onChange={(e) => setRegisterNow(e.target.checked)}
              />
              <span>{pick("立即注册并启用该插件", "Register & enable immediately")}</span>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={openInChat}
                data-testid="plugin-scaffold-open-chat-checkbox"
                onChange={(e) => setOpenInChat(e.target.checked)}
              />
              <span>{pick("加入工程列表并跳转至对话继续开发", "Add to Projects & jump to Chat to build with AI")}</span>
            </label>
          </div>

          <div className="ade-mcp-form-footer" style={{ justifyContent: "flex-end" }}>
            <div className="ade-mcp-form-actions">
              <button type="button" className="btn btn-sm btn-secondary" onClick={onClose}>
                {pick("取消", "Cancel")}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={creating || (!pluginId.trim() && !label.trim())}
                data-testid="plugin-scaffold-submit-btn"
                onClick={() => void handleCreate()}
              >
                {creating ? <Loader2 size={13} className="spin" /> : <PackagePlus size={13} />}
                <span>{creating ? pick("生成中...", "Scaffolding…") : pick("创建插件工程", "Create Plugin")}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </ModalDialog>
  );
};

// ============================================================================
// 3. Marketplace Index Sources Settings Modal
// ============================================================================

interface PluginMarketplaceSourcesModalProps {
  open: boolean;
  sources: string[];
  onClose: () => void;
  onSaved: (resp: { items: MarketplaceCatalogItem[]; sources: string[] }) => void;
}

export const PluginMarketplaceSourcesModal: React.FC<PluginMarketplaceSourcesModalProps> = ({
  open,
  sources,
  onClose,
  onSaved,
}) => {
  const { pick } = useI18n();
  const showToast = useRunStore((s) => s.showToast);
  const [rawText, setRawText] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setRawText((sources.length > 0 ? sources : [DEFAULT_INDEX_URL]).join("\n"));
    setSaving(false);
  }, [open, sources]);

  if (!open) return null;

  const handleSave = async () => {
    const lines = rawText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    setSaving(true);
    try {
      const res = await api.savePluginMarketplaceSources(lines);
      onSaved({ items: res.plugins || [], sources: res.sources || [] });
      showToast(pick("已更新插件市场索引源", "Updated plugin marketplace index sources"), "ok");
      onClose();
    } catch (err: any) {
      showToast(err?.message || pick("保存索引源失败", "Failed to save index sources"), "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      ariaLabel={pick("插件市场索引源配置", "Marketplace Index Sources")}
      testId="plugin-market-sources-modal"
    >
      <div className="modal-card ade-mcp-modal" style={{ width: "min(540px, 94vw)" }}>
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Settings2 size={16} style={{ color: "var(--accent)" }} />
            <h3 style={{ margin: 0, textWrap: "balance" }}>
              {pick("插件市场静态索引源（plugins-index.json）", "Marketplace Index Sources (plugins-index.json)")}
            </h3>
          </div>
          <button
            type="button"
            className="ade-icon-btn"
            aria-label={pick("关闭", "Close")}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.55 }}>
            {pick(
              "每行填写一个 plugins-index.json 远程 HTTPS 地址或本地文件路径（无需后台服务器，托管在 GitHub 仓库即可运营）。若工作区存在 registry/plugins-index.json 也会自动合并。",
              "One HTTPS URL or local file path to a plugins-index.json file per line (zero backend required — host on any GitHub repo). Local registry/plugins-index.json is also merged automatically."
            )}
          </p>
          <textarea
            className="input mono"
            rows={5}
            data-testid="plugin-market-sources-textarea"
            value={rawText}
            onChange={(e) => setRawText(e.target.value)}
            placeholder={DEFAULT_INDEX_URL}
          />
          <div className="ade-mcp-form-footer" style={{ justifyContent: "space-between" }}>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setRawText(DEFAULT_INDEX_URL)}
            >
              {pick("恢复官方默认源", "Reset to Default")}
            </button>
            <div className="ade-mcp-form-actions">
              <button type="button" className="btn btn-sm btn-secondary" onClick={onClose}>
                {pick("取消", "Cancel")}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={saving}
                data-testid="plugin-market-sources-save-btn"
                onClick={() => void handleSave()}
              >
                {saving ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
                <span>{pick("保存并刷新", "Save & Refresh")}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </ModalDialog>
  );
};

// ============================================================================
// 4. Marketplace Catalog Grid View
// ============================================================================

interface PluginMarketplaceSectionProps {
  items: MarketplaceCatalogItem[];
  loading: boolean;
  searchQuery: string;
  installingId: string | null;
  onRefresh: () => void;
  onOpenSourcesModal: () => void;
  onOpenDirectInstall: () => void;
  onInstallItem: (item: MarketplaceCatalogItem) => void;
}

export const PluginMarketplaceSection: React.FC<PluginMarketplaceSectionProps> = ({
  items,
  loading,
  searchQuery,
  installingId,
  onRefresh,
  onOpenSourcesModal,
  onOpenDirectInstall,
  onInstallItem,
}) => {
  const { pick } = useI18n();
  const [selectedTag, setSelectedTag] = useState<string>("all");

  const availableTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const it of items) {
      for (const raw of it.tags || []) {
        const tag = raw.trim().toLowerCase();
        if (tag) counts.set(tag, (counts.get(tag) || 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([t]) => t);
  }, [items]);

  const queryLower = searchQuery.trim().toLowerCase();
  const filtered = useMemo(() => {
    return items.filter((it) => {
      if (selectedTag !== "all") {
        const tags = (it.tags || []).map((t) => t.toLowerCase());
        if (!tags.includes(selectedTag)) return false;
      }
      if (!queryLower) return true;
      const hay = `${it.id} ${it.name} ${it.name_en || ""} ${it.description} ${it.description_en || ""} ${it.author || ""} ${it.repo || ""} ${(it.tags || []).join(" ")}`.toLowerCase();
      return hay.includes(queryLower);
    });
  }, [items, selectedTag, queryLower]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }} data-testid="plugin-marketplace-view">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            className={`ade-dir-ghost-toggle ${selectedTag === "all" ? "active" : ""}`}
            style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}
            onClick={() => setSelectedTag("all")}
          >
            {pick("全部", "All")} ({items.length})
          </button>
          {availableTags.map((tag) => (
            <button
              key={tag}
              type="button"
              className={`ade-dir-ghost-toggle ${selectedTag === tag ? "active" : ""}`}
              style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}
              onClick={() => setSelectedTag(tag)}
            >
              #{tag}
            </button>
          ))}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            style={{ whiteSpace: "nowrap", flexShrink: 0 }}
            data-testid="plugin-market-sources-btn"
            onClick={onOpenSourcesModal}
          >
            <Settings2 size={12} />
            <span>{pick("索引源", "Sources")}</span>
          </button>
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            style={{ whiteSpace: "nowrap", flexShrink: 0 }}
            disabled={loading}
            data-testid="plugin-market-refresh-btn"
            onClick={onRefresh}
          >
            <RefreshCw size={12} className={loading ? "spin" : ""} />
            <span>{pick("刷新目录", "Refresh")}</span>
          </button>
        </div>
      </div>

      {loading && items.length === 0 ? (
        <div className="ade-dir-empty" style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8 }}>
          <Loader2 size={14} className="spin" />
          <span>{pick("正在加载插件市场目录...", "Loading plugin marketplace catalog…")}</span>
        </div>
      ) : filtered.length === 0 ? (
        <div
          className="ade-dir-empty"
          style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8, padding: "24px 16px" }}
        >
          <div>
            {items.length === 0
              ? pick(
                  "当前索引源暂无插件条目（可通过 GitHub 仓库地址直接安装任意插件）",
                  "No catalog items found in current index sources (you can still install any plugin directly via GitHub repo or .zip)"
                )
              : pick("没有匹配的插件市场条目", "No matching marketplace plugins")}
          </div>
          <button type="button" className="btn btn-sm btn-secondary" onClick={onOpenDirectInstall}>
            <Download size={13} />
            <span>{pick("输入 GitHub 仓库或压缩包直接安装", "Install via GitHub Repo or Archive")}</span>
          </button>
        </div>
      ) : (
        <div className="ade-engine-grid">
          {filtered.map((item) => {
            const displayName = pick(item.name || item.id, item.name_en || item.name || item.id);
            const displayDesc = pick(
              item.description || item.repo || item.id,
              item.description_en || item.description || item.repo || item.id
            );
            const caps = item.capabilities && item.capabilities.length > 0 ? item.capabilities : item.tags || [];
            const isBusy = installingId === item.id;
            const repoUrl =
              item.homepage ||
              (item.repo ? `https://github.com/${item.repo.replace(/^https?:\/\/github\.com\//, "")}` : "");
            const tone = item.id.includes("serial")
              ? "tone-cyan"
              : item.id.includes("visio")
                ? "tone-violet"
                : "tone-blue";

            return (
              <div key={item.id} className="ade-dir-item-wrap">
                <div className="ade-engine-card" data-testid={`market-card-${item.id}`}>
                  <div className="ade-engine-card-top">
                    <div className={`ade-dir-icon ${tone}`}>
                      <PluginGlyph pluginId={item.id} size={18} />
                    </div>
                    <div className="ade-dir-body">
                      <div className="ade-dir-title-row">
                        <span className="ade-dir-name" title={displayName}>
                          {displayName}
                        </span>
                        {item.version && (
                          <span className="ade-dir-tag mono" style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}>
                            v{item.version.replace(/^v/, "")}
                          </span>
                        )}
                        {caps.includes("ui") && (
                          <span className="ade-dir-tag cyan" style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}>
                            UI
                          </span>
                        )}
                        {caps.includes("mcp") && (
                          <span className="ade-dir-tag mono" style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}>
                            MCP
                          </span>
                        )}
                        {caps.includes("bridge") && (
                          <span className="ade-dir-tag violet" style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}>
                            Bridge
                          </span>
                        )}
                        {caps.includes("skill") && (
                          <span className="ade-dir-tag emerald" style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}>
                            Skill
                          </span>
                        )}
                      </div>
                      <div className="ade-dir-desc" title={displayDesc}>
                        {displayDesc}
                      </div>
                    </div>
                  </div>

                  <div className="ade-engine-card-foot">
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        flexWrap: "wrap",
                      }}
                    >
                      <div className="ade-engine-card-meta" style={{ minWidth: 0, flex: "1 1 140px" }}>
                        {item.repo ? (
                          <span className="ade-engine-cmd mono" title={item.repo}>
                            <GitBranch size={11} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                            {item.repo}
                          </span>
                        ) : (
                          <span className="ade-engine-cmd mono">{item.author || item.id}</span>
                        )}
                      </div>

                      <div className="ade-dir-actions" style={{ flexShrink: 0 }}>
                        {repoUrl && (
                          <a
                            href={repoUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="ade-dir-icon-btn"
                            title={pick("查看源码仓库", "Open repository")}
                          >
                            <ExternalLink size={13} />
                          </a>
                        )}

                        {item.installed && !item.update_available ? (
                          <>
                            <span
                              className="ade-dir-tag emerald"
                              style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}
                            >
                              <Check size={10} style={{ marginRight: 3 }} />
                              {pick("已安装", "Installed")}
                            </span>
                            <button
                              type="button"
                              className="ade-dir-btn"
                              disabled={isBusy}
                              data-testid={`market-reinstall-${item.id}`}
                              onClick={() => onInstallItem(item)}
                              title={pick("重新下载并覆盖安装", "Re-download and reinstall")}
                            >
                              {isBusy ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                              <span>{pick("重装", "Reinstall")}</span>
                            </button>
                          </>
                        ) : item.installed && item.update_available ? (
                          <button
                            type="button"
                            className="ade-dir-btn primary"
                            disabled={isBusy}
                            data-testid={`market-update-${item.id}`}
                            onClick={() => onInstallItem(item)}
                          >
                            {isBusy ? <Loader2 size={12} className="spin" /> : <ArrowUpCircle size={12} />}
                            <span>
                              {pick(`更新 v${item.version.replace(/^v/, "")}`, `Update v${item.version.replace(/^v/, "")}`)}
                            </span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="ade-dir-btn primary"
                            disabled={isBusy}
                            data-testid={`market-install-${item.id}`}
                            onClick={() => onInstallItem(item)}
                          >
                            {isBusy ? <Loader2 size={12} className="spin" /> : <Download size={12} />}
                            <span>{isBusy ? pick("安装中", "Installing") : pick("一键安装", "Install")}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
