import React, { useEffect, useRef, useState } from "react";
import { ArrowRight, ChevronDown, Loader2, Pencil, Shield, Trash2 } from "lucide-react";
import {
  cacheProviderConfigOptions,
  saveProviderConfigSelection,
} from "../../utils/providerConfigPrefs";
import { api } from "../../api/client";
import {
  AgentComposer,
  type ConfigOptionItem,
  type ContextChip,
  type SlashCommandDef,
} from "../../components/AgentComposer";
import { ContextUsageBar } from "../../components/ContextUsagePopover";
import { HolidayComposerDecor } from "../../components/HolidaySnowLayer";
import { PermissionApprovalCard } from "../../components/PermissionApprovalCard";
import { PluginDockBar, openPluginFloatingWindow } from "../../components/PluginDockBar";
import { PluginWidgetCard } from "../../components/PluginMiniWidget";
import { useI18n } from "../../i18n";
import { resolveBubbleEnabled } from "../../stores/pluginUiStore";
import type {
  ChatAttachment,
  DelegationItem,
  PluginInfo,
  ProjectInfo,
  SupervisorMessage,
  SupervisorPermission,
  SupervisorSessionDetail,
} from "../../types";
import type { BusySendMode, HolidayThemeId } from "../../utils/uiPrefs";
import { threadPermissionsCache } from "./useThreadStream";

export interface DailyComposerDockProps {
  activeThreadId: string | null;
  threadKey: string;
  detail: SupervisorSessionDetail | null;
  messages: SupervisorMessage[];
  activeProject: ProjectInfo | null;
  effectiveWorktreePath?: string;
  currentProviderId: string;
  isLive: boolean;
  turning: boolean;
  connecting: boolean;
  stopping: boolean;
  compacting: boolean;
  holidayTheme: HolidayThemeId | null;
  permissions: SupervisorPermission[];
  setPermissions: React.Dispatch<React.SetStateAction<SupervisorPermission[]>>;
  onSelectPermissionOption: (perm: SupervisorPermission, optionId: string, guidance?: string) => void;
  refreshThreads: () => Promise<unknown>;
  pinnedPlugins: PluginInfo[];
  bubbleEnabledMap: Record<string, boolean>;
  unpinWidgetInThread: (threadKey: string, pluginId: string) => void;
  setBubbleEnabled: (pluginId: string, enabled: boolean) => void;
  activeRunningSubagents: number;
  queueCollapsed: boolean;
  setQueueCollapsed: React.Dispatch<React.SetStateAction<boolean>>;
  steeringQueueId: string | null;
  removingQueueId: string | null;
  onSteerQueuedPrompt: (queueId: string) => Promise<void>;
  onEditQueuedPrompt: (item: { id: string; text: string }) => Promise<void>;
  onRemoveQueuedPrompt: (queueId: string) => Promise<void>;
  configOptions: ConfigOptionItem[];
  setConfigOptions: React.Dispatch<React.SetStateAction<ConfigOptionItem[]>>;
  permissionControl: React.ReactNode;
  draftKey?: string;
  composerDraft: string;
  setComposerDraft: React.Dispatch<React.SetStateAction<string>>;
  composerDraftChips: ContextChip[];
  setComposerDraftChips: React.Dispatch<React.SetStateAction<ContextChip[]>>;
  composerDraftAttachments?: ChatAttachment[];
  setComposerDraftAttachments?: React.Dispatch<React.SetStateAction<ChatAttachment[]>>;
  enrichedSlashCommands: SlashCommandDef[];
  onSlashCommand: (cmd: string, args: string, chips: ContextChip[]) => boolean | void | Promise<boolean | void>;
  onSwitchProvider: (nextPid: string) => Promise<void>;
  onSendInThread: (
    composed: string,
    rawText: string,
    chips: ContextChip[],
    attachments?: ChatAttachment[],
    busyMode?: BusySendMode
  ) => Promise<void>;
  onStop: () => void;
  activeThreadDelegations: DelegationItem[];
  liveSpeedState: { tps: number | null; streaming: boolean };
  onCompactSession: (mode?: "auto" | "native" | "handoff" | "rebuild", note?: string) => Promise<void>;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

export const DailyComposerDock: React.FC<DailyComposerDockProps> = React.memo(({
  activeThreadId,
  threadKey,
  detail,
  messages,
  activeProject,
  effectiveWorktreePath,
  currentProviderId,
  isLive,
  turning,
  connecting,
  stopping,
  compacting,
  holidayTheme,
  permissions,
  setPermissions,
  onSelectPermissionOption,
  refreshThreads,
  pinnedPlugins,
  bubbleEnabledMap,
  unpinWidgetInThread,
  setBubbleEnabled,
  activeRunningSubagents,
  queueCollapsed,
  setQueueCollapsed,
  steeringQueueId,
  removingQueueId,
  onSteerQueuedPrompt,
  onEditQueuedPrompt,
  onRemoveQueuedPrompt,
  configOptions,
  setConfigOptions,
  permissionControl,
  draftKey,
  composerDraft,
  setComposerDraft,
  composerDraftChips,
  setComposerDraftChips,
  composerDraftAttachments,
  setComposerDraftAttachments,
  enrichedSlashCommands,
  onSlashCommand,
  onSwitchProvider,
  onSendInThread,
  onStop,
  activeThreadDelegations,
  liveSpeedState,
  onCompactSession,
  showToast,
}) => {
  const { t, pick } = useI18n();
  const permDockRef = useRef<HTMLDivElement | null>(null);
  const pendingFlashUntilRef = useRef<number>(0);
  const [permDockFlashing, setPermDockFlashing] = useState(false);

  const triggerPermDockFocus = () => {
    const el = permDockRef.current;
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    setPermDockFlashing(true);
  };

  useEffect(() => {
    if (!permDockFlashing) return;
    const timer = window.setTimeout(() => setPermDockFlashing(false), 1350);
    return () => window.clearTimeout(timer);
  }, [permDockFlashing]);

  useEffect(() => {
    const onFocusDock = (ev: Event) => {
      const detailObj = (ev as CustomEvent<{ sessionId?: string; requestId?: string }>).detail;
      if (detailObj?.sessionId && activeThreadId && detailObj.sessionId !== activeThreadId) {
        pendingFlashUntilRef.current = Date.now() + 2000;
        return;
      }
      pendingFlashUntilRef.current = Date.now() + 2000;
      if (permissions.length > 0) {
        window.requestAnimationFrame(triggerPermDockFocus);
      }
    };
    window.addEventListener("wf:focus-permission-dock", onFocusDock);
    return () => window.removeEventListener("wf:focus-permission-dock", onFocusDock);
  }, [activeThreadId, permissions.length]);

  useEffect(() => {
    if (permissions.length > 0 && pendingFlashUntilRef.current > Date.now()) {
      pendingFlashUntilRef.current = 0;
      window.requestAnimationFrame(triggerPermDockFocus);
    }
  }, [permissions.length, activeThreadId]);

  return (
    <div className="ade-composer-dock">
      <div className="ade-composer-dock-inner">
        {permissions.length > 0 && (
          <div
            ref={permDockRef}
            className={`ade-perm-dock ${permissions.length > 1 ? "is-multi" : ""} ${
              permDockFlashing ? "is-notif-flash" : ""
            }`.trim()}
            role="region"
            aria-label={t("nav.inbox")}
          >
            {permissions.length > 1 && (
              <div className="ade-perm-dock-summary">
                <Shield size={12} className="ade-perm-dock-ico" />
                <span>{t("daily.pendingPermsCount", { n: permissions.length })}</span>
                <button
                  type="button"
                  className="btn btn-xs btn-danger-tinted"
                  onClick={() => {
                    if (!activeThreadId) return;
                    const batch = [...permissions];
                    threadPermissionsCache.set(activeThreadId, []);
                    setPermissions([]);
                    for (const p of batch) {
                      const rejectOpt = (p.options || []).find((o) =>
                        String(o.kind || "").toLowerCase().includes("reject")
                      );
                      void api
                        .resolvePermission(
                          activeThreadId,
                          p.request_id,
                          rejectOpt?.optionId,
                          !rejectOpt
                        )
                        .catch(() => {});
                    }
                    void refreshThreads();
                    showToast(
                      pick(
                        `已批量拒绝 ${batch.length} 项权限请求`,
                        `Rejected ${batch.length} permission requests`
                      ),
                      "info"
                    );
                  }}
                >
                  {t("daily.batchRejectAll")}
                </button>
              </div>
            )}
            {permissions.map((perm, idx) => (
              <PermissionApprovalCard
                key={perm.request_id}
                perm={perm}
                enableHotkeys={idx === 0}
                onSelectPermOption={onSelectPermissionOption}
              />
            ))}
          </div>
        )}
        {pinnedPlugins.length > 0 && (
          <div className="ade-pinned-widgets-stack">
            {pinnedPlugins.map((p) => {
              const pid = p.tool_id || p.id || "";
              const isBubbleOn = resolveBubbleEnabled(p, bubbleEnabledMap);
              return (
                <PluginWidgetCard
                  key={pid}
                  plugin={p}
                  mode="inline"
                  isPinned
                  isBubbleOn={isBubbleOn}
                  onTogglePin={() => unpinWidgetInThread(threadKey, pid)}
                  onToggleBubble={() => setBubbleEnabled(pid, !isBubbleOn)}
                  onOpenFloating={() => openPluginFloatingWindow(p)}
                  onClose={() => unpinWidgetInThread(threadKey, pid)}
                  onShowToast={showToast}
                />
              );
            })}
          </div>
        )}
        {(detail?.queued_prompts || []).length > 0 &&
          (() => {
            const queuedList = detail?.queued_prompts || [];
            const waitStatus =
              activeRunningSubagents > 0
                ? pick(`正在等待 ${activeRunningSubagents} 个子智能体`, `Waiting for ${activeRunningSubagents} subagent(s)`)
                : turning
                  ? pick("正在等待当前回复完成", "Waiting for current reply to finish")
                  : "";
            return (
              <div
                className={`ade-queue-dock${queueCollapsed ? " is-collapsed" : ""}`}
                data-testid="composer-queue-dock"
                role="region"
                aria-label={pick("排队消息", "Queued Messages")}
              >
                <div className="ade-queue-header">
                  <div
                    className="ade-queue-header-meta"
                    onClick={() => setQueueCollapsed((v) => !v)}
                  >
                    <span className="ade-queue-title">{pick("排队消息", "Queued")}</span>
                    <span className="ade-queue-count mono">{queuedList.length}</span>
                    {waitStatus && <span className="ade-queue-status">{waitStatus}</span>}
                  </div>
                  <button
                    type="button"
                    className="ade-queue-collapse-btn"
                    data-testid="composer-queue-toggle-btn"
                    aria-expanded={!queueCollapsed}
                    aria-label={queueCollapsed ? pick("展开排队消息", "Expand queued messages") : pick("收起排队消息", "Collapse queued messages")}
                    onClick={() => setQueueCollapsed((v) => !v)}
                  >
                    <ChevronDown size={15} strokeWidth={1.9} />
                  </button>
                </div>
                {!queueCollapsed && (
                  <div className="ade-queue-list">
                    {queuedList.map((q) => {
                      const isSteering = steeringQueueId === q.id;
                      const isRemoving = removingQueueId === q.id;
                      const busyItem = isSteering || isRemoving;
                      return (
                        <div
                          key={q.id}
                          className="ade-queue-item"
                          data-testid={`queued-prompt-row-${q.id}`}
                        >
                          <span className="ade-queue-text" title={q.text}>
                            {q.preview || q.text}
                          </span>
                          {(q.attachments_count || 0) > 0 && (
                            <span className="ade-queue-att-tag mono">
                              {pick(`${q.attachments_count} 附件`, `${q.attachments_count} file(s)`)}
                            </span>
                          )}
                          <div className="ade-queue-actions">
                            <button
                              type="button"
                              className="ade-queue-icon-btn is-steer"
                              data-testid={`queued-prompt-steer-${q.id}`}
                              title={pick("立即发送（插队）", "Send now (steer)")}
                              aria-label={pick("立即发送（插队）", "Send now (steer)")}
                              disabled={busyItem}
                              onClick={() => void onSteerQueuedPrompt(q.id)}
                            >
                              {isSteering ? (
                                <Loader2 size={14} className="spin" />
                              ) : (
                                <ArrowRight size={15} strokeWidth={1.85} />
                              )}
                            </button>
                            <button
                              type="button"
                              className="ade-queue-icon-btn is-edit"
                              data-testid={`queued-prompt-edit-${q.id}`}
                              title={pick("编辑（移回输入框）", "Edit (move back to composer)")}
                              aria-label={pick("编辑（移回输入框）", "Edit (move back to composer)")}
                              disabled={busyItem}
                              onClick={() => void onEditQueuedPrompt(q)}
                            >
                              <Pencil size={14} strokeWidth={1.85} />
                            </button>
                            <button
                              type="button"
                              className="ade-queue-icon-btn is-remove"
                              data-testid={`queued-prompt-remove-${q.id}`}
                              title={pick("删除排队消息", "Delete queued message")}
                              aria-label={pick("删除排队消息", "Delete queued message")}
                              disabled={busyItem}
                              onClick={() => void onRemoveQueuedPrompt(q.id)}
                            >
                              <Trash2 size={14} strokeWidth={1.85} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })()}
        <div
          className="ade-home-console is-active-chat"
          data-holiday-frame={holidayTheme || undefined}
        >
          {holidayTheme && <HolidayComposerDecor theme={holidayTheme} />}
          <div className="ade-home-console-composer">
            <AgentComposer
              variant="main"
              contextMode="thread"
              projectId={activeProject?.id}
              worktreePath={effectiveWorktreePath}
              autoAttachSelectedNode={false}
              placeholder={t("daily.composerPlaceholder")}
              providerId={currentProviderId}
              onChangeProvider={(nextPid) => {
                if (nextPid !== currentProviderId) {
                  void onSwitchProvider(nextPid);
                }
              }}
              configOptions={configOptions}
              loadingModels={connecting}
              extraFooterLeft={permissionControl}
              onChangeConfig={(cid, val, label) => {
                if (!activeThreadId || !isLive) {
                  showToast(pick("请先恢复连接后再切换模型或思考深度", "Reconnect session before changing model or effort"), "info");
                  return;
                }
                void api
                  .setSessionConfig(activeThreadId, cid, val)
                  .then((updated: any) => {
                    if (Array.isArray(updated?.config_options)) {
                      setConfigOptions(updated.config_options);
                      cacheProviderConfigOptions(currentProviderId, updated.config_options);
                    }
                    saveProviderConfigSelection(currentProviderId, cid, val);
                    const cidLow = cid.toLowerCase();
                    const friendlyName =
                      cidLow === "model"
                        ? pick("模型", "model")
                        : cidLow === "mode"
                          ? pick("模式", "mode")
                          : cidLow.includes("effort") || cidLow.includes("thought")
                            ? pick("思考深度", "effort")
                            : cid;
                    showToast(
                      pick(`已切换${friendlyName}：${label || val}`, `Updated ${friendlyName}: ${label || val}`),
                      "ok"
                    );
                  })
                  .catch((err: any) => showToast(err?.message || pick("切换配置失败", "Failed to update option"), "error"));
              }}
              turning={turning || connecting}
              stopping={stopping}
              allowQueueWhileTurning={Boolean(activeThreadId && isLive && !connecting)}
              queuedCount={detail?.queued_count || 0}
              disabled={connecting}
              draftKey={draftKey}
              draftText={composerDraft}
              onDraftTextChange={setComposerDraft}
              draftChips={composerDraftChips}
              onDraftChipsChange={setComposerDraftChips}
              draftAttachments={composerDraftAttachments}
              onDraftAttachmentsChange={setComposerDraftAttachments}
              slashCommands={enrichedSlashCommands}
              onSlashCommand={onSlashCommand}
              onSend={(composed, raw, chips, attachments, busyMode) => {
                setComposerDraft("");
                setComposerDraftChips([]);
                setComposerDraftAttachments?.([]);
                void onSendInThread(composed, raw, chips, attachments, busyMode);
              }}
              onStop={onStop}
            />
          </div>
        </div>
        <ContextUsageBar
          providerId={currentProviderId}
          modelName={
            configOptions.find((o) => o.id === "model")?.currentValue ||
            configOptions.find((o) => o.id === "model")?.options?.[0]?.name ||
            undefined
          }
          usage={detail?.usage}
          delegations={activeThreadDelegations}
          messages={messages}
          toolCalls={detail?.tool_calls || []}
          toolCallCount={(detail?.tool_calls || []).length}
          isLive={isLive}
          liveTokPerSec={liveSpeedState.tps}
          isStreaming={turning || liveSpeedState.streaming}
          canCompact={Boolean(activeThreadId && messages.length >= 2)}
          compacting={compacting}
          nativeCompactSupported={Boolean(detail?.native_compact_supported)}
          nativeCompacting={Boolean(detail?.compacting)}
          compactionStage={detail?.compaction_stage ?? null}
          onCompactSession={onCompactSession}
          centerSlot={<PluginDockBar threadKey={threadKey} onShowToast={showToast} />}
          onShowToast={showToast}
        />
      </div>
    </div>
  );
});
