import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Search, Sparkles, Upload, X } from "lucide-react";
import { SelectPopover } from "./SelectPopover";
import { api } from "../api/client";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";

export const SkillImportModal: React.FC = () => {
  const open = useRunStore((s) => s.skillImportOpen);
  const setOpen = useRunStore((s) => s.setSkillImportOpen);
  const overview = useRunStore((s) => s.overview);
  const showToast = useRunStore((s) => s.showToast);

  const skills = useGraphStore((s) => s.skills);
  const loadSkills = useGraphStore((s) => s.loadSkills);
  const loadDraftGraph = useGraphStore((s) => s.loadDraftGraph);

  const [query, setQuery] = useState("");
  const [selectedSkill, setSelectedSkill] = useState("");
  const [workflowId, setWorkflowId] = useState("");
  const [providerId, setProviderId] = useState("agy-acp");
  const [useAi, setUseAi] = useState(false);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (open) {
      void loadSkills();
    }
  }, [open, loadSkills]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector(".sp-popover, .model-picker-popover")) return;
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  if (!open) return null;

  const filtered = skills.filter(
    (s) =>
      !query.trim() ||
      s.name.toLowerCase().includes(query.toLowerCase()) ||
      s.description.toLowerCase().includes(query.toLowerCase())
  );

  const providers = overview?.acp_providers || [];

  const handleImport = async () => {
    if (!selectedSkill) return;
    setLoading(true);
    try {
      const res = await api.importSkill({
        skill_name: selectedSkill,
        workflow_id: workflowId.trim() || undefined,
        provider_id: providerId,
        use_ai: useAi,
      });
      loadDraftGraph(res.graph, res.validation);
      setOpen(false);
      showToast(res.note || "已将 Skill 导入为混合工作流草稿", "ok");
    } catch (err: any) {
      showToast(err?.message || "导入失败", "error");
    } finally {
      setLoading(false);
    }
  };

  return createPortal(
    <div className="modal-backdrop" onClick={() => setOpen(false)}>
      <div className="modal-card" role="dialog" aria-modal="true" aria-label="从本地 Skill 导入为可视化工作流" style={{ width: "min(700px, 94vw)" }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">
            <Sparkles size={16} style={{ color: "var(--violet)" }} />
            <span>从本地 Skill 导入为可视化工作流</span>
          </div>
          <button type="button" className="btn btn-xs btn-ghost" aria-label="关闭" onClick={() => setOpen(false)}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          <div style={{ position: "relative" }}>
            <Search
              size={13}
              style={{
                position: "absolute",
                left: 10,
                top: "50%",
                transform: "translateY(-50%)",
                color: "var(--text-subtle)",
              }}
            />
            <input
              className="input"
              style={{ paddingLeft: 30 }}
              placeholder={`搜索已发现的 ${skills.length} 个本地 Skill...`}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          <div
            style={{
              maxHeight: 240,
              overflowY: "auto",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-card)",
              background: "var(--bg-input)",
            }}
          >
            {filtered.map((sk) => {
              const active = selectedSkill === sk.name;
              return (
                <div
                  key={sk.name}
                  style={{
                    padding: "9px 11px",
                    borderBottom: "1px solid var(--border)",
                    background: active ? "var(--accent-soft)" : "transparent",
                    cursor: "pointer",
                  }}
                  onClick={() => {
                    setSelectedSkill(sk.name);
                    setWorkflowId(`${sk.name.replace(/[^a-zA-Z0-9]+/g, "_").toLowerCase()}_flow`);
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <span className="mono" style={{ fontWeight: 600, fontSize: 12.5 }}>
                      {sk.name}
                    </span>
                    <div style={{ display: "flex", gap: 4 }}>
                      <span className="badge">{sk.source}</span>
                      {sk.scripts.length > 0 && <span className="badge badge-cyan">{sk.scripts.length} 脚本</span>}
                    </div>
                  </div>
                  {sk.description && (
                    <div
                      style={{
                        fontSize: 11.5,
                        color: "var(--text-muted)",
                        marginTop: 3,
                        display: "-webkit-box",
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: "vertical",
                        overflow: "hidden",
                        lineHeight: 1.45,
                      }}
                      title={sk.description}
                    >
                      {sk.description}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="field-row">
            <div className="field-group" style={{ flex: 1 }}>
              <span className="field-label">目标工作流 ID</span>
              <input
                className="input mono"
                placeholder="自动生成"
                value={workflowId}
                onChange={(e) => setWorkflowId(e.target.value)}
              />
            </div>
            <div className="field-group" style={{ width: 200 }}>
              <span className="field-label">默认 ACP Provider</span>
              <SelectPopover
                size="md"
                mono
                value={providerId}
                options={providers.map((p) => {
                  const pid = p.provider_id || p.id || "";
                  return {
                    value: pid,
                    label: pid,
                    statusDot: p.available ? "online" : "offline",
                    badge: p.available ? "就绪" : "未安装",
                  };
                })}
                onChange={(val) => setProviderId(val)}
              />
            </div>
          </div>

          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
            <input type="checkbox" checked={useAi} onChange={(e) => setUseAi(e.target.checked)} />
            <span>调用所选 ACP Provider 深度解析 SKILL.md（关闭则使用毫秒级零 Token 结构化解析）</span>
          </label>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" onClick={() => setOpen(false)}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!selectedSkill || loading}
            onClick={() => void handleImport()}
          >
            <Upload size={14} />
            <span>{loading ? "生成草稿中..." : "生成草稿并载入画布"}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
