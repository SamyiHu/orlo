import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ExternalLink,
  Maximize2,
  Minimize2,
  RefreshCw,
  X,
} from "lucide-react";
import { isLocalHttpUrl, resolveLocalizedPluginTitle, usePluginUiStore } from "../stores/pluginUiStore";
import { useI18n } from "../i18n";
import type { PluginInfo } from "../types";
import { useNativeSurfaceOcclusion } from "../utils/overlayOcclusion";
import {
  DshPluginHost,
  invalidateDshPluginCache,
  type SplitPaneRuntimeBridge,
} from "./DshPluginHost";
import { renderPluginIcon, resolvePluginIframeUrl } from "./PluginMiniWidget";

export interface PluginSplitPaneHostProps {
  plugin: PluginInfo;
  layoutMode: "split" | "full";
  aiTurning: boolean;
  isClosing?: boolean;
  style?: React.CSSProperties;
  onToggleLayout: () => void;
  onClose: () => void;
  onOpenFloating: () => void;
  onRequestMinWidth?: (minLogicalPx: number) => boolean;
  onShowToast?: (msg: string, tone?: "ok" | "error" | "info") => void;
}

export const PluginSplitPaneHost: React.FC<PluginSplitPaneHostProps> = ({
  plugin,
  layoutMode,
  aiTurning,
  isClosing = false,
  style,
  onToggleLayout,
  onClose,
  onOpenFloating,
  onRequestMinWidth,
  onShowToast,
}) => {
  const { isEn } = useI18n();
  const pid = plugin.tool_id || plugin.id || "";
  const title = resolveLocalizedPluginTitle(plugin, "split", isEn);
  const iconName = plugin.ui?.header_icon || plugin.ui?.nav_icon;
  const hasClient = Boolean(plugin.has_client_bundle && pid);
  const hasLocalWeb = Boolean(plugin.web_url && isLocalHttpUrl(plugin.web_url));

  const badge = usePluginUiStore((s) => s.splitPluginBadges[pid] ?? null);
  const setSplitPluginBadge = usePluginUiStore((s) => s.setSplitPluginBadge);

  const [reloadKey, setReloadKey] = useState(0);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const overlayOccluded = useNativeSurfaceOcclusion({
    enabled: hasClient,
    surface: "split_pane",
    hostBodyRef: bodyRef,
    pluginId: pid,
  });

  // Clear stale runtime badge when switching plugin or unmounting split pane
  useEffect(() => {
    return () => {
      if (pid) setSplitPluginBadge(pid, null);
    };
  }, [pid, setSplitPluginBadge]);

  const handleReload = useCallback(() => {
    if (hasClient) {
      invalidateDshPluginCache(pid);
    }
    setReloadKey((n) => n + 1);
    onShowToast?.(`已重新加载「${title}」`, "info");
  }, [hasClient, pid, title, onShowToast]);

  const splitPaneRuntime = useMemo<SplitPaneRuntimeBridge>(
    () => ({
      layoutMode,
      aiTurning,
      overlayOccluded,
      closing: Boolean(isClosing),
      onToggleLayout,
      onClose,
      onRequestMinWidth,
    }),
    [layoutMode, aiTurning, overlayOccluded, isClosing, onToggleLayout, onClose, onRequestMinWidth]
  );

  return (
    <section
      className={`ade-canvas-split ade-plugin-split ${layoutMode === "full" ? "full" : "split"}`}
      style={layoutMode === "split" ? style : undefined}
      aria-label={`${title} 分栏`}
      data-testid={`plugin-split-pane-${pid}`}
      data-plugin-id={pid}
    >
      <div className="ade-canvas-split-toolbar">
        <div className="ade-canvas-split-meta">
          <span className="ade-plugin-split-ico" aria-hidden="true">
            {renderPluginIcon(iconName, pid, 14)}
          </span>
          <span className="ade-canvas-split-title" title={title}>
            {title}
          </span>
          {badge && badge.text && (
            <span
              className={`ade-plugin-split-badge tone-${badge.tone || "muted"}`}
              data-testid="plugin-split-badge"
            >
              {badge.text}
            </span>
          )}
        </div>

        <div className="ade-canvas-split-actions">
          <button
            type="button"
            className="ade-icon-btn sm"
            title={`刷新「${title}」`}
            aria-label={`刷新 ${title}`}
            onClick={handleReload}
          >
            <RefreshCw size={13} />
          </button>
          <button
            type="button"
            className="ade-icon-btn sm"
            title="弹出为独立悬浮窗"
            aria-label="弹出为独立悬浮窗"
            onClick={onOpenFloating}
          >
            <ExternalLink size={13} />
          </button>
          <button
            type="button"
            className="ade-icon-btn sm"
            title={layoutMode === "full" ? "恢复分屏" : "全屏展开分栏"}
            aria-label={layoutMode === "full" ? "恢复分屏" : "全屏展开分栏"}
            onClick={onToggleLayout}
          >
            {layoutMode === "full" ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
          <button
            type="button"
            className="ade-icon-btn sm"
            title="关闭右侧插件分栏"
            aria-label="关闭右侧插件分栏"
            data-testid="plugin-split-close-btn"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div ref={bodyRef} className="ade-canvas-split-body ade-plugin-split-body">
        {hasClient ? (
          <DshPluginHost
            key={`${pid}-${reloadKey}`}
            pluginId={pid}
            routePrefix={pid}
            slotName="split_pane"
            fallbackToMain
            splitPaneRuntime={splitPaneRuntime}
          />
        ) : hasLocalWeb ? (
          <iframe
            key={`${pid}-${reloadKey}`}
            src={resolvePluginIframeUrl(plugin, plugin.web_url)}
            title={title}
            className="ade-plugin-split-iframe"
          />
        ) : (
          <div className="ade-plugin-split-empty">
            <div className="ade-plugin-split-empty-card">
              <div className="ade-plugin-split-empty-head">
                <AlertCircle size={15} />
                <h3>该插件尚未提供可渲染的分栏界面</h3>
              </div>
              <p>
                请在插件配置中提供 <span className="mono">client.js</span> 或本机{" "}
                <span className="mono">web_url</span> 后重新加载。
              </p>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
