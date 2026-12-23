import React, { useEffect, useState } from "react";
import { AutoGrowTextarea } from "./AutoGrowTextarea";
import { createPortal } from "react-dom";
import { FolderOpen, Play, SlidersHorizontal, X } from "lucide-react";
import { SelectPopover } from "./SelectPopover";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";

export const LaunchRunModal: React.FC = () => {
  const launchWorkflowId = useRunStore((s) => s.launchWorkflowId);
  const openLaunchModal = useRunStore((s) => s.openLaunchModal);
  const overview = useRunStore((s) => s.overview);
  const startRun = useRunStore((s) => s.startRun);
  const openFsPicker = useRunStore((s) => s.openFsPicker);

  const activeTab = useGraphStore((s) => s.activeTab);
  const setMode = useGraphStore((s) => s.setMode);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const loadGraph = useGraphStore((s) => s.loadGraph);
  const activeGraph = useGraphStore((s) => s.activeGraph);

  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const threads = useWorkbenchStore((s) => s.threads);
  const callingThread =
    activeTab === "threads" && activeThreadId
      ? threads.find((t) => t.session_id === activeThreadId) || { session_id: activeThreadId, title: activeThreadId }
      : null;

  const wf = overview?.workflows.find((w) => w.id === launchWorkflowId) || null;
  const [formValues, setFormValues] = useState<Record<string, any>>({});
  const [rawJsonMode, setRawJsonMode] = useState(false);
  const [rawJson, setRawJson] = useState("{}");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!wf) return;
    const defaults = { ...(wf.default_params || {}) };
    setFormValues(defaults);
    setRawJson(JSON.stringify(defaults, null, 2));
    setRawJsonMode(false);
  }, [wf?.id]);

  useEffect(() => {
    if (!launchWorkflowId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector(".sp-popover, .model-picker-popover")) return;
        openLaunchModal(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [launchWorkflowId, openLaunchModal]);

  if (!launchWorkflowId || !wf) return null;

  const propsSchema = wf.params_schema?.properties || {};
  const requiredKeys = new Set<string>(wf.params_schema?.required || []);
  const typeLabelMap: Record<string, string> = {
    string: "文本",
    file_path: "文件",
    dir_path: "目录",
    boolean: "开关",
    number: "数值",
    integer: "整数",
    enum: "选项",
  };
  const graphFieldOrder: string[] =
    activeGraph?.id === wf.id
      ? ((activeGraph.nodes.find((n) => n.kind === "input")?.config?.fields || []) as Array<{ key?: string }>)
          .map((f) => String(f.key || ""))
          .filter(Boolean)
      : [];
  const fieldEntries = Object.entries<any>(propsSchema).sort(([ka], [kb]) => {
    const ia = graphFieldOrder.indexOf(ka);
    const ib = graphFieldOrder.indexOf(kb);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    const ra = requiredKeys.has(ka) ? 0 : 1;
    const rb = requiredKeys.has(kb) ? 0 : 1;
    return ra - rb;
  });

  const handleLaunch = async () => {
    setSubmitting(true);
    try {
      let params = formValues;
      if (rawJsonMode) {
        params = JSON.parse(rawJson || "{}");
      }
      const triggerSource = callingThread ? `thread:${callingThread.session_id}` : undefined;
      await loadGraph(wf.id);
      setActiveTab("studio");
      setMode("run");
      await startRun(wf.id, params, triggerSource);
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div className="modal-backdrop" onClick={() => openLaunchModal(null)}>
      <div className="modal-card" role="dialog" aria-modal="true" aria-label={`运行配置 · ${wf.name}`} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">
            <SlidersHorizontal size={16} style={{ color: "var(--emerald)" }} />
            <span>运行配置 · {wf.name}</span>
          </div>
          <button type="button" className="btn btn-xs btn-ghost" aria-label="关闭" onClick={() => openLaunchModal(null)}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
              <span className="badge mono">{wf.id}</span>
              {callingThread && (
                <span
                  className="badge badge-violet"
                  style={{ maxWidth: 210, overflow: "hidden", textOverflow: "ellipsis" }}
                  title={`本次运行将默认由主会话「${callingThread.title || callingThread.session_id}」接管监控，也可按需派发独立监控 AI`}
                >
                  主会话接管监控
                </span>
              )}
            </div>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => {
                if (!rawJsonMode) setRawJson(JSON.stringify(formValues, null, 2));
                setRawJsonMode(!rawJsonMode);
              }}
            >
              {rawJsonMode ? "切换表单视图" : "编辑原始 JSON"}
            </button>
          </div>

          {rawJsonMode || fieldEntries.length === 0 ? (
            <div className="field-group">
              <span className="field-label">运行参数 (JSON)</span>
              <AutoGrowTextarea
                className="textarea mono"
                minHeight={140}
                maxHeight={360}
                value={rawJson}
                onChange={(e) => setRawJson(e.target.value)}
              />
            </div>
          ) : (
            fieldEntries.map(([key, prop]) => {
              const portType = prop.x_port_type || prop.type || "string";
              const isFile = portType === "file_path";
              const isDir = portType === "dir_path";
              const isBool = prop.type === "boolean" || portType === "boolean";
              const isNum = prop.type === "number" || portType === "number";
              const val = formValues[key];

              return (
                <div key={key} className="field-group">
                  <div className="field-label">
                    <span>
                      {prop.title || key}
                      {requiredKeys.has(key) && <span style={{ color: "var(--danger)", marginLeft: 4 }}>*</span>}
                    </span>
                    <span style={{ fontSize: 10.5, color: "var(--text-subtle)" }}>
                      {typeLabelMap[portType] || portType}
                    </span>
                  </div>

                  {isBool ? (
                    <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
                      <input
                        type="checkbox"
                        checked={Boolean(val)}
                        onChange={(e) => setFormValues((s) => ({ ...s, [key]: e.target.checked }))}
                      />
                      <span>{prop.description || `开启「${prop.title || key}」`}</span>
                    </label>
                  ) : prop.enum ? (
                    <SelectPopover
                      size="md"
                      value={String(val ?? "")}
                      options={prop.enum.map((opt: string) => ({ value: opt, label: opt }))}
                      onChange={(nextVal) => setFormValues((s) => ({ ...s, [key]: nextVal }))}
                    />
                  ) : (
                    <div className="field-row">
                      <input
                        className={`input ${isFile || isDir ? "mono" : ""}`}
                        type={isNum ? "number" : "text"}
                        placeholder={prop.description || ""}
                        value={val ?? ""}
                        onChange={(e) =>
                          setFormValues((s) => ({
                            ...s,
                            [key]: isNum ? Number(e.target.value) : e.target.value,
                          }))
                        }
                      />
                      {(isFile || isDir) && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            openFsPicker({
                              title: `选择${isDir ? "目录" : "文件"} · ${prop.title || key}`,
                              initialPath: String(val || ""),
                              mode: isDir ? "dir" : "file",
                              accept: prop.x_accept,
                              onPick: (picked) => setFormValues((s) => ({ ...s, [key]: picked })),
                            })
                          }
                        >
                          <FolderOpen size={13} />
                          <span>浏览</span>
                        </button>
                      )}
                    </div>
                  )}

                  {!isBool && prop.description && (
                    <div style={{ fontSize: 11, color: "var(--text-subtle)" }}>{prop.description}</div>
                  )}
                </div>
              );
            })
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" onClick={() => openLaunchModal(null)}>
            取消
          </button>
          <button type="button" className="btn btn-primary" disabled={submitting} onClick={() => void handleLaunch()}>
            <Play size={14} />
            <span>{submitting ? "启动中..." : "立即启动运行"}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
