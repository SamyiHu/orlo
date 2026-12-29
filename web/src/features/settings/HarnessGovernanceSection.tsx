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
import { useI18n } from "../../i18n";

export interface HarnessGovernanceSectionProps {
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

export const HarnessGovernanceSection: React.FC<HarnessGovernanceSectionProps> = ({
  showToast,
}) => {
  const { pick, t } = useI18n();
  const HOOK_EVENT_LABELS: Record<string, string> = {
    pre_tool_use: pick("工具调用前", "PreToolUse"),
    post_turn: pick("轮次结束后", "PostTurn"),
    pre_merge: pick("合并前", "PreMerge"),
  };
  const HOOK_ACTION_LABELS: Record<string, string> = {
    block_if_match: pick("正则阻断", "Regex Block"),
    run_command: pick("执行验证命令", "Run Verify Command"),
    auto_review_diff: pick("自动 Diff 审阅", "Auto Diff Review"),
  };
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
          pick(
            `黄金轨迹评测完成：通过 ${res.report.passed_cases}/${res.report.total_cases}（${Math.round(res.report.pass_rate_pct)}%）`,
            `Golden Eval complete: ${res.report.passed_cases}/${res.report.total_cases} passed (${Math.round(res.report.pass_rate_pct)}%)`
          ),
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
            <h3>{pick("确定性 Hooks 护栏", "Deterministic Hook Guardrails")}</h3>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              disabled={loadingHooks}
              onClick={() => void loadGovernanceData()}
            >
              <RefreshCw size={12} className={loadingHooks ? "spin" : ""} />
              <span>{t("common.refresh")}</span>
            </button>
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              data-testid="hooks-toggle-add-btn"
              onClick={() => setAddingHook((v) => !v)}
            >
              <Plus size={12} />
              <span>{addingHook ? pick("收起", "Collapse") : pick("添加 Hook", "Add Hook")}</span>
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
                  placeholder={pick("规则名称（如 禁止 force-push / 跑单测）", "Rule name (e.g. Block force-push / Run tests)")}
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                />
                <SelectPopover
                  size="sm"
                  ariaLabel={pick("触发阶段", "Trigger Event")}
                  value={newEvent}
                  options={[
                    { value: "pre_tool_use", label: HOOK_EVENT_LABELS.pre_tool_use },
                    { value: "post_turn", label: HOOK_EVENT_LABELS.post_turn },
                    { value: "pre_merge", label: HOOK_EVENT_LABELS.pre_merge },
                  ]}
                  onChange={(v) => setNewEvent(v as any)}
                />
                <SelectPopover
                  size="sm"
                  ariaLabel={pick("执行动作", "Action")}
                  value={newAction}
                  options={[
                    { value: "block_if_match", label: HOOK_ACTION_LABELS.block_if_match },
                    { value: "run_command", label: HOOK_ACTION_LABELS.run_command },
                    { value: "auto_review_diff", label: HOOK_ACTION_LABELS.auto_review_diff },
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
                        ? pick("正则匹配模式（如 git\\s+push\\s+--force）", "Regex pattern (e.g. git\\s+push\\s+--force)")
                        : pick("验证命令（如 cargo check 或 npm run build）", "Verify command (e.g. cargo check or npm run build)")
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
                  <span>{pick("保存规则", "Save Rule")}</span>
                </button>
              </div>
            </div>
          )}

          {hooks.length === 0 ? (
            <div className="ade-settings-row">
              <div className="ade-settings-label">
                <strong>{pick("暂无已配置的确定性 Hook", "No Deterministic Hooks Configured")}</strong>
                <span>{pick("支持在工具调用前拦截、回合结束后自动验证与合并前门禁", "Block dangerous tools before execution, run post-turn checks, or guard merges")}</span>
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
                      <strong>
                        {rule.name === "拦截破坏性 Git / 删库命令"
                          ? pick(rule.name, "Block Destructive Git / Delete Commands")
                          : rule.name || rule.id}
                      </strong>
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
                      <span>{rule.enabled ? t("common.enabled") : t("common.disabled")}</span>
                    </label>
                    {!isBuiltin && (
                      <button
                        type="button"
                        className="ade-icon-btn sm"
                        title={pick("删除自定义 Hook", "Delete custom hook")}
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
            <h3>{pick("黄金轨迹回归评测", "Golden Trajectory Eval")}</h3>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            {suites.length > 0 && (
              <div style={{ width: 200 }}>
                <SelectPopover
                  size="xs"
                  ariaLabel={pick("评测套件", "Eval Suite")}
                  value={selectedSuiteId}
                  options={suites.map((s) => ({
                    value: s.id,
                    label: s.name || s.id,
                    subtitle: pick(`${s.cases?.length || 0} 用例`, `${s.cases?.length || 0} cases`),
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
              <span>{runningEval ? pick("评测中…", "Running…") : pick("运行回归评测", "Run Eval Suite")}</span>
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
                    {pick(
                      `通过率 ${Math.round(latestReport.pass_rate_pct)}% (${latestReport.passed_cases}/${latestReport.total_cases}) · 平均耗时 ${latestReport.avg_duration_ms}ms · 工具准确率 ${Math.round(latestReport.tool_accuracy_pct)}% · 单成功消耗 ${Math.round(latestReport.cost_per_success_tokens)} tok`,
                      `Pass ${Math.round(latestReport.pass_rate_pct)}% (${latestReport.passed_cases}/${latestReport.total_cases}) · Avg ${latestReport.avg_duration_ms}ms · Tool Acc ${Math.round(latestReport.tool_accuracy_pct)}% · ${Math.round(latestReport.cost_per_success_tokens)} tok/pass`
                    )}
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
                  {pick(`${latestReport.passed_cases}/${latestReport.total_cases} 通过`, `${latestReport.passed_cases}/${latestReport.total_cases} passed`)}
                </span>
              </div>
              {latestReport.results.map((c) => (
                <div key={c.case_id} className="ade-settings-row">
                  <div className="ade-settings-label" style={{ minWidth: 0 }}>
                    <strong>
                      {c.name === "ACP 对话基础响应与低延迟验证"
                        ? pick(c.name, "ACP Chat Response & Latency Smoke Check")
                        : c.name === "OS 轻沙箱环境隔离与确定性退出码"
                          ? pick(c.name, "OS Lightweight Sandbox Isolation & Deterministic Exit Code")
                          : c.name || c.case_id}
                    </strong>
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
                    {c.passed ? pick("通过", "PASS") : pick("失败", "FAIL")}
                  </span>
                </div>
              ))}
            </>
          ) : (
            <div className="ade-settings-row">
              <div className="ade-settings-label">
                <strong>{pick("尚未生成回归评测报告", "No Eval Report Yet")}</strong>
                <span>
                  {pick(
                    "点击右上角「运行回归评测」，在隔离临时沙箱中零费用验证轨迹响应、隐私防泄漏与确定性校验",
                    "Click \"Run Eval Suite\" to verify trajectory responses, privacy guards, and deterministic checks in a sandbox"
                  )}
                </span>
              </div>
            </div>
          )}
        </section>
      </div>
    </>
  );
};
