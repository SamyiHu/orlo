import React, { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  ExternalLink,
  Maximize2,
  Power,
  RefreshCw,
  SlidersHorizontal,
} from "lucide-react";
import { api } from "../api/client";
import { useGraphStore } from "../stores/graphStore";
import { isLocalHttpUrl } from "../stores/pluginUiStore";
import { useRunStore } from "../stores/runStore";
import type { PluginInfo } from "../types";
import { DshPluginHost, invalidateDshPluginCache } from "./DshPluginHost";
import { openPluginFloatingWindow } from "./PluginDockBar";
import { PluginGlyph, resolvePluginIframeUrl } from "./PluginMiniWidget";
import { SlidingIndicatorTrack } from "./SlidingIndicatorTrack";

export const PluginWorkbenchView: React.FC<{ pluginId: string }> = ({ pluginId }) => {
  const overview = useRunStore((s) => s.overview);
  const refreshOverview = useRunStore((s) => s.refreshOverview);
  const showToast = useRunStore((s) => s.showToast);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);

  const plugin = useMemo<PluginInfo | null>(() => {
    const list = (overview?.plugins || []) as PluginInfo[];
    return list.find((p) => (p.tool_id || p.id) === pluginId) || null;
  }, [overview?.plugins, pluginId]);

  const hasClient = Boolean(plugin?.has_client_bundle);
  const hasLocalWeb = Boolean(plugin?.web_url && isLocalHttpUrl(plugin.web_url));
  const [viewMode, setViewMode] = useState<"native" | "web">(hasClient ? "native" : "web");
  const [reloadKey, setReloadKey] = useState(0);
  const [enabling, setEnabling] = useState(false);

  useEffect(() => {
    if (hasClient && !hasLocalWeb) {
      setViewMode("native");
    } else if (!hasClient && hasLocalWeb) {
      setViewMode("web");
    } else if (hasClient) {
      setViewMode("native");
    }
  }, [pluginId, hasClient, hasLocalWeb]);

  const handleReload = () => {
    invalidateDshPluginCache(pluginId);
    setReloadKey((n) => n + 1);
    showToast("已重新加载插件模块", "info");
  };

  const handleEnableNow = async () => {
    setEnabling(true);
    try {
      await api.patchPlugin(pluginId, { enabled: true });
      await refreshOverview();
      showToast(`已启用「${plugin?.label || pluginId}」`, "ok");
    } catch (err: any) {
      showToast(err?.message || "启用插件失败", "error");
    } finally {
      setEnabling(false);
    }
  };

  if (!plugin || !plugin.enabled) {
    const missing = !plugin;
    return (
      <div
        data-testid={`plugin-workbench-view-${pluginId}`}
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          height: "100%",
          width: "100%",
          padding: 32,
          background: "var(--bg-canvas)",
          color: "var(--text)",
          boxSizing: "border-box",
        }}
      >
        <div
          style={{
            maxWidth: 440,
            width: "100%",
            padding: "24px 26px",
            borderRadius: "var(--radius-card, 12px)",
            border: "1px solid var(--border)",
            background: "var(--surface-card)",
            display: "flex",
            flexDirection: "column",
            gap: 12,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
            <AlertCircle size={18} style={{ color: "var(--amber)", flexShrink: 0 }} />
            <strong
              title={plugin?.label || pluginId}
              style={{
                fontSize: 14.5,
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {missing ? `未找到插件「${pluginId}」` : `插件「${plugin.label || pluginId}」当前已停用`}
            </strong>
          </div>
          <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.6, color: "var(--text-muted)" }}>
            {missing
              ? "该工作台插件可能已卸载或未在 registry/tools.json 与 local.overrides.json 中注册。"
              : "启用该插件后即可在当前全屏工作台视图中直接加载并交互。"}
          </p>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4 }}>
            {!missing && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={enabling}
                data-testid="plugin-workbench-enable-btn"
                onClick={() => void handleEnableNow()}
              >
                <Power size={13} />
                <span>{enabling ? "启用中..." : "立即启用"}</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              onClick={() => setActiveTab("plugins")}
            >
              <SlidersHorizontal size={13} />
              <span>前往插件管理</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  const displayTitle = plugin.ui?.nav_label || plugin.label || pluginId;
  const displayDesc = plugin.description || "";
  const effectiveMode: "native" | "web" =
    viewMode === "native" && hasClient ? "native" : hasLocalWeb ? "web" : "native";
  const badgeLabel = effectiveMode === "native" ? "原生工作台" : "本地 Web";

  return (
    <div
      data-testid={`plugin-workbench-view-${pluginId}`}
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        width: "100%",
        minHeight: 0,
        background: "var(--bg-canvas)",
        color: "var(--text)",
      }}
    >
      <header
        style={{
          height: 38,
          flexShrink: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          padding: "0 14px",
          borderBottom: "1px solid var(--border)",
          background: "var(--surface-card)",
          boxSizing: "border-box",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            minWidth: 0,
            flex: 1,
          }}
        >
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              color: "var(--accent)",
              flexShrink: 0,
            }}
          >
            <PluginGlyph plugin={plugin} pluginId={pluginId} size={15} />
          </span>
          <span
            title={displayTitle}
            style={{
              fontSize: 13,
              fontWeight: 600,
              color: "var(--text)",
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            {displayTitle}
          </span>
          <span
            style={{
              fontSize: 11,
              fontWeight: 500,
              padding: "3px 7px",
              borderRadius: "var(--radius-chip, 999px)",
              background: "var(--accent-soft, color-mix(in srgb, var(--accent) 12%, transparent))",
              color: "var(--accent)",
              whiteSpace: "nowrap",
              flexShrink: 0,
              lineHeight: 1,
            }}
          >
            {badgeLabel}
          </span>
          {displayDesc && (
            <span
              title={displayDesc}
              style={{
                fontSize: 11.5,
                color: "var(--text-muted)",
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {displayDesc}
            </span>
          )}
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            flexShrink: 0,
          }}
        >
          {hasClient && hasLocalWeb && (
            <SlidingIndicatorTrack activeKey={effectiveMode} className="ade-pill-tabs">
              <button
                type="button"
                className={`ade-pill-tab ${effectiveMode === "native" ? "active" : ""}`}
                style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}
                onClick={() => setViewMode("native")}
              >
                原生
              </button>
              <button
                type="button"
                className={`ade-pill-tab ${effectiveMode === "web" ? "active" : ""}`}
                style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}
                onClick={() => setViewMode("web")}
              >
                网页
              </button>
            </SlidingIndicatorTrack>
          )}
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            data-testid="plugin-workbench-reload-btn"
            title="重新加载插件模块"
            style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}
            onClick={handleReload}
          >
            <RefreshCw size={12} />
            <span>重载</span>
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="在独立悬浮窗中打开"
            style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}
            onClick={() => openPluginFloatingWindow(plugin)}
          >
            <Maximize2 size={12} />
            <span>小窗弹出</span>
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="打开引擎与插件管理"
            style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}
            onClick={() => setActiveTab("plugins")}
          >
            <SlidersHorizontal size={12} />
            <span>插件管理</span>
          </button>
        </div>
      </header>

      <div
        style={{
          flex: 1,
          minHeight: 0,
          position: "relative",
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
        }}
      >
        {effectiveMode === "native" && hasClient ? (
          <DshPluginHost
            key={`${pluginId}-${reloadKey}`}
            pluginId={pluginId}
            routePrefix={pluginId}
          />
        ) : hasLocalWeb ? (
          <iframe
            key={`${pluginId}-web-${reloadKey}`}
            src={resolvePluginIframeUrl(plugin, plugin.web_url)}
            title={displayTitle}
            style={{
              width: "100%",
              height: "100%",
              border: "none",
              display: "block",
              background: "var(--bg-canvas)",
            }}
          />
        ) : (
          <div
            style={{
              flex: 1,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 10,
              color: "var(--text-muted)",
              fontSize: 13,
            }}
          >
            <span>该插件未提供原生前端模块（client.js）或本地回环 Web 地址。</span>
            {plugin.web_url && (
              <a
                href={plugin.web_url}
                target="_blank"
                rel="noreferrer"
                className="btn btn-xs btn-secondary"
              >
                <ExternalLink size={12} />
                <span>在外部浏览器打开</span>
              </a>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
