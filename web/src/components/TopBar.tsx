import React from "react";
import {
  Activity,
  Blocks,
  Bot,
  Inbox,
  MessageSquare,
  Eye,
  EyeOff,
  Lock,
  Moon,
  PenTool,
  Play,
  Sparkles,
  Sun,
  Workflow,
} from "lucide-react";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";

interface TopBarProps {
  theme: "dark" | "light";
  onToggleTheme: () => void;
}

export const TopBar: React.FC<TopBarProps> = ({ theme, onToggleTheme }) => {
  const mode = useGraphStore((s) => s.mode);
  const setMode = useGraphStore((s) => s.setMode);
  const activeTab = useGraphStore((s) => s.activeTab);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);

  const overview = useRunStore((s) => s.overview);
  const viewMode = useRunStore((s) => s.viewMode);
  const setViewMode = useRunStore((s) => s.setViewMode);
  const sseConnected = useRunStore((s) => s.sseConnected);

  const plugins = (overview?.plugins || []).filter((p) => (p.tool_id || p.id) !== "orlo-runtime");
  const pendingProposals = overview?.pending_proposals || 0;
  const inboxCount = overview?.inbox_count || 0;
  const locksCount = overview?.locks?.length || 0;

  return (
    <header className="topbar">
      <div className="topbar-left">
        <div className="brand">
          <span className="brand-mark">
            <Workflow size={14} strokeWidth={2.2} />
          </span>
          <span>Workflow Studio</span>
        </div>

        <div className="seg-control" role="tablist" aria-label="Studio mode">
          <button
            type="button"
            className={`seg-btn ${activeTab === "studio" && mode === "build" ? "active" : ""}`}
            onClick={() => {
              setActiveTab("studio");
              setMode("build");
            }}
          >
            <PenTool size={13} />
            <span>编排画布</span>
          </button>
          <button
            type="button"
            className={`seg-btn ${activeTab === "studio" && mode === "run" ? "active" : ""}`}
            onClick={() => {
              setActiveTab("studio");
              setMode("run");
            }}
          >
            <Play size={13} />
            <span>运行监控</span>
          </button>
        </div>

        <nav style={{ display: "flex", alignItems: "center", gap: 4, marginLeft: 4 }}>
          <button
            type="button"
            className={`nav-tab ${activeTab === "inbox" ? "active" : ""}`}
            onClick={() => setActiveTab("inbox")}
          >
            <Inbox size={13} />
            <span>收件箱</span>
            {inboxCount > 0 && <span className="badge badge-amber">{inboxCount}</span>}
          </button>
          <button
            type="button"
            className={`nav-tab ${activeTab === "threads" ? "active" : ""}`}
            onClick={() => setActiveTab("threads")}
          >
            <MessageSquare size={13} />
            <span>日常会话</span>
          </button>
          <button
            type="button"
            className={`nav-tab ${activeTab === "bots" ? "active" : ""}`}
            onClick={() => setActiveTab("bots")}
          >
            <Bot size={13} />
            <span>自动化 Bot</span>
          </button>
          <button
            type="button"
            className={`nav-tab ${activeTab === "plugins" ? "active" : ""}`}
            onClick={() => setActiveTab("plugins")}
          >
            <Blocks size={13} />
            <span>插件总线</span>
          </button>
          <button
            type="button"
            className={`nav-tab ${activeTab === "proposals" ? "active" : ""}`}
            onClick={() => setActiveTab("proposals")}
          >
            <Sparkles size={13} />
            <span>进化提案</span>
            {pendingProposals > 0 && <span className="badge badge-amber">{pendingProposals}</span>}
          </button>
          <button
            type="button"
            className={`nav-tab ${activeTab === "locks" ? "active" : ""}`}
            onClick={() => setActiveTab("locks")}
          >
            <Lock size={13} />
            <span>资源锁</span>
            {locksCount > 0 && <span className="badge">{locksCount}</span>}
          </button>
        </nav>
      </div>

      <div className="topbar-right">
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {plugins.map((p) => {
            const pid = p.tool_id || p.id || "plugin";
            const st = String(p.live_status || p.status || "").toUpperCase();
            const dotClass =
              st === "ONLINE" || st === "READY"
                ? "online"
                : st === "OFFLINE" || st === "ERROR"
                ? "error"
                : "warn";
            return (
              <button
                key={pid}
                type="button"
                className="plugin-pill"
                title={`${pid}: ${st}${p.latency_ms != null ? ` (${p.latency_ms}ms)` : ""}${p.probe_detail ? ` · ${p.probe_detail}` : ""}`}
                onClick={() => setActiveTab("plugins")}
              >
                <span className={`dot ${dotClass}`} />
                <span>{pid}</span>
              </button>
            );
          })}
        </div>

        <div className="seg-control" title="切换本地视图与脱敏 AI 视图">
          <button
            type="button"
            className={`seg-btn ${viewMode === "local" ? "active" : ""}`}
            onClick={() => setViewMode("local")}
          >
            <Eye size={12} />
            <span>本地</span>
          </button>
          <button
            type="button"
            className={`seg-btn ${viewMode === "ai" ? "active" : ""}`}
            onClick={() => setViewMode("ai")}
          >
            <EyeOff size={12} />
            <span>脱敏</span>
          </button>
        </div>

        <span
          className="badge"
          title={sseConnected ? "实时事件流已连接" : "事件流重连中"}
          style={{ gap: 5 }}
        >
          <Activity size={11} style={{ color: sseConnected ? "var(--emerald)" : "var(--text-subtle)" }} />
          <span>{sseConnected ? "实时" : "离线"}</span>
        </span>

        <button
          type="button"
          className="btn btn-sm btn-icon"
          title={theme === "dark" ? "切换浅色主题" : "切换深色主题"}
          onClick={onToggleTheme}
        >
          {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
        </button>
      </div>
    </header>
  );
};
