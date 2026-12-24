import React from "react";
import { Check, Download, FolderOpen, Loader2, RefreshCw, Search, Trash2 } from "lucide-react";
import { api, type AppSettingsPayload, type LogsResponse } from "../../api/client";
import { SelectPopover } from "../../components/SelectPopover";
import {
  LOG_FILTER_LEVELS,
  LOG_LEVEL_OPTIONS,
  LOG_SOURCE_OPTIONS,
  formatBytes,
} from "./constants";

interface LogsTabProps {
  settings: AppSettingsPayload | null;
  logsData: LogsResponse | null;
  logsLoading: boolean;
  saving: boolean;
  logLevel: "DEBUG" | "INFO" | "WARNING" | "ERROR";
  httpAccessLog: boolean;
  logMaxMb: number;
  logBackupCount: number;
  filterLevel: string;
  filterSource: string;
  filterSearch: string;
  autoRefresh: boolean;
  logEndRef: React.RefObject<HTMLDivElement | null>;
  onChangeLogLevel: (v: "DEBUG" | "INFO" | "WARNING" | "ERROR") => void;
  onChangeHttpAccessLog: (v: boolean) => void;
  onChangeLogMaxMb: (v: number) => void;
  onChangeLogBackupCount: (v: number) => void;
  onChangeFilterLevel: (v: string) => void;
  onChangeFilterSource: (v: string) => void;
  onChangeFilterSearch: (v: string) => void;
  onChangeAutoRefresh: (v: boolean) => void;
  onSaveLoggingConfig: () => void;
  onRefreshLogs: () => void;
  onOpenLogsDir: () => void;
  onClearLogs: () => void;
}

export const LogsTab: React.FC<LogsTabProps> = ({
  settings,
  logsData,
  logsLoading,
  saving,
  logLevel,
  httpAccessLog,
  logMaxMb,
  logBackupCount,
  filterLevel,
  filterSource,
  filterSearch,
  autoRefresh,
  logEndRef,
  onChangeLogLevel,
  onChangeHttpAccessLog,
  onChangeLogMaxMb,
  onChangeLogBackupCount,
  onChangeFilterLevel,
  onChangeFilterSource,
  onChangeFilterSearch,
  onChangeAutoRefresh,
  onSaveLoggingConfig,
  onRefreshLogs,
  onOpenLogsDir,
  onClearLogs,
}) => {
  const entries = logsData?.entries || [];

  return (
    <div className="ade-logs-layout">
      {/* Logging Policy Card */}
      <div className="ade-settings-section">
        <div className="ade-settings-section-bar">
          <h3>
            <span>日志记录策略</span>
            <span className="ade-settings-section-note mono">
              {logsData?.log_file || settings?.runtime.log_file || "runs/logs/workflow-ade.log"}
            </span>
          </h3>
          <button
            type="button"
            className="btn btn-xs btn-primary"
            disabled={saving}
            onClick={onSaveLoggingConfig}
          >
            {saving ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
            <span>应用策略</span>
          </button>
        </div>
        <section className="info-card ade-settings-card is-padded">

        <div className="ade-log-policy-bar">
          <div className="ade-log-policy-item">
            <span>日志级别</span>
            <div style={{ width: 150 }}>
              <SelectPopover
                value={logLevel}
                options={LOG_LEVEL_OPTIONS}
                onChange={(val) => onChangeLogLevel(val as "DEBUG" | "INFO" | "WARNING" | "ERROR")}
                size="xs"
              />
            </div>
          </div>

          <label className="ade-switch">
            <input
              type="checkbox"
              checked={httpAccessLog}
              onChange={(e) => onChangeHttpAccessLog(e.target.checked)}
            />
            <span>记录 HTTP 访问日志</span>
          </label>

          <div className="ade-log-policy-item">
            <span>单文件上限 (MB)</span>
            <input
              type="number"
              className="input"
              style={{ width: 68, height: 26, padding: "0 6px" }}
              min={1}
              max={50}
              value={logMaxMb}
              onChange={(e) => onChangeLogMaxMb(Number(e.target.value))}
            />
          </div>

          <div className="ade-log-policy-item">
            <span>轮转保留份数</span>
            <input
              type="number"
              className="input"
              style={{ width: 64, height: 26, padding: "0 6px" }}
              min={1}
              max={20}
              value={logBackupCount}
              onChange={(e) => onChangeLogBackupCount(Number(e.target.value))}
            />
          </div>
        </div>
      </section>
      </div>

      {/* Live Log Console */}
      <section className="info-card ade-log-console-card">
        <div className="ade-log-toolbar">
          <div className="ade-log-filters">
            <div style={{ width: 98, flexShrink: 0 }}>
              <SelectPopover
                value={filterLevel}
                options={LOG_FILTER_LEVELS}
                onChange={onChangeFilterLevel}
                size="xs"
                ariaLabel="日志级别筛选"
              />
            </div>
            <div style={{ width: 112, flexShrink: 0 }}>
              <SelectPopover
                value={filterSource}
                options={LOG_SOURCE_OPTIONS}
                onChange={onChangeFilterSource}
                size="xs"
                ariaLabel="日志来源筛选"
              />
            </div>
            <label className="ade-log-search">
              <Search size={12} />
              <input
                type="text"
                placeholder="搜索日志关键词 / 路径 / 错误..."
                value={filterSearch}
                onChange={(e) => onChangeFilterSearch(e.target.value)}
              />
            </label>
          </div>

          <div className="ade-log-actions">
            <label className="ade-switch" style={{ fontSize: 11.5 }}>
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => onChangeAutoRefresh(e.target.checked)}
              />
              <span>3s 自动刷新</span>
            </label>
            <button type="button" className="btn btn-xs btn-secondary" onClick={onRefreshLogs}>
              <RefreshCw size={12} className={logsLoading ? "spin" : ""} />
              <span>刷新</span>
            </button>
            <a className="btn btn-xs btn-secondary" href={api.getLogsDownloadUrl()} download="workflow-ade.log">
              <Download size={12} />
              <span>下载</span>
            </a>
            <button type="button" className="btn btn-xs btn-secondary" onClick={onOpenLogsDir}>
              <FolderOpen size={12} />
              <span>打开目录</span>
            </button>
            <button type="button" className="btn btn-xs btn-danger-tinted" onClick={onClearLogs}>
              <Trash2 size={12} />
              <span>清空</span>
            </button>
          </div>
        </div>

        <div className="ade-log-meta-strip">
          <span>
            匹配 <strong>{logsData?.total_matched ?? entries.length}</strong> 条（显示最新 {entries.length} 条）
          </span>
          {logsData?.files && logsData.files.length > 0 && (
            <span className="mono" style={{ color: "var(--text-subtle)" }}>
              当前文件：{logsData.files[0].name} ({formatBytes(logsData.files[0].size_bytes)})
              {logsData.files.length > 1 ? ` · 共 ${logsData.files.length} 个轮转文件` : ""}
            </span>
          )}
        </div>

        <div className="ade-log-console mono">
          {entries.length === 0 ? (
            <div className="ade-empty-hint" style={{ padding: 28 }}>
              当前过滤条件下暂无日志记录
            </div>
          ) : (
            entries.map((entry, idx) => {
              const lvl = (entry.level || "INFO").toUpperCase();
              const lvlClass =
                lvl === "ERROR"
                  ? "err"
                  : lvl === "WARNING"
                  ? "warn"
                  : lvl === "DEBUG"
                  ? "dbg"
                  : "info";
              return (
                <div key={`${entry.ts}-${idx}`} className={`ade-log-row lvl-${lvlClass}`}>
                  <span className="ade-log-ts">{entry.ts || "--"}</span>
                  <span className={`ade-log-lvl ${lvlClass}`}>{lvl}</span>
                  <span className="ade-log-src" title={entry.logger}>
                    {entry.logger.replace(/^workflow\./, "")}
                  </span>
                  <span className="ade-log-msg">{entry.msg}</span>
                </div>
              );
            })
          )}
          <div ref={logEndRef} />
        </div>
      </section>
    </div>
  );
};
