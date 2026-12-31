import React, { useEffect, useMemo, useRef, useState } from "react";
import { AutoGrowTextarea } from "./AutoGrowTextarea";
import { SelectPopover } from "./SelectPopover";
import {
  Check,
  Copy,
  ExternalLink,
  Eye,
  FileText,
  FolderOpen,
  Loader2,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Upload,
  Wand2,
  XCircle,
} from "lucide-react";
import { api } from "../api/client";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWindowStore } from "../stores/windowStore";
import {
  ArtifactKindIcon,
  ArtifactPreviewPane,
  type ArtifactPayload,
  detectArtifactKind,
} from "./ArtifactPreviewPane";
import {
  extractGateSummaryEntries,
  fetchArtifactPayload,
  sortDeliverableArtifacts,
} from "../utils/artifactPreview";

interface GateReviewWindowProps {
  windowId: string;
  runId: string;
  stepId: string;
}

export const GateReviewWindow: React.FC<GateReviewWindowProps> = ({ windowId, runId, stepId }) => {
  const activeGraph = useGraphStore((s) => s.activeGraph);
  const activeRun = useRunStore((s) => s.activeRun);
  const selectRun = useRunStore((s) => s.selectRun);
  const approveGate = useRunStore((s) => s.approveGate);
  const openFsPicker = useRunStore((s) => s.openFsPicker);
  const showToast = useRunStore((s) => s.showToast);
  const closeWindow = useWindowStore((s) => s.closeWindow);
  const openWindow = useWindowStore((s) => s.openWindow);

  const [note, setNote] = useState("");
  const [editedFields, setEditedFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [uploadingField, setUploadingField] = useState<string | null>(null);
  const [dragField, setDragField] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [selectedArtId, setSelectedArtId] = useState<string | null>(null);
  const [loadedArtifact, setLoadedArtifact] = useState<ArtifactPayload | null>(null);
  const [artLoading, setArtLoading] = useState(false);
  const [artError, setArtError] = useState<string | null>(null);
  const initFieldsKeyRef = useRef<string>("");

  const runMatches = activeRun?.run_id === runId;
  const step = runMatches ? activeRun.steps.find((s) => s.step_id === stepId) : null;
  const payload = step?.suspend_payload || (runMatches ? activeRun?.suspend_info : undefined) || {};
  const previews: Record<string, any> = payload.previews || {};
  const previewValues: Record<string, any> = payload.preview || {};
  const editableList: string[] = payload.editable_fields || [];
  const fieldMeta: Record<string, any> = payload.field_meta && typeof payload.field_meta === "object" ? payload.field_meta : {};
  const actionLinks: Array<{ label: string; url: string }> = Array.isArray(payload.action_links)
    ? payload.action_links.filter(
        (lnk: any) => lnk && typeof lnk.label === "string" && typeof lnk.url === "string" && /^https?:\/\//i.test(lnk.url)
      )
    : [];
  const allowRework = Boolean(payload.allow_rework);
  const reworkCount = Number(step?.rework_count ?? payload.rework_count ?? 0);
  const maxReworks = Number(payload.max_reworks ?? 5);
  const aiBrief: any = payload.ai_brief || payload.ai_prereview || null;

  const deliverables = useMemo(
    () => (runMatches ? sortDeliverableArtifacts(activeRun?.artifacts || []) : []),
    [runMatches, activeRun?.artifacts]
  );
  const summaryEntries = useMemo(
    () => (runMatches ? extractGateSummaryEntries(activeGraph, activeRun, step || null) : []),
    [runMatches, activeGraph, activeRun, step]
  );
  const summaryKeySet = useMemo(() => new Set(summaryEntries.map(([k]) => k)), [summaryEntries]);
  const deliverableNameSet = useMemo(
    () => new Set(deliverables.map((d) => (d.name || "").toLowerCase())),
    [deliverables]
  );
  const snippetEntries = useMemo(
    () =>
      Object.entries(previews).filter(([k, item]) => {
        if (item?.snippet && typeof item?.path === "string") {
          const base = item.path.split(/[\\/]/).pop()?.toLowerCase() || "";
          if (base && /\.(html?|png|jpe?g|webp|gif|svg)$/i.test(base) && deliverableNameSet.has(base)) {
            return false;
          }
        }
        return Boolean(item?.snippet) || (!summaryKeySet.has(k) && item?.value !== undefined);
      }),
    [previews, summaryKeySet, deliverableNameSet]
  );

  useEffect(() => {
    if (!activeRun || activeRun.run_id !== runId) {
      void selectRun(runId);
    }
  }, [activeRun, runId, selectRun]);

  useEffect(() => {
    if (deliverables.length === 0) {
      setSelectedArtId(null);
      setLoadedArtifact(null);
      return;
    }
    if (!selectedArtId || !deliverables.some((d) => d.artifact_id === selectedArtId)) {
      setSelectedArtId(deliverables[0].artifact_id);
    }
  }, [deliverables, selectedArtId]);

  useEffect(() => {
    if (!runMatches || !selectedArtId) return;
    const art = deliverables.find((d) => d.artifact_id === selectedArtId);
    if (!art) return;
    let cancelled = false;
    setArtLoading(true);
    setArtError(null);
    fetchArtifactPayload(runId, art, activeRun?.artifacts || [])
      .then((res) => {
        if (!cancelled) {
          setLoadedArtifact(res);
          setArtLoading(false);
        }
      })
      .catch((err: any) => {
        if (!cancelled) {
          setLoadedArtifact(null);
          setArtError(err?.message || "加载交付产物失败");
          setArtLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [runMatches, runId, selectedArtId, deliverables, activeRun?.artifacts]);

  useEffect(() => {
    const nextKey = `${runId}:${stepId}:${JSON.stringify(editableList)}`;
    if (initFieldsKeyRef.current === nextKey) return;
    initFieldsKeyRef.current = nextKey;
    const init: Record<string, string> = {};
    for (const k of editableList) {
      const v = previewValues[k];
      init[k] = v == null ? "" : String(v);
    }
    setEditedFields(init);
  }, [runId, stepId, JSON.stringify(editableList), JSON.stringify(previewValues)]);

  const handleCopyPrompt = (key: string, value: string) => {
    void navigator.clipboard?.writeText(value);
    setCopiedKey(key);
    showToast("已复制 Prompt", "ok");
    setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
  };

  const handleFileUpload = async (fieldKey: string, file: File | null | undefined) => {
    if (!file) return;
    setUploadingField(fieldKey);
    try {
      const res = await api.uploadRunArtifact(runId, file, stepId);
      setEditedFields((prev) => ({ ...prev, [fieldKey]: res.path }));
      await selectRun(runId);
      setSelectedArtId(res.artifact_id);
      showToast(`已上传 ${res.name}，可直接在上方预览并批准继续`, "ok");
    } catch (err: any) {
      showToast(err?.message || "上传文件失败", "error");
    } finally {
      setUploadingField(null);
      setDragField(null);
    }
  };

  const handleDecision = async (decision: "approve" | "rework" | "reject") => {
    setBusy(true);
    try {
      const editedData =
        decision === "approve" && editableList.length > 0 ? { ...editedFields } : undefined;
      await approveGate(runId, decision, note.trim(), editedData);
      closeWindow(windowId);
    } finally {
      setBusy(false);
    }
  };

  const isWaiting = step?.status === "WAITING_HUMAN";

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      <div style={{ flex: 1, overflowY: "auto", padding: 14, display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="section-card" style={{ borderColor: isWaiting ? "var(--amber)" : "var(--border)" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
              <ShieldCheck size={15} style={{ color: "var(--amber)" }} />
              <span>{step?.name || stepId}</span>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <span className="badge badge-amber">L2 硬人工门</span>
              {allowRework && (
                <span className="badge">
                  打回 {reworkCount}/{maxReworks}
                </span>
              )}
            </div>
          </div>
          <div style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.55 }}>
            {payload.reason || step?.suspend_reason || "请审阅阶段产出后裁决。"}
          </div>
          {actionLinks.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
              {actionLinks.map((lnk) => (
                <a
                  key={lnk.url}
                  href={lnk.url}
                  target="_blank"
                  rel="noreferrer"
                  className="btn btn-xs btn-primary"
                  style={{ textDecoration: "none" }}
                >
                  <ExternalLink size={12} />
                  <span>{lnk.label}</span>
                </a>
              ))}
            </div>
          )}
        </div>

        {/* Deliverable Summary Badges */}
        {summaryEntries.length > 0 && (
          <div className="section-card">
            <div className="section-title">交付摘要</div>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
                gap: 8,
              }}
            >
              {summaryEntries.map(([k, v]) => {
                const isPrompt = k.toLowerCase().includes("prompt");
                return (
                  <div
                    key={k}
                    style={{
                      padding: "9px 11px",
                      borderRadius: "min(var(--radius-card, 12px), 10px)",
                      border: "1px solid var(--border-subtle, var(--border))",
                      background: "var(--surface-rail, var(--bg-input))",
                      display: "flex",
                      flexDirection: "column",
                      gap: 4,
                      minWidth: 0,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                      <span className="mono" style={{ fontSize: 10.5, fontWeight: 600, color: "var(--text-muted)" }}>
                        {k}
                      </span>
                      {isPrompt && (
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          style={{ height: 18, padding: "0 5px", fontSize: 10 }}
                          onClick={() => handleCopyPrompt(k, v)}
                        >
                          {copiedKey === k ? <Check size={10} style={{ color: "var(--emerald)" }} /> : <Copy size={10} />}
                          <span>{copiedKey === k ? "已复制" : "复制"}</span>
                        </button>
                      )}
                    </div>
                    <span
                      style={{
                        fontSize: 12,
                        lineHeight: 1.45,
                        fontWeight: 500,
                        color: "var(--text)",
                        overflowWrap: "anywhere",
                      }}
                    >
                      {v.length > 160 ? `${v.slice(0, 160)}…` : v}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Inline Deliverable Artifact Preview */}
        {deliverables.length > 0 && (
          <div className="section-card" style={{ gap: 8 }}>
            <div className="section-title">
              <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <Eye size={13} style={{ color: "var(--accent)" }} />
                <span>交付产物可视化预览 ({deliverables.length})</span>
              </span>
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {deliverables.map((art) => {
                const active = art.artifact_id === selectedArtId;
                const kind = detectArtifactKind(art.name, "", art.kind);
                return (
                  <button
                    key={art.artifact_id}
                    type="button"
                    className={`btn btn-xs ${active ? "btn-tinted" : ""}`}
                    onClick={() => setSelectedArtId(art.artifact_id)}
                  >
                    <ArtifactKindIcon kind={kind} size={12} />
                    <span>{art.name}</span>
                  </button>
                );
              })}
            </div>
            <div style={{ height: 340, display: "flex", flexDirection: "column", minHeight: 0 }}>
              {artLoading ? (
                <div
                  style={{
                    flex: 1,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 8,
                    color: "var(--text-muted)",
                    fontSize: 12.5,
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius-card)",
                  }}
                >
                  <Loader2 size={14} className="spin" />
                  <span>正在加载交付产物预览...</span>
                </div>
              ) : artError ? (
                <div
                  style={{
                    flex: 1,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    color: "var(--danger)",
                    fontSize: 12.5,
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius-card)",
                    padding: 16,
                  }}
                >
                  {artError}
                </div>
              ) : loadedArtifact ? (
                <ArtifactPreviewPane
                  key={loadedArtifact.id || loadedArtifact.title}
                  artifact={loadedArtifact}
                  compact
                  onExpandWindow={() =>
                    openWindow({
                      id: `artifact:${runId}:${loadedArtifact.id || loadedArtifact.title}`,
                      kind: "artifact_preview",
                      title: `产物预览 · ${loadedArtifact.title}`,
                      runId,
                      stepId,
                      artifact: loadedArtifact,
                      w: 920,
                      h: 680,
                    })
                  }
                />
              ) : null}
            </div>
          </div>
        )}

        {/* AI Pre-Review Decision Brief (Read-only advisory; human still decides) */}
        {aiBrief && (
          <div className="brief-card">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 12.5 }}>
                <Sparkles size={14} style={{ color: "var(--violet)" }} />
                <span>AI 预审决策简报（仅供参考）</span>
              </div>
              <div style={{ display: "flex", gap: 5 }}>
                {aiBrief.risk_assessment && (
                  <span
                    className={`badge ${
                      aiBrief.risk_assessment === "high"
                        ? "badge-danger"
                        : aiBrief.risk_assessment === "medium"
                        ? "badge-amber"
                        : "badge-emerald"
                    }`}
                  >
                    风险: {aiBrief.risk_assessment}
                  </span>
                )}
                {aiBrief.recommended_decision && (
                  <span className="badge badge-violet">
                    建议: {aiBrief.recommended_decision === "approve" ? "批准放行" : "打回修订"}
                  </span>
                )}
              </div>
            </div>

            {aiBrief.summary && <div style={{ fontSize: 12.5 }}>{aiBrief.summary}</div>}

            {Array.isArray(aiBrief.findings) && aiBrief.findings.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                {aiBrief.findings.map((f: any, idx: number) => (
                  <div
                    key={idx}
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 7,
                      padding: "7px 10px",
                      borderRadius: "min(var(--radius-card, 12px), 10px)",
                      border: "1px solid var(--border-subtle, var(--border))",
                      background: "var(--bg-panel)",
                      fontSize: 12,
                    }}
                  >
                    <span className="badge" style={{ height: 18, fontSize: 10, flexShrink: 0 }}>
                      {f.severity || "info"}
                    </span>
                    <div>
                      <strong>{f.item}</strong>：{f.recommendation}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {isWaiting && (aiBrief.recommended_note || aiBrief.recommended_edits) && (
              <button
                type="button"
                className="btn btn-xs btn-primary"
                style={{ alignSelf: "flex-start" }}
                onClick={() => {
                  if (aiBrief.recommended_note) setNote(String(aiBrief.recommended_note));
                  if (aiBrief.recommended_edits && typeof aiBrief.recommended_edits === "object") {
                    setEditedFields((prev) => ({
                      ...prev,
                      ...Object.fromEntries(
                        Object.entries(aiBrief.recommended_edits).map(([k, v]) => [k, String(v ?? "")])
                      ),
                    }));
                  }
                }}
              >
                <Wand2 size={12} />
                <span>采纳 AI 建议填充表单</span>
              </button>
            )}
          </div>
        )}

        {/* Artifact & Data Previews */}
        {snippetEntries.map(([key, item]) => (
          <div key={key} className="section-card">
            <div className="section-title">
              <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <FileText size={13} style={{ color: "var(--accent)" }} />
                <span className="mono">{key}</span>
              </span>
              {item?.size != null && (
                <span className="badge mono">{item.size > 1024 ? `${(item.size / 1024).toFixed(1)} KB` : `${item.size} B`}</span>
              )}
            </div>
            {item?.path && (
              <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)", wordBreak: "break-all" }}>
                {item.path}
              </div>
            )}
            {item?.snippet ? (
              <pre
                className="mono"
                style={{
                  margin: 0,
                  padding: 9,
                  borderRadius: "var(--radius-card)",
                  background: "var(--bg-code)",
                  fontSize: 11.5,
                  maxHeight: 190,
                  overflow: "auto",
                  whiteSpace: "pre-wrap",
                }}
              >
                {item.snippet}
              </pre>
            ) : item?.value !== undefined ? (
              <div className="mono" style={{ fontSize: 12 }}>
                {typeof item.value === "object" ? JSON.stringify(item.value, null, 2) : String(item.value)}
              </div>
            ) : null}
          </div>
        ))}

        {/* Editable fields override */}
        {editableList.length > 0 && isWaiting && (
          <div className="section-card">
            <div className="section-title">人工修订字段（批准放行时覆盖下游）</div>
            {editableList.map((k) => {
              const meta = fieldMeta[k] || {};
              const isFileDrop = meta.kind === "file_drop" || meta.kind === "file_path";
              const isEnum = meta.kind === "enum" && Array.isArray(meta.options) && meta.options.length > 0;
              const isBool = meta.kind === "boolean";
              const acceptList: string[] = Array.isArray(meta.accept) ? meta.accept : [];
              const acceptAttr = acceptList.join(",");
              const isDragging = dragField === k;
              const isUploading = uploadingField === k;
              const inputId = `gate-upload-${runId}-${stepId}-${k}`;
              return (
                <div key={k} className="field-group">
                  <span className="field-label">
                    <span>{meta.label || k}</span>
                    {meta.label && (
                      <span className="mono" style={{ fontSize: 10.5, color: "var(--text-subtle)", marginLeft: 6 }}>
                        {k}
                      </span>
                    )}
                  </span>
                  {isFileDrop ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      <div
                        onDragOver={(e) => {
                          e.preventDefault();
                          setDragField(k);
                        }}
                        onDragLeave={() => setDragField((cur) => (cur === k ? null : cur))}
                        onDrop={(e) => {
                          e.preventDefault();
                          const f = e.dataTransfer.files?.[0];
                          void handleFileUpload(k, f);
                        }}
                        style={{
                          border: `1.5px dashed ${isDragging ? "var(--accent)" : "var(--border-elevated, var(--border))"}`,
                          borderRadius: "var(--radius-card)",
                          padding: "14px 12px",
                          background: isDragging ? "var(--accent-soft, rgba(37,99,235,0.08))" : "var(--bg-input)",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 10,
                          transition: "border-color 120ms ease, background 120ms ease",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                          {isUploading ? (
                            <Loader2 size={16} className="spin" style={{ color: "var(--accent)", flexShrink: 0 }} />
                          ) : (
                            <Upload size={16} style={{ color: "var(--accent)", flexShrink: 0 }} />
                          )}
                          <div style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.4 }}>
                            <div style={{ fontWeight: 500, color: "var(--text)" }}>
                              {isUploading ? "正在上传文件到本次运行目录..." : "拖入或点击上传生成的文件"}
                            </div>
                            <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                              {acceptList.length > 0 ? `支持 ${acceptList.join(" / ")} · ` : ""}
                              上传后自动填入并在上方预览；留空则跳过
                            </div>
                          </div>
                        </div>
                        <label
                          htmlFor={inputId}
                          className="btn btn-xs btn-primary"
                          style={{ cursor: isUploading ? "wait" : "pointer", flexShrink: 0 }}
                        >
                          <Upload size={12} />
                          <span>拖入或点击上传文件</span>
                        </label>
                        <input
                          id={inputId}
                          type="file"
                          accept={acceptAttr || undefined}
                          disabled={isUploading}
                          style={{ display: "none" }}
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            e.target.value = "";
                            void handleFileUpload(k, f);
                          }}
                        />
                      </div>
                      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                        <input
                          className="input mono"
                          style={{ flex: 1 }}
                          placeholder={meta.placeholder || "留空跳过，或填入本地文件路径 / 上传后自动填充"}
                          value={editedFields[k] ?? ""}
                          onChange={(e) => setEditedFields((s) => ({ ...s, [k]: e.target.value }))}
                        />
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ flexShrink: 0 }}
                          onClick={() =>
                            openFsPicker({
                              title: `选择文件 · ${meta.label || k}`,
                              initialPath: editedFields[k] || "",
                              mode: "file",
                              accept: acceptList.length > 0 ? acceptList : undefined,
                              onPick: (picked) => setEditedFields((s) => ({ ...s, [k]: picked })),
                            })
                          }
                        >
                          <FolderOpen size={13} />
                          <span>浏览本机</span>
                        </button>
                      </div>
                    </div>
                  ) : isEnum ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <SelectPopover
                        size="sm"
                        value={editedFields[k] ?? String(meta.options[0] ?? "")}
                        options={meta.options.map((opt: any) => ({
                          value: String(opt),
                          label: String(opt),
                        }))}
                        onChange={(val) => setEditedFields((s) => ({ ...s, [k]: val }))}
                        ariaLabel={meta.label || k}
                      />
                      {meta.placeholder && (
                        <div style={{ fontSize: 11, color: "var(--text-muted)", lineHeight: 1.45 }}>
                          {meta.placeholder}
                        </div>
                      )}
                    </div>
                  ) : isBool ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <SelectPopover
                        size="sm"
                        value={(editedFields[k] ?? "false").toLowerCase() === "true" ? "true" : "false"}
                        options={[
                          { value: "true", label: "true · 开启" },
                          { value: "false", label: "false · 关闭" },
                        ]}
                        onChange={(val) => setEditedFields((s) => ({ ...s, [k]: val }))}
                        ariaLabel={meta.label || k}
                      />
                      {meta.placeholder && (
                        <div style={{ fontSize: 11, color: "var(--text-muted)", lineHeight: 1.45 }}>
                          {meta.placeholder}
                        </div>
                      )}
                    </div>
                  ) : (
                    <input
                      className="input mono"
                      placeholder={meta.placeholder || ""}
                      value={editedFields[k] ?? ""}
                      onChange={(e) => setEditedFields((s) => ({ ...s, [k]: e.target.value }))}
                    />
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Human Decision Note / Rework Feedback */}
        <div className="field-group">
          <span className="field-label">审核说明 / 打回批注（打回时将直接注入上游 AI 会话）</span>
          <AutoGrowTextarea
            className="textarea"
            minHeight={76}
            maxHeight={240}
            placeholder="例如：补充 SPI0 与 CAN0 位域定义，或说明批准理由..."
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "flex-end",
          gap: 8,
          padding: "10px 14px",
          borderTop: "1px solid var(--border)",
          background: "var(--bg-panel)",
        }}
      >
        <button
          type="button"
          className="btn btn-danger-tinted"
          disabled={!isWaiting || busy}
          onClick={() => void handleDecision("reject")}
        >
          <XCircle size={14} />
          <span>拒绝中止</span>
        </button>
        {allowRework && (
          <button
            type="button"
            className="btn btn-amber"
            disabled={!isWaiting || busy || reworkCount >= maxReworks}
            onClick={() => void handleDecision("rework")}
          >
            <RotateCcw size={14} />
            <span>打回重做</span>
          </button>
        )}
        <button
          type="button"
          className="btn btn-primary"
          disabled={!isWaiting || busy}
          onClick={() => void handleDecision("approve")}
        >
          <Check size={14} />
          <span>批准放行</span>
        </button>
      </div>
    </div>
  );
};
