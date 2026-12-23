import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FileJson, FolderOpen, Plus, Upload, X } from "lucide-react";
import { api } from "../api/client";
import { useRunStore } from "../stores/runStore";
import type {
  ExternalPluginUpsertPayload,
  PluginInfo,
  PluginNavPlacement,
  PluginSurfaceKind,
  PluginUiConfig,
} from "../types";
import { SelectPopover } from "./SelectPopover";
import { SlidingIndicatorTrack } from "./SlidingIndicatorTrack";

type ModalTab = "import" | "form";
type PluginTier = "web" | "bridge" | "client" | "link";

interface ExternalPluginModalProps {
  open: boolean;
  initialTab: ModalTab;
  editing: PluginInfo | null;
  onClose: () => void;
  onMutated: (plugins: PluginInfo[], toastMsg: string) => void;
}

const IMPORT_PLACEHOLDER = `{
  "tool_id": "my-local-tool",
  "label": "本地分析面板",
  "description": "本机 HTTP 工具插件，支持内嵌悬浮窗打开",
  "web_url": "http://127.0.0.1:9001",
  "api_url": "http://127.0.0.1:9001/api",
  "enabled": true,
  "ui": {
    "surface": ["dock", "floating"],
    "renderer": "iframe",
    "dock_enabled": true
  }
}`;

export const ExternalPluginModal: React.FC<ExternalPluginModalProps> = ({
  open,
  initialTab,
  editing,
  onClose,
  onMutated,
}) => {
  const openFsPicker = useRunStore((s) => s.openFsPicker);
  const showToast = useRunStore((s) => s.showToast);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [tab, setTab] = useState<ModalTab>(initialTab);
  const [submitting, setSubmitting] = useState(false);

  // Import state
  const [importPath, setImportPath] = useState("");
  const [importJson, setImportJson] = useState("");

  // Form state
  const [toolId, setToolId] = useState("");
  const [label, setLabel] = useState("");
  const [description, setDescription] = useState("");
  const [tier, setTier] = useState<PluginTier>("web");
  const [webUrl, setWebUrl] = useState("");
  const [apiUrl, setApiUrl] = useState("");
  const [bridgeScript, setBridgeScript] = useState("");
  const [clientScript, setClientScript] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [dockEnabled, setDockEnabled] = useState(true);
  const [bubbleEnabled, setBubbleEnabled] = useState(false);
  const [workbenchEnabled, setWorkbenchEnabled] = useState(false);
  const [navLabel, setNavLabel] = useState("");
  const [navAfter, setNavAfter] = useState<PluginNavPlacement>("programs");

  useEffect(() => {
    if (!open) return;
    setTab(editing ? "form" : initialTab);
    setImportPath("");
    setImportJson("");
    if (editing) {
      const pid = editing.tool_id || editing.id || "";
      setToolId(pid);
      setLabel(editing.label || pid);
      setDescription(editing.description || "");
      setWebUrl(editing.web_url || "");
      setApiUrl(editing.api_url || "");
      setBridgeScript(editing.bridge_script || "");
      setClientScript(editing.client_script || "");
      setEnabled(Boolean(editing.enabled));
      setDockEnabled(Boolean(editing.ui?.dock_enabled));
      setBubbleEnabled(Boolean(editing.ui?.bubble_enabled));
      setWorkbenchEnabled(
        typeof editing.ui?.workbench_enabled === "boolean"
          ? editing.ui.workbench_enabled
          : Boolean(editing.ui?.surface?.includes("workbench"))
      );
      setNavLabel(editing.ui?.nav_label || "");
      setNavAfter(editing.ui?.nav_after || "programs");
      if (editing.client_script || editing.has_client_bundle) {
        setTier("client");
      } else if (editing.bridge_script || editing.has_bridge) {
        setTier("bridge");
      } else if (editing.web_url && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(editing.web_url)) {
        setTier("link");
      } else {
        setTier("web");
      }
    } else {
      setToolId("");
      setLabel("");
      setDescription("");
      setTier("web");
      setWebUrl("");
      setApiUrl("");
      setBridgeScript("");
      setClientScript("");
      setEnabled(true);
      setDockEnabled(true);
      setBubbleEnabled(false);
      setWorkbenchEnabled(false);
      setNavLabel("");
      setNavAfter("programs");
    }
  }, [open, initialTab, editing]);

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

  const handleReadJsonFile = (file: File | undefined) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === "string" ? reader.result : "";
      setImportJson(text);
      showToast(`已载入 ${file.name}，点击下方「导入插件」即可生效`, "info");
    };
    reader.onerror = () => showToast("读取文件失败", "error");
    reader.readAsText(file);
  };

  const handleImportByPath = async () => {
    const clean = importPath.trim();
    if (!clean) {
      showToast("请先填写或选择本地插件目录 / JSON 文件路径", "error");
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.importPlugins({ path: clean });
      onMutated(res.plugins || [], `已导入 ${res.imported_ids.length} 个插件（${res.imported_ids.join("、")}）`);
      onClose();
    } catch (err: any) {
      showToast(err?.message || "导入插件失败", "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleImportByJson = async () => {
    const clean = importJson.trim();
    if (!clean) {
      showToast("请先粘贴或选择插件 JSON 配置", "error");
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.importPlugins({ json: clean });
      onMutated(res.plugins || [], `已导入 ${res.imported_ids.length} 个插件（${res.imported_ids.join("、")}）`);
      onClose();
    } catch (err: any) {
      showToast(err?.message || "导入 JSON 失败", "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveForm = async () => {
    const cleanId = toolId.trim();
    if (!cleanId) {
      showToast("请填写插件 ID（仅限英文、数字、-、_）", "error");
      return;
    }
    setSubmitting(true);
    try {
      const wantsUi = tier === "web" || tier === "bridge" || tier === "client";
      const baseSurface: PluginSurfaceKind[] =
        editing?.ui?.surface && editing.ui.surface.length > 0
          ? [...editing.ui.surface]
          : ["dock", "floating", "inline"];
      const filteredSurface = baseSurface.filter((s) => s !== "workbench");
      const nextSurface: PluginSurfaceKind[] = workbenchEnabled
        ? [...filteredSurface, "workbench"]
        : filteredSurface;
      const trimmedNavLabel = navLabel.trim();
      const uiCfg: PluginUiConfig | null = wantsUi
        ? {
            ...(editing?.ui || {}),
            surface: nextSurface,
            renderer:
              editing?.ui?.renderer ||
              (tier === "client" ? "client_js" : "iframe"),
            dock_enabled: dockEnabled,
            bubble_enabled: bubbleEnabled,
            workbench_enabled: workbenchEnabled,
            ...(workbenchEnabled
              ? {
                  nav_label: trimmedNavLabel || label.trim() || cleanId,
                  nav_after: navAfter,
                }
              : {}),
            default_width: editing?.ui?.default_width || 960,
            default_height: editing?.ui?.default_height || 640,
          }
        : editing?.ui ?? null;

      const payload: ExternalPluginUpsertPayload = {
        tool_id: cleanId,
        label: label.trim() || cleanId,
        description: description.trim(),
        enabled,
        web_url: webUrl.trim(),
        api_url: apiUrl.trim(),
        bridge_script: bridgeScript.trim(),
        client_script: clientScript.trim(),
        ui: uiCfg,
      };
      const res = await api.upsertPlugin(payload);
      onMutated(
        res.plugins || [],
        editing ? `已保存插件「${payload.label}」配置` : `已添加插件「${payload.label}」`
      );
      onClose();
    } catch (err: any) {
      showToast(err?.message || "保存插件失败", "error");
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card ade-mcp-modal"
        role="dialog"
        aria-modal="true"
        aria-label={editing ? "配置外部插件" : "导入或添加外部插件"}
        data-testid="external-plugin-modal"
        style={{ width: "min(620px, 94vw)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
            <h3 style={{ margin: 0, fontSize: 15, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {editing ? `配置插件 · ${editing.label || editing.tool_id}` : "导入 / 添加外部插件"}
            </h3>
            {!editing && (
              <SlidingIndicatorTrack activeKey={tab} className="ade-pill-tabs">
                <button
                  type="button"
                  className={`ade-pill-tab ${tab === "import" ? "active" : ""}`}
                  data-testid="plugin-modal-tab-import"
                  onClick={() => setTab("import")}
                >
                  <Upload size={12} />
                  <span>导入插件</span>
                </button>
                <button
                  type="button"
                  className={`ade-pill-tab ${tab === "form" ? "active" : ""}`}
                  data-testid="plugin-modal-tab-form"
                  onClick={() => setTab("form")}
                >
                  <Plus size={12} />
                  <span>手动配置</span>
                </button>
              </SlidingIndicatorTrack>
            )}
          </div>
          <button type="button" className="ade-icon-btn" aria-label="关闭" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {tab === "import" && !editing ? (
            <>
              <div className="ade-plugin-import-box">
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <div>
                    <strong style={{ fontSize: 13 }}>从本地目录或配置文件导入</strong>
                    <p style={{ margin: "2px 0 0", fontSize: 11.5, color: "var(--text-muted)" }}>
                      自动识别目录内的 <span className="mono">plugin.json</span> / <span className="mono">tools.json</span> / <span className="mono">client.js</span> / <span className="mono">*_bridge.py</span>
                    </p>
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 8 }}>
                  <input
                    className="input mono"
                    style={{ flex: 1, minWidth: 0 }}
                    data-testid="plugin-import-path-input"
                    placeholder="填写本地插件目录路径或 .json 清单路径..."
                    value={importPath}
                    onChange={(e) => setImportPath(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-xs btn-secondary"
                    style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                    onClick={() =>
                      openFsPicker({
                        title: "选择本地插件目录",
                        mode: "dir",
                        onPick: (picked) => setImportPath(picked),
                      })
                    }
                  >
                    <FolderOpen size={12} />
                    <span>选目录</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-secondary"
                    style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                    onClick={() =>
                      openFsPicker({
                        title: "选择插件 JSON 配置文件",
                        mode: "file",
                        accept: [".json"],
                        onPick: (picked) => setImportPath(picked),
                      })
                    }
                  >
                    <FileJson size={12} />
                    <span>选 JSON</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-primary"
                    style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                    disabled={submitting || !importPath.trim()}
                    data-testid="plugin-import-path-submit"
                    onClick={() => void handleImportByPath()}
                  >
                    <span>导入</span>
                  </button>
                </div>
              </div>

              <div className="ade-plugin-import-box">
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <div>
                    <strong style={{ fontSize: 13 }}>粘贴或上传 JSON 配置</strong>
                    <p style={{ margin: "2px 0 0", fontSize: 11.5, color: "var(--text-muted)" }}>
                      支持单插件对象、插件数组或 <span className="mono">{`{"tools": {...}}`}</span>，写入本机 <span className="mono">local.overrides.json</span>
                    </p>
                  </div>
                  <div>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".json,application/json"
                      style={{ display: "none" }}
                      onChange={(e) => {
                        handleReadJsonFile(e.target.files?.[0]);
                        e.target.value = "";
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-xs btn-secondary"
                      style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Upload size={12} />
                      <span>上传 .json</span>
                    </button>
                  </div>
                </div>
                <textarea
                  className="input mono"
                  rows={8}
                  style={{ width: "100%", marginTop: 8, fontSize: 11.5, lineHeight: 1.5 }}
                  data-testid="plugin-import-json-input"
                  placeholder={IMPORT_PLACEHOLDER}
                  value={importJson}
                  onChange={(e) => setImportJson(e.target.value)}
                />
              </div>

              <div className="ade-mcp-form-footer" style={{ justifyContent: "flex-end" }}>
                <div className="ade-mcp-form-actions">
                  <button type="button" className="btn btn-sm btn-secondary" onClick={onClose}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={submitting || !importJson.trim()}
                    data-testid="plugin-import-json-submit"
                    onClick={() => void handleImportByJson()}
                  >
                    <Upload size={13} />
                    <span>{submitting ? "导入中..." : "导入 JSON 配置"}</span>
                  </button>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="ade-mcp-form-grid">
                <label className="ade-mcp-field">
                  <span>插件 ID（唯一英文标识）</span>
                  <input
                    className="input mono"
                    data-testid="plugin-form-id"
                    placeholder="如 my-analyzer / local-comfyui"
                    value={toolId}
                    readOnly={Boolean(editing)}
                    onChange={(e) => setToolId(e.target.value)}
                  />
                </label>
                <label className="ade-mcp-field">
                  <span>显示名称</span>
                  <input
                    className="input"
                    data-testid="plugin-form-label"
                    placeholder="如 本地分析面板"
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                  />
                </label>
                <div className="ade-mcp-field">
                  <span>接入方式</span>
                  <SelectPopover
                    value={tier}
                    options={[
                      { value: "web", label: "本地 Web / HTTP 服务（iframe / 代理）" },
                      { value: "bridge", label: "本地桥接脚本（--serve bridge_script）" },
                      { value: "client", label: "原生前端组件（client.js）" },
                      { value: "link", label: "外部链接 / API 适配器" },
                    ]}
                    onChange={(val) => setTier(val as PluginTier)}
                  />
                </div>
                <label className="ade-mcp-field">
                  <span>简介说明</span>
                  <input
                    className="input"
                    placeholder="一句话说明插件用途"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                  />
                </label>

                {(tier === "web" || tier === "link") && (
                  <>
                    <label className="ade-mcp-field">
                      <span>Web 地址（web_url）</span>
                      <input
                        className="input mono"
                        data-testid="plugin-form-web-url"
                        placeholder={tier === "web" ? "http://127.0.0.1:9001" : "https://example.com"}
                        value={webUrl}
                        onChange={(e) => setWebUrl(e.target.value)}
                      />
                    </label>
                    <label className="ade-mcp-field">
                      <span>探活 / API 地址（api_url，可选）</span>
                      <input
                        className="input mono"
                        placeholder="http://127.0.0.1:9001/api"
                        value={apiUrl}
                        onChange={(e) => setApiUrl(e.target.value)}
                      />
                    </label>
                  </>
                )}

                {(tier === "bridge" || tier === "client") && (
                  <label className="ade-mcp-field" style={{ gridColumn: "1 / -1" }}>
                    <span>桥接脚本路径（bridge_script，可选）</span>
                    <div style={{ display: "flex", gap: 6 }}>
                      <input
                        className="input mono"
                        style={{ flex: 1 }}
                        placeholder="如 D:\\plugins\\my-tool\\engine\\bridge.py"
                        value={bridgeScript}
                        onChange={(e) => setBridgeScript(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-xs btn-secondary"
                        style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                        onClick={() =>
                          openFsPicker({
                            title: "选择桥接脚本",
                            mode: "file",
                            accept: [".py"],
                            onPick: (picked) => setBridgeScript(picked),
                          })
                        }
                      >
                        浏览
                      </button>
                    </div>
                  </label>
                )}

                {tier === "client" && (
                  <label className="ade-mcp-field" style={{ gridColumn: "1 / -1" }}>
                    <span>前端组件脚本路径（client_script）</span>
                    <div style={{ display: "flex", gap: 6 }}>
                      <input
                        className="input mono"
                        style={{ flex: 1 }}
                        placeholder="如 D:\\plugins\\my-tool\\client.js"
                        value={clientScript}
                        onChange={(e) => setClientScript(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-xs btn-secondary"
                        style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                        onClick={() =>
                          openFsPicker({
                            title: "选择原生前端组件 client.js",
                            mode: "file",
                            accept: [".js"],
                            onPick: (picked) => setClientScript(picked),
                          })
                        }
                      >
                        浏览
                      </button>
                    </div>
                  </label>
                )}
              </div>

              <div style={{ display: "flex", flexWrap: "wrap", gap: 16, alignItems: "center", paddingTop: 2 }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12.5, cursor: "pointer" }}>
                  <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
                  <span>启用插件</span>
                </label>
                {tier !== "link" && (
                  <>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12.5, cursor: "pointer" }}>
                      <input type="checkbox" checked={dockEnabled} onChange={(e) => setDockEnabled(e.target.checked)} />
                      <span>显示在对话底栏</span>
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12.5, cursor: "pointer" }}>
                      <input type="checkbox" checked={bubbleEnabled} onChange={(e) => setBubbleEnabled(e.target.checked)} />
                      <span>默认开启悬浮球</span>
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12.5, cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        data-testid="plugin-form-workbench-toggle"
                        checked={workbenchEnabled}
                        onChange={(e) => setWorkbenchEnabled(e.target.checked)}
                      />
                      <span>挂载为左侧一级工作台</span>
                    </label>
                  </>
                )}
              </div>

              {tier !== "link" && workbenchEnabled && (
                <div className="ade-mcp-form-grid" style={{ paddingTop: 2 }}>
                  <label className="ade-mcp-field">
                    <span>侧栏名称 (nav_label)</span>
                    <input
                      className="input"
                      data-testid="plugin-form-nav-label"
                      placeholder={label.trim() || toolId.trim() || "如 项目模式"}
                      value={navLabel}
                      onChange={(e) => setNavLabel(e.target.value)}
                    />
                  </label>
                  <div className="ade-mcp-field">
                    <span>挂载位置 (nav_after)</span>
                    <SelectPopover
                      value={navAfter}
                      options={[
                        { value: "programs", label: "多工程统筹下方" },
                        { value: "studio", label: "工作流下方" },
                        { value: "inbox", label: "待办审批下方" },
                        { value: "history", label: "运行历史下方" },
                        { value: "bots", label: "自动化下方" },
                      ]}
                      onChange={(val) => setNavAfter(val as PluginNavPlacement)}
                    />
                  </div>
                </div>
              )}

              <div className="ade-mcp-form-footer" style={{ justifyContent: "space-between", alignItems: "center" }}>
                <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                  配置仅写入本机 <span className="mono">registry/local.overrides.json</span>，不污染仓库默认清单。
                </span>
                <div className="ade-mcp-form-actions">
                  <button type="button" className="btn btn-sm btn-secondary" onClick={onClose}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={submitting || !toolId.trim()}
                    data-testid="plugin-form-submit"
                    onClick={() => void handleSaveForm()}
                  >
                    <span>{submitting ? "保存中..." : "保存配置"}</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
