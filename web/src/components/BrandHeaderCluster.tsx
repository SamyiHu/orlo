import React, { useEffect, useId, useRef, useState } from "react";
import { Check, PanelLeftClose, RotateCw, Search, WifiOff } from "lucide-react";
import { useI18n } from "../i18n";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";

interface BrandHeaderClusterProps {
  variant: "expanded" | "collapsed";
  showActions?: boolean;
  onOpenQuickSearch?: () => void;
}

export const BrandHeaderCluster: React.FC<BrandHeaderClusterProps> = ({
  variant,
  showActions = true,
  onOpenQuickSearch,
}) => {
  const { t, pick } = useI18n();
  const brandGradId = `ade-brand-bg-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const overview = useRunStore((s) => s.overview);
  const overviewError = useRunStore((s) => s.overviewError);
  const refreshOverview = useRunStore((s) => s.refreshOverview);
  const sseConnected = useRunStore((s) => s.sseConnected);
  const reconnectEvents = useRunStore((s) => s.reconnectEvents);
  const sidebarCollapsed = useWorkbenchStore((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useWorkbenchStore((s) => s.setSidebarCollapsed);

  const [sseOfflineVisible, setSseOfflineVisible] = useState(false);
  const [brandRetrying, setBrandRetrying] = useState(false);
  const [brandRecovered, setBrandRecovered] = useState(false);
  const brandRecoverTimerRef = useRef<number | null>(null);

  // Debounce SSE offline tag so cold startup handshake never flickers.
  useEffect(() => {
    if (sseConnected) {
      setSseOfflineVisible(false);
      return;
    }
    const timer = window.setTimeout(() => setSseOfflineVisible(true), 2200);
    return () => window.clearTimeout(timer);
  }, [sseConnected]);

  useEffect(
    () => () => {
      if (brandRecoverTimerRef.current !== null) {
        window.clearTimeout(brandRecoverTimerRef.current);
      }
    },
    []
  );

  const handleBrandRetry = async () => {
    if (brandRetrying) return;
    setBrandRetrying(true);
    try {
      if (!sseConnected) reconnectEvents();
      const ov = await refreshOverview();
      if (ov) {
        setBrandRecovered(true);
        if (brandRecoverTimerRef.current !== null) {
          window.clearTimeout(brandRecoverTimerRef.current);
        }
        brandRecoverTimerRef.current = window.setTimeout(() => {
          setBrandRecovered(false);
          brandRecoverTimerRef.current = null;
        }, 900);
      }
    } finally {
      setBrandRetrying(false);
    }
  };

  const statusKind: "error" | "offline" | "recovered" | "sandbox" | null = overviewError
    ? "error"
    : sseOfflineVisible
      ? "offline"
      : brandRecovered
        ? "recovered"
        : overview?.test_mode
          ? "sandbox"
          : null;

  const brandMark = (
    <span className="ade-brand-mark" aria-hidden="true">
      <svg viewBox="0 0 64 64" width="26" height="26" fill="none" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id={brandGradId} x1="3" y1="3" x2="61" y2="61" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#faf8f4" />
            <stop offset="100%" stopColor="#efece5" />
          </linearGradient>
        </defs>
        <rect x="3" y="3" width="58" height="58" rx="14.5" fill={`url(#${brandGradId})`} stroke="rgba(15,23,42,0.14)" strokeWidth="1.2" />
        <path d="M17.3 20.2L29.1 32L17.3 43.8" stroke="#111317" strokeWidth="5.6" strokeLinecap="butt" strokeLinejoin="miter" />
        <path d="M23.7 26.6A12.16 12.16 0 1 1 27.1 41.6" stroke="#111317" strokeWidth="5.6" strokeLinecap="butt" />
        <circle cx="46.7" cy="32" r="4.65" fill="#111317" />
      </svg>
      {variant === "collapsed" && statusKind && (
        <span className={`ade-brand-collapsed-dot is-${statusKind}`} aria-hidden="true" />
      )}
    </span>
  );

  if (variant === "collapsed") {
    const collapsedTitle =
      statusKind === "error"
        ? pick(`Orlo · 加载概览失败：${overviewError}（点击重试）`, `Orlo · Overview error: ${overviewError} (click to retry)`)
        : statusKind === "offline"
          ? pick("Orlo · 实时事件流已断开（点击重连）", "Orlo · Live stream disconnected (click to reconnect)")
          : statusKind === "sandbox"
            ? pick("Orlo · 测试沙盒模式 (--test-mode)", "Orlo · Isolated sandbox mode (--test-mode)")
            : "Orlo";
    return (
      <button
        type="button"
        className="ade-rail-brand-btn"
        data-testid="sidebar-collapsed-brand"
        title={collapsedTitle}
        aria-label={collapsedTitle}
        tabIndex={sidebarCollapsed ? 0 : -1}
        onClick={() => {
          if (statusKind === "error" || statusKind === "offline") {
            void handleBrandRetry();
          }
          setActiveTab("threads");
        }}
      >
        {brandMark}
      </button>
    );
  }

  return (
    <div className="ade-sidebar-top">
      <div className="ade-brand-group">
        <div className="ade-brand" onClick={() => setActiveTab("threads")}>
          {brandMark}
          <span className="ade-brand-title">Orlo</span>
        </div>
        {overviewError ? (
          <button
            type="button"
            className="ade-brand-status-tag is-error"
            data-testid="sidebar-brand-status"
            data-status="error"
            disabled={brandRetrying}
            title={pick(
              `加载概览失败：${overviewError}（点击重试）`,
              `Failed to load overview: ${overviewError} (click to retry)`
            )}
            onClick={() => void handleBrandRetry()}
          >
            <RotateCw size={11} className={brandRetrying ? "spin" : undefined} aria-hidden="true" />
            <span>{brandRetrying ? pick("重试中", "Retrying") : pick("重试", "Retry")}</span>
          </button>
        ) : sseOfflineVisible ? (
          <button
            type="button"
            className="ade-brand-status-tag is-offline"
            data-testid="sidebar-brand-status"
            data-status="offline"
            disabled={brandRetrying}
            title={pick("实时事件流已断开，点击重连", "Live event stream disconnected, click to reconnect")}
            onClick={() => void handleBrandRetry()}
          >
            {brandRetrying ? (
              <RotateCw size={11} className="spin" aria-hidden="true" />
            ) : (
              <WifiOff size={11} aria-hidden="true" />
            )}
            <span>{brandRetrying ? pick("重连中", "Connecting") : pick("离线", "Offline")}</span>
          </button>
        ) : brandRecovered ? (
          <span
            className="ade-brand-status-tag is-recovered"
            data-testid="sidebar-brand-status"
            data-status="recovered"
          >
            <Check size={11} aria-hidden="true" />
            <span>{pick("已恢复", "Restored")}</span>
          </span>
        ) : overview?.test_mode ? (
          <span
            className="ade-brand-status-tag is-sandbox"
            data-testid="sidebar-brand-status"
            data-status="sandbox"
            title={pick(
              "测试沙盒模式 (--test-mode)：数据隔离在临时目录，不影响正式会话",
              "Isolated sandbox mode (--test-mode): temporary data directory, real workspace untouched"
            )}
          >
            {pick("沙盒", "Sandbox")}
          </span>
        ) : null}
      </div>

      {showActions && (
        <div className="ade-top-actions">
          <button
            type="button"
            className="ade-icon-btn sm ade-top-search-btn"
            title={`${t("nav.quickSearch")} (Ctrl+K)`}
            aria-label={`${t("nav.quickSearch")} (Ctrl+K)`}
            tabIndex={sidebarCollapsed ? -1 : 0}
            onClick={onOpenQuickSearch}
          >
            <Search size={14} />
          </button>
          <button
            type="button"
            className="ade-icon-btn sm ade-sidebar-toggle-btn"
            title={t("nav.collapseSidebar")}
            aria-label={t("nav.collapseSidebar")}
            tabIndex={sidebarCollapsed ? -1 : 0}
            onClick={() => setSidebarCollapsed(true)}
          >
            <PanelLeftClose size={14} />
          </button>
        </div>
      )}
    </div>
  );
};
