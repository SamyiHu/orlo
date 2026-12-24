import React, { useEffect, useRef, useState } from "react";
import { Folder, FolderPlus, Loader2, Plus, X } from "lucide-react";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import { ModalDialog } from "./ModalDialog";
import { useI18n } from "../i18n";

function basenameOfPath(raw: string): string {
  const norm = raw.replace(/\\/g, "/").replace(/\/+$/, "");
  return norm.split("/").filter(Boolean).pop() || norm || "本地项目";
}

function normalizePathKey(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function openProjectInSettings(projectId: string): void {
  try {
    window.sessionStorage.setItem("wf_project_settings_id", projectId);
  } catch {
    // ignore storage errors
  }
  useGraphStore.getState().setActiveTab("project-settings");
  window.dispatchEvent(
    new CustomEvent("wf:open-project-settings", { detail: { projectId } })
  );
}

export const CreateProjectModal: React.FC = () => {
  const { t, pick } = useI18n();
  const addProjectOpen = useWorkbenchStore((s) => s.addProjectOpen);
  const setAddProjectOpen = useWorkbenchStore((s) => s.setAddProjectOpen);
  const addProject = useWorkbenchStore((s) => s.addProject);
  const startNewThreadDraft = useWorkbenchStore((s) => s.startNewThreadDraft);
  const setUseWorktreeForNew = useWorkbenchStore((s) => s.setUseWorktreeForNew);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const openFsPicker = useRunStore((s) => s.openFsPicker);
  const showToast = useRunStore((s) => s.showToast);

  const [name, setName] = useState("");
  const [folders, setFolders] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState("");
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!addProjectOpen) return;
    setName("");
    setFolders([]);
    setErr("");
    setSubmitting(false);
    const id = window.setTimeout(() => {
      nameInputRef.current?.focus();
    }, 40);
    return () => window.clearTimeout(id);
  }, [addProjectOpen]);

  const handleClose = () => {
    if (submitting) return;
    setAddProjectOpen(false);
  };

  const handlePickFolder = () => {
    setErr("");
    openFsPicker({
      title: "选择项目源文件夹",
      mode: "dir",
      initialPath: folders[folders.length - 1] || undefined,
      onPick: (picked) => {
        const clean = picked.trim();
        if (!clean) return;
        const key = normalizePathKey(clean);
        setFolders((prev) => {
          if (prev.some((item) => normalizePathKey(item) === key)) {
            return prev;
          }
          return [...prev, clean];
        });
        setName((cur) => (cur.trim() ? cur : basenameOfPath(clean)));
      },
    });
  };

  const handleRemoveFolder = (idx: number) => {
    setFolders((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (submitting) return;
    if (folders.length === 0) {
      setErr("请先至少添加一个源文件夹");
      return;
    }
    const primaryPath = folders[0];
    const extraFolders = folders.slice(1);
    const effectiveName = name.trim() || basenameOfPath(primaryPath);

    setSubmitting(true);
    setErr("");
    try {
      const created = await addProject({
        path: primaryPath,
        name: effectiveName,
        extra_folders: extraFolders.length > 0 ? extraFolders : undefined,
      });
      if (!created) {
        setErr("创建项目失败，请确认所选目录可访问");
        return;
      }
      if (!created.is_git) {
        setUseWorktreeForNew(false);
      }
      setAddProjectOpen(false);
      setActiveTab("threads");
      startNewThreadDraft(created.id);
      showToast(`已创建项目「${created.name}」`, "ok", {
        actionLabel: "配置项目能力",
        onAction: () => openProjectInSettings(created.id),
        duration: 5200,
      });
    } catch (error: any) {
      setErr(error?.message || "创建项目失败");
    } finally {
      setSubmitting(false);
    }
  };

  if (!addProjectOpen) return null;

  return (
    <ModalDialog
      open={addProjectOpen}
      onClose={handleClose}
      ariaLabel={t("projectModal.title")}
      testId="create-project-modal"
    >
      <form className="modal-card ade-create-proj-card" onSubmit={(e) => void handleSubmit(e)}>
        <div className="ade-create-proj-head">
          <h3>{t("projectModal.title")}</h3>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            aria-label={t("common.close")}
            onClick={handleClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="ade-create-proj-body">
          <div className="ade-create-proj-field">
            <label htmlFor="ade-create-proj-name">{t("projectModal.nameLabel")}</label>
            <div className="ade-create-proj-name-input">
              <span className="ade-create-proj-name-ico" aria-hidden="true">
                <Folder size={15} />
              </span>
              <input
                id="ade-create-proj-name"
                ref={nameInputRef}
                type="text"
                data-testid="create-project-name-input"
                placeholder={t("projectModal.namePlaceholder")}
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={submitting}
              />
            </div>
          </div>

          <div className="ade-create-proj-field">
            <div className="ade-create-proj-field-head">
              <label>{t("projectModal.pathLabel")}</label>
              {folders.length > 0 && (
                <span className="ade-create-proj-count mono">{pick(`已选 ${folders.length} 个`, `${folders.length} selected`)}</span>
              )}
            </div>

            {folders.length === 0 ? (
              <div className="ade-create-proj-dropzone">
                <p className="ade-create-proj-dropzone-hint">{pick("在此电脑上添加文件夹", "Select a folder on this computer")}</p>
                <button
                  type="button"
                  className="ade-create-proj-add-btn"
                  data-testid="create-project-add-folder-btn"
                  onClick={handlePickFolder}
                  disabled={submitting}
                >
                  <FolderPlus size={14} />
                  <span>{t("common.add")}</span>
                </button>
              </div>
            ) : (
              <div className="ade-create-proj-folder-box">
                <div className="ade-create-proj-folder-list">
                  {folders.map((folder, idx) => (
                    <div key={folder} className="ade-create-proj-folder-row">
                      <Folder size={14} className="ade-create-proj-folder-ico" />
                      <div className="ade-create-proj-folder-meta">
                        <div className="ade-create-proj-folder-top">
                          <span className="ade-create-proj-folder-base" title={folder}>
                            {basenameOfPath(folder)}
                          </span>
                          {idx === 0 && (
                            <span className="ade-create-proj-primary-tag">{pick("主目录", "Primary")}</span>
                          )}
                        </div>
                        <span className="ade-create-proj-folder-path mono" title={folder}>
                          {folder}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        aria-label={`${t("common.remove")} ${basenameOfPath(folder)}`}
                        onClick={() => handleRemoveFolder(idx)}
                        disabled={submitting}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  className="ade-create-proj-more-btn"
                  data-testid="create-project-add-folder-btn"
                  onClick={handlePickFolder}
                  disabled={submitting}
                >
                  <Plus size={13} />
                  <span>{pick("添加更多文件夹", "Add Another Folder")}</span>
                </button>
              </div>
            )}
          </div>

          {err && <div className="ade-create-proj-err">{err}</div>}
        </div>

        <div className="ade-create-proj-foot">
          <span className="ade-create-proj-note">
            {pick(
              "创建后可在设置中按项目独立控制插件、技能与 MCP",
              "Configure project-level plugins, skills, and MCP servers in Settings anytime"
            )}
          </span>
          <button
            type="submit"
            className="ade-create-proj-submit"
            data-testid="create-project-submit-btn"
            disabled={submitting || folders.length === 0}
          >
            {submitting && <Loader2 size={13} className="spin" />}
            <span>{t("projectModal.submit")}</span>
          </button>
        </div>
      </form>
    </ModalDialog>
  );
};
