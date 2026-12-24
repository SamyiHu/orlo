import React, { useEffect, useMemo, useState } from "react";
import { ArrowLeft, Folder, FolderPlus } from "lucide-react";
import { ProjectSettingsTab } from "../features/settings/ProjectSettingsTab";
import { useGraphStore } from "../stores/graphStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import { SelectPopover, type SelectOption } from "./SelectPopover";

export const ProjectSettingsView: React.FC = () => {
  const projects = useWorkbenchStore((s) => s.projects);
  const selectedProjectId = useWorkbenchStore((s) => s.selectedProjectId);
  const setAddProjectOpen = useWorkbenchStore((s) => s.setAddProjectOpen);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);

  const [activeProjectId, setActiveProjectId] = useState<string>(() => {
    try {
      const target = window.sessionStorage.getItem("wf_project_settings_id");
      if (target) {
        window.sessionStorage.removeItem("wf_project_settings_id");
        return target;
      }
    } catch {
      // ignore
    }
    return selectedProjectId && selectedProjectId !== "__none__" ? selectedProjectId : "";
  });

  useEffect(() => {
    const onOpenProject = (e: Event) => {
      const detail = (e as CustomEvent<{ projectId?: string }>).detail;
      if (detail?.projectId) {
        try {
          window.sessionStorage.removeItem("wf_project_settings_id");
        } catch {
          // ignore
        }
        setActiveProjectId(detail.projectId);
      }
    };
    window.addEventListener("wf:open-project-settings", onOpenProject);
    return () => window.removeEventListener("wf:open-project-settings", onOpenProject);
  }, []);

  useEffect(() => {
    if (activeProjectId && projects.some((p) => p.id === activeProjectId)) return;
    if (selectedProjectId && projects.some((p) => p.id === selectedProjectId)) {
      setActiveProjectId(selectedProjectId);
    } else if (projects.length > 0) {
      setActiveProjectId(projects[0].id);
    } else {
      setActiveProjectId("");
    }
  }, [activeProjectId, projects, selectedProjectId]);

  const projectOptions: SelectOption[] = useMemo(
    () =>
      projects.map((p) => ({
        value: p.id,
        label: p.name,
        subtitle: p.path,
      })),
    [projects]
  );

  return (
    <div className="secondary-view" data-testid="project-settings-view">
      <div className="ade-page-container ade-proj-view-container">
        <div className="ade-proj-view-topbar">
          <button
            type="button"
            className="btn btn-sm btn-ghost ade-proj-back-btn"
            data-testid="project-settings-back-btn"
            onClick={() => setActiveTab("threads")}
          >
            <ArrowLeft size={14} />
            <span>返回会话</span>
          </button>

          <div className="ade-proj-view-switcher">
            {projectOptions.length > 0 && (
              <SelectPopover
                size="sm"
                leadingIcon={<Folder size={13} />}
                value={activeProjectId}
                options={projectOptions}
                minMenuWidth={240}
                title="切换要配置的项目"
                onChange={(val) => setActiveProjectId(val)}
              />
            )}
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              data-testid="project-settings-new-project-btn"
              onClick={() => setAddProjectOpen(true)}
            >
              <FolderPlus size={13} />
              <span>新建项目</span>
            </button>
          </div>
        </div>

        {activeProjectId ? (
          <ProjectSettingsTab
            projectId={activeProjectId}
            onDeleted={() => {
              const remaining = projects.filter((p) => p.id !== activeProjectId);
              if (remaining.length > 0) {
                setActiveProjectId(remaining[0].id);
              } else {
                setActiveTab("threads");
              }
            }}
          />
        ) : (
          <div className="info-card" style={{ alignItems: "center", gap: 12, padding: 36 }}>
            <div style={{ color: "var(--text-muted)", fontSize: 13 }}>当前还没有已登记的项目</div>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => setAddProjectOpen(true)}
            >
              <FolderPlus size={13} />
              <span>创建第一个项目</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
