import React, { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2,
  FlaskConical,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  XCircle,
} from "lucide-react";
import { api } from "../../api/client";
import { SelectPopover } from "../../components/SelectPopover";
import type { EvalReport, EvalSuiteSummary, HookRule } from "../../types";

export interface HarnessGovernanceSectionProps {
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

const HOOK_EVENT_LABELS: Record<string, string> = {
  pre_tool_use: "PreToolUse",
  post_turn: "PostTurn",
  pre_merge: "PreMerge",
};

const HOOK_ACTION_LABELS: Record<string, string> = {
  block_if_match: "正则阻断",
  run_command: "执行验证命令",
  auto_review_diff: "自动 Diff 审阅",
};

export const HarnessGovernanceSection: React.FC<HarnessGovernanceSectionProps> = ({
  showToast,
}) => {
  const [hooks, setHooks] = useState<HookRule[]>([]);
  const [loadingHooks, setLoadingHooks] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [addingHook, setAddingHook] = useState(false);

  // Add Hook form state
  const [newName, setNewName] = useState("");
  const [newEvent, setNewEvent] = useState<"pre_tool_use" | "post_turn" | "pre_merge">("post_turn");
  const [newAction, setNewAction] = useState<"block_if_match" | "run_command" | "auto_review_diff">(
    "run_command"
  );
  const [newPatternOrCmd, setNewPatternOrCmd] = useState("");
  const [savingHook, setSavingHook] = useState(false);

  // Golden Eval state
  const [suites, setSuites] = useState<EvalSuiteSummary[]>([]);
  const [selectedSuiteId, setSelectedSuiteId] = useState("builtin_ade_smoke");
  const [reports, setReports] = useState<EvalReport[]>([]);
  const [runningEval, setRunningEval] = useState(false);

  const loadGovernanceData = useCallback(async () => {
    setLoadingHooks(true);
    try {
      const [hookRes, suiteRes, reportRes] = await Promise.all([
        api.listHooks().catch(() => ({ schema_version: "1.0", hooks: [] })),
        api.listEvalSuites().catch(() => ({ ok: true, suites: [] })),
        api.listEvalReports().catch(() => ({ ok: true, reports: [] })),
      ]);
      setHooks(Array.isArray(hookRes?.hooks) ? hookRes.hooks : []);
      const suiteList = Array.isArray(suiteRes?.suites) ? suiteRes.suites : [];
      setSuites(suiteList);
      if (suiteList.length > 0 && !suiteList.some((s) => s.id === selectedSuiteId)) {
        setSelectedSuiteId(suiteList[0].id);
      }
      setReports(Array.isArray(reportRes?.reports) ? reportRes.reports : []);
    } finally {
      setLoadingHooks(false);
    }
  }, [selectedSuiteId]);

  useEffect(() => {
    void loadGovernanceData();
  }, [loadGovernanceData]);

  const handleToggleHook = async (rule: HookRule, enabled: boolean) => {
    setTogglingId(rule.id);
    try {
      await api.upsertHook({ ...rule, enabled });
      setHooks((prev) => prev.map((h) => (h.id === rule.id ? { ...h, enabled } : h)));
      showToast(`${enabled ? "已启用" : "已停用"} Hook「${rule.name || rule.id}」`, "ok");
    } catch (err: any) {
      showToast(err?.message || "更新 Hook 失败", "error");
    } finally {
      setTogglingId(null);
    }
  };

  const handleDeleteHook = async (rule: HookRule) => {
    try {
      await api.deleteHook(rule.id);
      setHooks((prev) => prev.filter((h) => h.id !== rule.id));
      showToast(`已删除 Hook「${rule.name || rule.id}」`, "info");
    } catch (err: any) {
      showToast(err?.message || "删除 Hook 失败", "error");
    }
  };

  const handleCreateHook = async () => {
    const cleanName = newName.trim();
    const cleanTarget = newPatternOrCmd.trim();
    if (!cleanName) {
      showToast("请填写 Hook 名称", "error");
      return;
    }
    if (newAction === "block_if_match" && !cleanTarget) {
      showToast("请填写需要阻断的正则表达式", "error");
      return;
    }
    if (newAction === "run_command" && !cleanTarget) {
      showToast("请填写要执行的验证命令（如 cargo check）", "error");
      return;
    }
    setSavingHook(true);
    try {
      const id = `hook-${Date.now().toString(36)}`;
      const rule: HookRule = {
        id,
        name: cleanName,
        event: newEvent,
        enabled: true,
        action: newAction,
        match_pattern: newAction === "block_if_match" ? cleanTarget : null,
        command: newAction === "run_command" ? cleanTarget : null,
        blocking: newEvent !== "post_turn",
        only_when_diff: newEvent === "post_turn",
        reason: cleanName,
      };
      const res = await api.upsertHook(rule);
      setHooks((prev) => [...prev, res.hook || rule]);
      setNewName("");
      setNewPatternOrCmd("");
      setAddingHook(false);
      showToast(`已添加确定性 Hook「${cleanName}」`, "ok");
    } catch (err: any) {
      showToast(err?.message || "创建 Hook 失败", "error");
    } finally {
      setSavingHook(false);
    }
  };

  const handleRunEval = async () => {
    setRunningEval(true);
    try {
      const res = await api.runEvalSuite({ suite_id: selectedSuiteId });
      if (res?.report) {
        setReports((prev) => [res.report, ...prev.filter((r) => r.report_id !== res.report.report_id)]);
        showToast(
          `黄金轨迹评测完成：通过 ${res.report.passed_cases}/${res.report.total_cases}（${Math.round(res.report.pass_rate_pct)}%）`,
          res.report.passed_cases === res.report.total_cases ? "ok" : "info"
        );
      }
    } catch (err: any) {
      showToast(err?.message || "运行评测套件失败", "error");
    } finally {
      setRunningEval(false);
    }
  };

  const latestReport = reports[0] || null;

  return (
    <>
      {/* Deterministic Hooks Guardrails */}
      <div className="ade-settings-section" data-testid="settings-hooks-section">
        <div className="ade-settings-section-bar">
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <ShieldCheck size={14} style={{ color: "var(--accent)", flexShrink: 0 }} />
            <h3>确定性 Hooks 护栏</h3>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              disabled={loadingHooks}
              onClick={() => void loadGovernanceData()}
            >
              <RefreshCw size={12} className={loadingHooks ? "spin" : ""} />
              <span>刷新</span>
            </button>
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              data-testid="hooks-toggle-add-btn"
              onClick={() => setAddingHook((v) => !v)}
            >
              <Plus size={12} />
              <span>{addingHook ? "收起" : "添加 Hook"}</span>
            </button>
          </div>
        </div>

        <section className="info-card ade-settings-card is-grouped">
          {addingHook && (
            <div className="ade-settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 10 }}>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "minmax(180px, 1.4fr) minmax(130px, 1fr) minmax(130px, 1fr)",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <input
                  className="input"
                  style={{ height: 30, minHeight: 30 }}
                  placeholder="规则名称（如 禁止 force-push / 跑单测）"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                />
                <SelectPopover
                  size="sm"
                  ariaLabel="触发阶段"
                  value={newEvent}
                  options={[
                    { value: "pre_tool_use", label: "PreToolUse" },
                    { value: "post_turn", label: "PostTurn" },
                    { value: "pre_merge", label: "PreMerge" },
                  ]}
                  onChange={(v) => setNewEvent(v as any)}
                />
                <SelectPopover
                  size="sm"
                  ariaLabel="执行动作"
                  value={newAction}
                  options={[
                    { value: "block_if_match", label: "正则阻断" },
                    { value: "run_command", label: "执行验证命令" },
                    { value: "auto_review_diff", label: "自动 Diff 审阅" },
                  ]}
                  onChange={(v) => setNewAction(v as any)}
                />
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                {newAction !== "auto_review_diff" && (
                  <input
                    className="input mono"
                    style={{ flex: 1, height: 30, minHeight: 30 }}
                    placeholder={
                      newAction === "block_if_match"
                        ? "正则匹配模式（如 git\\s+push\\s+--force）"
                        : "验证命令（如 cargo check 或 npm run build）"
                    }
                    value={newPatternOrCmd}
                    onChange={(e) => setNewPatternOrCmd(e.target.value)}
                  />
                )}
                <button
                  type="button"
                  className="btn btn-xs btn-primary"
                  disabled={savingHook}
                  onClick={() => void handleCreateHook()}
                >
                  {savingHook ? <Loader2 size={12} className="spin" /> : <Plus size={12} />}
                  <span>保存规则</span>
                </button>
              </div>
            </div>
          )}

          {hooks.length === 0 ? (
            <div className="ade-settings-row">
              <div className="ade-settings-label">
                <strong>暂无已配置的确定性 Hook</strong>
                <span>支持在工具调用前拦截、回合结束后自动验证与合并前门禁</span>
              </div>
            </div>
          ) : (
            hooks.map((rule) => {
              const detailText =
                rule.command ||
                rule.match_pattern ||
                rule.reason ||
                HOOK_ACTION_LABELS[rule.action] ||
                rule.action;
              const isBuiltin = rule.id.startsWith("builtin_");
              return (
                <div key={rule.id} className="ade-settings-row" data-testid={`hook-row-${rule.id}`}>
                  <div className="ade-settings-label" style={{ minWidth: 0 }}>
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <strong>{rule.name || rule.id}</strong>
                      <span
                        className="badge mono"
                        style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}
                      >
                        {HOOK_EVENT_LABELS[rule.event] || rule.event}
                      </span>
                      <span
                        className="badge"
                        style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}
                      >
                        {HOOK_ACTION_LABELS[rule.action] || rule.action}
                      </span>
                    </div>
                    <span className="mono" title={detailText} style={{ overflowWrap: "anywhere" }}>
                      {detailText}
                    </span>
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                    <label className="ade-switch">
                      <input
                        type="checkbox"
                        checked={Boolean(rule.enabled)}
                        disabled={togglingId === rule.id}
                        onChange={(e) => void handleToggleHook(rule, e.target.checked)}
                      />
                      <span>{rule.enabled ? "已开启" : "已停用"}</span>
                    </label>
                    {!isBuiltin && (
                      <button
                        type="button"
                        className="ade-icon-btn sm"
                        title="删除自定义 Hook"
                        onClick={() => void handleDeleteHook(rule)}
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </section>
      </div>

      {/* Golden Trajectory Eval Suite */}
      <div className="ade-settings-section" data-testid="settings-eval-section">
        <div className="ade-settings-section-bar">
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <FlaskConical size={14} style={{ color: "var(--accent)", flexShrink: 0 }} />
            <h3>黄金轨迹回归评测 (Golden Eval)</h3>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            {suites.length > 0 && (
              <div style={{ width: 200 }}>
                <SelectPopover
                  size="xs"
                  ariaLabel="评测套件"
                  value={selectedSuiteId}
                  options={suites.map((s) => ({
                    value: s.id,
                    label: s.name || s.id,
                    subtitle: `${s.cases?.length || 0} 用例`,
                  }))}
                  onChange={(v) => setSelectedSuiteId(v)}
                />
              </div>
            )}
            <button
              type="button"
              className="btn btn-xs btn-primary"
              data-testid="eval-run-btn"
              disabled={runningEval}
              onClick={() => void handleRunEval()}
            >
              {runningEval ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
              <span>{runningEval ? "评测中…" : "运行回归评测"}</span>
            </button>
          </div>
        </div>

        <section className="info-card ade-settings-card is-grouped">
          {latestReport ? (
            <>
              <div className="ade-settings-row" data-testid="eval-latest-summary">
                <div className="ade-settings-label">
                  <strong>{latestReport.suite_name || latestReport.suite_id}</strong>
                  <span className="mono" style={{ fontVariantNumeric: "tabular-nums" }}>
                    通过率 {Math.round(latestReport.pass_rate_pct)}% ({latestReport.passed_cases}/
                    {latestReport.total_cases}) · 平均耗时 {latestReport.avg_duration_ms}ms · 工具准确率{" "}
                    {Math.round(latestReport.tool_accuracy_pct)}% · 单成功消耗{" "}
                    {Math.round(latestReport.cost_per_success_tokens)} tok
                  </span>
                </div>
                <span
                  className="badge"
                  style={{
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                    lineHeight: 1,
                    color:
                      latestReport.passed_cases === latestReport.total_cases
                        ? "var(--emerald)"
                        : "var(--amber)",
                  }}
                >
                  {latestReport.passed_cases === latestReport.total_cases ? (
                    <CheckCircle2 size={11} style={{ marginRight: 3 }} />
                  ) : (
                    <XCircle size={11} style={{ marginRight: 3 }} />
                  )}
                  {latestReport.passed_cases}/{latestReport.total_cases} 通过
                </span>
              </div>
              {latestReport.results.map((c) => (
                <div key={c.case_id} className="ade-settings-row">
                  <div className="ade-settings-label" style={{ minWidth: 0 }}>
                    <strong>{c.name || c.case_id}</strong>
                    <span className="mono" style={{ fontVariantNumeric: "tabular-nums" }}>
                      {c.kind} · {c.duration_ms}ms · {c.observed_status}
                      {!c.passed && c.failure_reasons?.length
                        ? ` · ${c.failure_reasons.join("; ")}`
                        : ""}
                    </span>
                  </div>
                  <span
                    className="badge"
                    style={{
                      whiteSpace: "nowrap",
                      flexShrink: 0,
                      lineHeight: 1,
                      color: c.passed ? "var(--emerald)" : "var(--danger)",
                    }}
                  >
                    {c.passed ? "PASS" : "FAIL"}
                  </span>
                </div>
              ))}
            </>
          ) : (
            <div className="ade-settings-row">
              <div className="ade-settings-label">
                <strong>尚未生成回归评测报告</strong>
                <span>
                  点击右上角「运行回归评测」，在隔离临时沙箱中零费用验证轨迹响应、隐私防泄漏与确定性校验
                </span>
              </div>
            </div>
          )}
        </section>
      </div>
    </>
  );
};
