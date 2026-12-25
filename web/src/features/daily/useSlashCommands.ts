import { useMemo } from "react";
import { api } from "../../api/client";
import { applyActiveThemeFromBackend } from "../../utils/uiPrefs";
import { THREAD_SLASH_COMMANDS } from "./constants";
import type { ContextChip } from "../../components/AgentComposer";
import type { OrchestratorProfile, OverviewData, PluginInfo, WorkflowMeta } from "../../types";
import type { StudioTab } from "../../stores/graphStore";

export interface UseSlashCommandsOpts {
  activeThreadId: string | null;
  threadKey: string;
  messagesCount: number;
  orchProfiles: OrchestratorProfile[];
  orchProfileId: string;
  workflows: WorkflowMeta[];
  uiPlugins: PluginInfo[];
  overview: OverviewData | null;
  pendingThemeApplyRef: React.MutableRefObject<boolean>;
  startNewThreadDraft: (projectId?: string) => void;
  setDrawerTab: (tab: "diff" | "actions") => void;
  setDrawerOpen: (open: boolean) => void;
  setActiveTab: (tab: StudioTab) => void;
  pinWidgetInThread: (threadKey: string, pluginId: string) => void;
  setOpenDockPopoverId: (id: string | null) => void;
  setComposerDraft: React.Dispatch<React.SetStateAction<string>>;
  handleExtractMemory: () => Promise<unknown>;
  handleCompactSession?: () => Promise<unknown>;
  handleEvolveThread?: () => Promise<unknown>;
  handleSendInThread: (prompt: string, displayContent: string, chips: ContextChip[]) => Promise<unknown>;
  runExplicitMultiAgentDispatch: (
    displayPrompt: string,
    tasks: Array<Record<string, any>>,
    concurrencyOverride?: number
  ) => Promise<unknown>;
  handleResume: () => Promise<unknown>;
  openLaunchModal: (wfId: string) => void;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

export function useSlashCommands(opts: UseSlashCommandsOpts) {
  const {
    activeThreadId,
    threadKey,
    messagesCount,
    orchProfiles,
    orchProfileId,
    workflows,
    uiPlugins,
    overview,
    pendingThemeApplyRef,
    startNewThreadDraft,
    setDrawerTab,
    setDrawerOpen,
    setActiveTab,
    pinWidgetInThread,
    setOpenDockPopoverId,
    setComposerDraft,
    handleExtractMemory,
    handleCompactSession,
    handleEvolveThread,
    handleSendInThread,
    runExplicitMultiAgentDispatch,
    handleResume,
    openLaunchModal,
    showToast,
  } = opts;

  const enrichedSlashCommands = useMemo(() => {
    const activeProf = orchProfiles.find((p) => p.id === orchProfileId);
    const groupOpts = (activeProf?.groups || []).map((g) => ({
      value: `${g.name} `,
      label: `${g.name} <任务>`,
      desc: `按分组「${g.name}」派发并行任务`,
      execute: false,
    }));
    const wfOpts = workflows.slice(0, 12).map((wf) => ({
      value: wf.id,
      label: wf.name || wf.id,
      desc: `工作流 · ${wf.id}`,
      execute: true,
    }));
    const pluginOpts = uiPlugins.map((p) => {
      const pid = p.tool_id || p.id || "";
      return {
        value: pid,
        label: p.label || pid,
        desc: `钉入对话小窗 · ${pid}`,
        execute: true,
      };
    });
    return THREAD_SLASH_COMMANDS.map((def) => {
      if (def.cmd === "run" && wfOpts.length > 0) {
        return { ...def, subOptions: wfOpts };
      }
      if (def.cmd === "plugin" && pluginOpts.length > 0) {
        return { ...def, subOptions: pluginOpts };
      }
      if (def.cmd === "swarm" && groupOpts.length > 0) {
        return { ...def, subOptions: [...groupOpts, ...(def.subOptions || [])] };
      }
      return def;
    });
  }, [orchProfiles, orchProfileId, workflows, uiPlugins]);

  const handleSlashCommand = (cmd: string, args: string, chips: ContextChip[]): boolean => {
    switch (cmd) {
      case "new":
        startNewThreadDraft();
        showToast("已新建空白会话", "ok");
        return true;
      case "diff":
        setDrawerTab("diff");
        setDrawerOpen(true);
        return true;
      case "studio":
        setActiveTab("studio");
        return true;
      case "plugin": {
        const q = (args || "").trim().toLowerCase();
        if (uiPlugins.length === 0) {
          showToast("当前暂无可用 UI 插件，可先在「引擎与插件」启用", "info");
          return true;
        }
        const matched = q
          ? uiPlugins.find((p) => {
              const pid = (p.tool_id || p.id || "").toLowerCase();
              const lbl = (p.label || "").toLowerCase();
              return pid === q || pid.includes(q) || lbl.includes(q);
            })
          : uiPlugins.find((p) => (p.tool_id || p.id) === "serialkit" && p.enabled) ||
            uiPlugins.find((p) => p.enabled) ||
            uiPlugins[0];
        if (!matched) {
          showToast(`未匹配到插件「${args}」`, "info");
          return true;
        }
        const pid = matched.tool_id || matched.id || "";
        if (q) {
          pinWidgetInThread(threadKey, pid);
          showToast(`已在当前对话载入「${matched.label || pid}」小窗`, "ok");
        } else {
          setOpenDockPopoverId(pid);
        }
        return true;
      }
      case "clear":
        setComposerDraft("");
        return true;
      case "memory":
        if (!activeThreadId || messagesCount < 2) {
          showToast("当前会话消息不足，暂无法提炼记忆", "info");
          return true;
        }
        void handleExtractMemory();
        return true;
      case "compact":
        if (!activeThreadId || messagesCount < 2) {
          showToast("当前会话消息不足，暂无需压缩上下文", "info");
          return true;
        }
        void handleCompactSession?.();
        return true;
      case "evolve":
        if (!activeThreadId || messagesCount < 2) {
          showToast("当前会话消息不足，暂无法生成演进提案", "info");
          return true;
        }
        void handleEvolveThread?.();
        return true;
      case "theme": {
        const rawArg = (args || "").trim();
        const lower = rawArg.toLowerCase();
        if (!rawArg || lower === "list") {
          void api
            .listThemes()
            .then((res) => {
              const cur = res.active;
              const customNames = (res.custom_themes || []).map((t) => `${t.id}(${t.name})`).join("、");
              showToast(
                `当前主题：${cur.mode} / ${cur.style}${cur.custom_theme_id ? ` · 自定义 ${cur.custom_theme_id}` : ""}${customNames ? ` | 已保存：${customNames}` : ""}（支持 /theme dark|light|apple|google|soft|graphite|reset|apply <id>|<定制描述>）`,
                "info"
              );
            })
            .catch((err: any) => showToast(err?.message || "读取主题列表失败", "error"));
          return true;
        }
        if (lower === "dark" || lower === "light") {
          void api
            .applyTheme({ mode: lower })
            .then((res) => {
              if (res?.active) applyActiveThemeFromBackend(res.active);
              showToast(`已切换为${lower === "dark" ? "深色" : "浅色"}主题`, "ok");
            })
            .catch((err: any) => showToast(err?.message || "切换主题失败", "error"));
          return true;
        }
        if (lower === "apple" || lower === "google" || lower === "soft" || lower === "graphite") {
          void api
            .applyTheme({ style: lower })
            .then((res) => {
              if (res?.active) applyActiveThemeFromBackend(res.active);
              showToast(`已切换视觉风格：${lower}`, "ok");
            })
            .catch((err: any) => showToast(err?.message || "切换视觉风格失败", "error"));
          return true;
        }
        if (lower === "reset") {
          void api
            .resetTheme()
            .then((res) => {
              if (res?.active) applyActiveThemeFromBackend(res.active);
              showToast("已重置为默认主题（Dark · Apple HIG）", "ok");
            })
            .catch((err: any) => showToast(err?.message || "重置主题失败", "error"));
          return true;
        }
        if (lower.startsWith("apply ")) {
          const tid = rawArg.slice(6).trim();
          if (!tid) {
            showToast("请指定要应用的主题 ID，例如 /theme apply forest-focus", "info");
            return true;
          }
          void api
            .applyTheme({ custom_theme_id: tid })
            .then((res) => {
              if (res?.active) applyActiveThemeFromBackend(res.active);
              showToast(`已应用自定义主题：${tid}`, "ok");
            })
            .catch((err: any) => showToast(err?.message || `应用主题 ${tid} 失败`, "error"));
          return true;
        }
        pendingThemeApplyRef.current = true;
        const themePrompt = `请为当前工作台定制并应用「${rawArg}」主题（优先调用 orlo_theme 工具直接保存应用，并在回复中附带 \`\`\`orlo_theme_spec\`\`\` JSON 配色规范；THEME_REQUEST: ${rawArg}）。`;
        void handleSendInThread(themePrompt, `/theme ${rawArg}`, chips);
        return true;
      }
      case "swarm": {
        const body = (args || "").trim();
        if (!body) {
          showToast("用法：/swarm 4 分析任务 或 /swarm 组名 任务1;任务2", "info");
          return true;
        }
        const activeProf = orchProfiles.find((p) => p.id === orchProfileId);
        const allGroups = activeProf?.groups || [];
        const allRoles = Object.keys(activeProf?.roles || {});
        const parts = body.split(/\s+/);
        const first = parts[0];
        const rest = parts.slice(1).join(" ").trim();

        let tasks: Array<Record<string, any>> = [];
        let concOverride: number | undefined = activeProf?.max_concurrency;

        if (/^\d+$/.test(first) && rest) {
          const n = Math.max(1, Math.min(128, Number(first)));
          const explicitSlices = rest.split(/\s*[;；]\s*/).map((s) => s.trim()).filter(Boolean);
          for (let i = 0; i < n; i++) {
            const grp = allGroups.length > 0 ? allGroups[i % allGroups.length] : undefined;
            const role = !grp && allRoles.length > 0 ? allRoles[i % allRoles.length] : undefined;
            const slicePrompt =
              explicitSlices.length >= n
                ? explicitSlices[i]
                : `【并行分片 ${i + 1}/${n}】${rest}`;
            tasks.push({
              label: grp ? `${grp.name}#${i + 1}` : role ? `${role}#${i + 1}` : `worker_${i + 1}`,
              group_id: grp?.id,
              role,
              prompt: slicePrompt,
            });
          }
        } else {
          const matchedGroup = allGroups.find((g) => g.id === first || g.name === first);
          const matchedRole = allRoles.includes(first) ? first : null;
          if ((matchedGroup || matchedRole) && rest) {
            const slices = rest.split(/\s*[;；]\s*/).map((s) => s.trim()).filter(Boolean);
            concOverride = matchedGroup?.max_concurrency ?? concOverride;
            tasks = (slices.length > 0 ? slices : [rest]).map((s, idx) => ({
              label: `${first}#${idx + 1}`,
              group_id: matchedGroup?.id,
              role: matchedRole || matchedGroup?.role,
              prompt: s,
            }));
          } else {
            const slices = body.split(/\s*[;；]\s*/).map((s) => s.trim()).filter(Boolean);
            if (slices.length > 1) {
              tasks = slices.map((s, idx) => {
                const grp = allGroups.length > 0 ? allGroups[idx % allGroups.length] : undefined;
                const role = !grp && allRoles.length > 0 ? allRoles[idx % allRoles.length] : undefined;
                return { label: `slice_${idx + 1}`, group_id: grp?.id, role, prompt: s };
              });
            } else if (allGroups.length > 0) {
              tasks = allGroups.map((g) => ({
                label: g.name,
                group_id: g.id,
                prompt: `【分组：${g.name}】${body}`,
              }));
            } else if (allRoles.length > 0) {
              tasks = allRoles.map((r) => ({
                label: r,
                role: r,
                prompt: `【角色：${r}】${body}`,
              }));
            } else {
              tasks = [
                { label: "worker_1", role: "researcher", prompt: `【视角 1：现状与风险分析】${body}` },
                { label: "worker_2", role: "reviewer", prompt: `【视角 2：可行方案与验证建议】${body}` },
              ];
            }
          }
        }

        void runExplicitMultiAgentDispatch(`/swarm ${body}`, tasks, concOverride);
        return true;
      }
      case "reconnect":
        if (!activeThreadId) {
          showToast("请先选择一个已有会话再重连", "info");
          return true;
        }
        void handleResume();
        return true;
      case "run": {
        const wfChip = chips.find((c) => c.kind === "workflow");
        const q = (args || wfChip?.value || "").trim().toLowerCase();
        const allWfs = overview?.workflows || [];
        const hit = q
          ? allWfs.find((w) => w.id.toLowerCase() === q || w.id.toLowerCase().includes(q) || w.name.toLowerCase().includes(q))
          : null;
        if (hit) {
          openLaunchModal(hit.id);
        } else {
          setActiveTab("studio");
          showToast(q ? `未匹配到工作流「${args}」，已切换至工作流视图` : "已切换至工作流视图，可一键启动运行", "info");
        }
        return true;
      }
      default:
        return false;
    }
  };

  return { enrichedSlashCommands, handleSlashCommand };
}
