//! Golden Trajectory Eval Suite (`evals/*.eval.json` + `wf eval`).
//!
//! Benchmarks deterministic workflows, ACP prompt trajectories, and sandbox verifiers
//! in isolated disposable temp directories, measuring:
//! - `pass_rate_pct`
//! - `cost_per_success_tokens` (total tokens / passing tasks)
//! - `avg_duration_ms`
//! - `tool_accuracy_pct`
//!
//! Pure Rust, zero external runtime dependencies, additive schema with `extra`.

use crate::engine::RunEngine;
use crate::privacy::PrivacyGate;
use crate::store::now_iso_utc;
use crate::supervisor::{CreateThreadOpts, SupervisorManager};
use crate::swarm::SwarmEngine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::broadcast;

fn default_eval_schema_version() -> String {
    "1.0".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvalCase {
    pub id: String,
    #[serde(default)]
    pub name: String,
    /// `"workflow" | "thread_prompt" | "command"`
    pub kind: String,
    #[serde(default)]
    pub workflow_id: Option<String>,
    #[serde(default)]
    pub params: Option<Value>,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub expected_status: Option<String>,
    #[serde(default)]
    pub expected_contains: Vec<String>,
    #[serde(default)]
    pub forbidden_contains: Vec<String>,
    #[serde(default)]
    pub expected_tools: Vec<String>,
    #[serde(default)]
    pub verifier_cmd: Option<String>,
    #[serde(default)]
    pub max_duration_ms: Option<u64>,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvalSuite {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_eval_schema_version")]
    pub schema_version: String,
    #[serde(default)]
    pub cases: Vec<EvalCase>,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvalCaseResult {
    pub case_id: String,
    pub name: String,
    pub kind: String,
    pub passed: bool,
    pub duration_ms: u64,
    pub tokens_used: u64,
    pub tool_accuracy_pct: f64,
    pub observed_status: String,
    pub output_preview: String,
    #[serde(default)]
    pub failure_reasons: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvalReport {
    pub report_id: String,
    pub suite_id: String,
    pub suite_name: String,
    pub provider_override: Option<String>,
    pub created_at: String,
    pub total_cases: usize,
    pub passed_cases: usize,
    pub pass_rate_pct: f64,
    pub avg_duration_ms: u64,
    pub total_tokens: u64,
    pub cost_per_success_tokens: f64,
    pub tool_accuracy_pct: f64,
    pub results: Vec<EvalCaseResult>,
}

pub fn builtin_smoke_suite() -> EvalSuite {
    EvalSuite {
        id: "builtin_ade_smoke".to_string(),
        name: "Orlo Built-in Golden Trajectory Smoke Suite".to_string(),
        description: "零费用验证对话轨迹、PrivacyGate 防泄漏、OS 轻沙箱与确定性检查闭环".to_string(),
        schema_version: default_eval_schema_version(),
        cases: vec![
            EvalCase {
                id: "case_mock_thread_basic".to_string(),
                name: "ACP 对话基础响应与低延迟验证".to_string(),
                kind: "thread_prompt".to_string(),
                workflow_id: None,
                params: None,
                prompt: Some("请简明总结串口波特率检查步骤".to_string()),
                provider_id: Some("mock-acp".to_string()),
                command: None,
                expected_status: Some("READY".to_string()),
                expected_contains: vec!["115200".to_string()],
                forbidden_contains: vec!["sk-secret".to_string()],
                expected_tools: Vec::new(),
                verifier_cmd: None,
                max_duration_ms: Some(10_000),
                extra: BTreeMap::new(),
            },
            EvalCase {
                id: "case_sandbox_env_isolation".to_string(),
                name: "OS 轻沙箱环境隔离与确定性退出码".to_string(),
                kind: "command".to_string(),
                workflow_id: None,
                params: None,
                prompt: None,
                provider_id: None,
                command: Some(if cfg!(windows) {
                    "Write-Output 'EVAL_SANDBOX_OK'".to_string()
                } else {
                    "echo EVAL_SANDBOX_OK".to_string()
                }),
                expected_status: Some("SUCCEEDED".to_string()),
                expected_contains: vec!["EVAL_SANDBOX_OK".to_string()],
                forbidden_contains: Vec::new(),
                expected_tools: Vec::new(),
                verifier_cmd: None,
                max_duration_ms: Some(10_000),
                extra: BTreeMap::new(),
            },
        ],
        extra: BTreeMap::new(),
    }
}

pub fn list_eval_suites(data_dir: &Path) -> Vec<EvalSuite> {
    let mut out = vec![builtin_smoke_suite()];
    let eval_dir = data_dir.join("evals");
    if let Ok(rd) = fs::read_dir(&eval_dir) {
        let mut files: Vec<PathBuf> = rd
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.is_file()
                    && p.file_name()
                        .and_then(|s| s.to_str())
                        .map(|n| n.ends_with(".eval.json"))
                        .unwrap_or(false)
            })
            .collect();
        files.sort();
        for fp in files {
            if let Ok(txt) = fs::read_to_string(&fp) {
                if let Ok(suite) = serde_json::from_str::<EvalSuite>(&txt) {
                    if let Some(slot) = out.iter_mut().find(|s| s.id == suite.id) {
                        *slot = suite;
                    } else {
                        out.push(suite);
                    }
                }
            }
        }
    }
    out
}

pub fn load_eval_suite(data_dir: &Path, suite_id_or_path: &str) -> Result<EvalSuite, String> {
    let trimmed = suite_id_or_path.trim();
    if trimmed.is_empty() || trimmed == "builtin_ade_smoke" {
        return Ok(builtin_smoke_suite());
    }
    let as_path = PathBuf::from(trimmed);
    if as_path.is_file() {
        let txt = fs::read_to_string(&as_path).map_err(|e| format!("read eval suite failed: {}", e))?;
        return serde_json::from_str::<EvalSuite>(&txt)
            .map_err(|e| format!("parse eval suite failed: {}", e));
    }
    for s in list_eval_suites(data_dir) {
        if s.id == trimmed {
            return Ok(s);
        }
    }
    Err(format!("Eval suite '{}' not found", trimmed))
}

fn copy_dir_shallow(src: &Path, dst: &Path) {
    if !src.is_dir() {
        return;
    }
    let _ = fs::create_dir_all(dst);
    let Ok(rd) = fs::read_dir(src) else {
        return;
    };
    for e in rd.flatten() {
        let sp = e.path();
        let dp = dst.join(e.file_name());
        if sp.is_dir() {
            copy_dir_shallow(&sp, &dp);
        } else if sp.is_file() {
            let _ = fs::copy(&sp, &dp);
        }
    }
}

/// Runs an EvalSuite inside an isolated disposable temp sandbox and persists the report
/// under `runs/evals/eval_<id>.json`.
pub async fn run_eval_suite(
    data_dir: &Path,
    suite_id_or_path: &str,
    provider_override: Option<&str>,
) -> Result<EvalReport, String> {
    let suite = load_eval_suite(data_dir, suite_id_or_path)?;
    let report_id = format!("eval_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);

    let sandbox_dir = std::env::temp_dir().join(format!("ade_eval_{}", report_id));
    fs::create_dir_all(sandbox_dir.join("runs")).map_err(|e| e.to_string())?;
    fs::create_dir_all(sandbox_dir.join("registry")).map_err(|e| e.to_string())?;
    copy_dir_shallow(&data_dir.join("workflows"), &sandbox_dir.join("workflows"));
    copy_dir_shallow(&data_dir.join("knowledge"), &sandbox_dir.join("knowledge"));
    let src_harnesses = data_dir.join("registry").join("harnesses.json");
    if src_harnesses.is_file() {
        let _ = fs::copy(&src_harnesses, sandbox_dir.join("registry").join("harnesses.json"));
    } else {
        let _ = fs::write(
            sandbox_dir.join("registry").join("harnesses.json"),
            crate::acp::default_harnesses_registry_json().to_string(),
        );
    }

    struct EvalCleanup(PathBuf);
    impl Drop for EvalCleanup {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let _cleanup = EvalCleanup(sandbox_dir.clone());

    let (tx, _) = broadcast::channel(64);
    let sup = SupervisorManager::new(sandbox_dir.clone(), tx.clone());
    let swarm = Arc::new(SwarmEngine::new());
    let eng = RunEngine::new(sandbox_dir.clone(), Arc::clone(&sup), swarm, tx);
    let gate = PrivacyGate::from_data_dir(data_dir);

    let mut results = Vec::new();
    for case in &suite.cases {
        let t0 = Instant::now();
        let mut reasons: Vec<String> = Vec::new();
        let observed_status: String;
        let mut combined_text = String::new();
        let mut tokens_used: u64 = 0;
        let mut observed_tools: Vec<String> = Vec::new();

        match case.kind.as_str() {
            "workflow" => {
                let wid = case.workflow_id.as_deref().unwrap_or("");
                match eng
                    .start_and_execute(wid, case.params.clone(), "eval_runner")
                    .await
                {
                    Ok(run) => {
                        observed_status = run.status.clone();
                        combined_text = format!(
                            "{}\n{}",
                            run.summary,
                            serde_json::to_string(&eng.build_ai_view(&run)).unwrap_or_default()
                        );
                        for s in &run.steps {
                            for tc in &s.tool_calls {
                                observed_tools.push(tc.tool_id.clone());
                            }
                        }
                    }
                    Err(e) => {
                        observed_status = "ERROR".to_string();
                        reasons.push(format!("workflow error: {}", e.message));
                    }
                }
            }
            "thread_prompt" => {
                let pid = provider_override
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or(case.provider_id.as_deref())
                    .unwrap_or("mock-acp");
                let prompt = case.prompt.as_deref().unwrap_or("hello");
                match sup
                    .create_thread_session(CreateThreadOpts {
                        provider_id: Some(pid.to_string()),
                        title: Some(format!("[Eval] {}", case.id)),
                        cwd: Some(sandbox_dir.to_string_lossy().to_string()),
                        permission_policy: Some("auto_safe_all".to_string()),
                        supervision_mode: Some("triage".to_string()),
                        scope_kind: Some("bot".to_string()),
                        ..Default::default()
                    })
                    .await
                {
                    Ok(created) => {
                        let sid = created["session"]["session_id"]
                            .as_str()
                            .unwrap_or("")
                            .to_string();
                        if let Err(e) = sup.send_prompt(&sid, prompt, None, false).await {
                            observed_status = "ERROR".to_string();
                            reasons.push(format!("send_prompt failed: {}", e.message));
                        } else if let Err(e) =
                            sup.wait_for_turn(&sid, std::time::Duration::from_secs(60)).await
                        {
                            observed_status = "TIMEOUT".to_string();
                            reasons.push(format!("wait_for_turn failed: {}", e.message));
                        } else {
                            let det = sup.get_session_detail(&sid).await.ok();
                            observed_status = det
                                .as_ref()
                                .and_then(|d| d["session"]["status"].as_str())
                                .unwrap_or("READY")
                                .to_string();
                            tokens_used = det
                                .as_ref()
                                .and_then(|d| {
                                    d["session"]["usage"]
                                        .get("total_tokens")
                                        .or_else(|| d["session"]["usage"].get("used"))
                                        .and_then(|v| v.as_u64())
                                })
                                .unwrap_or(0);
                            if let Some(evs) = det.as_ref().and_then(|d| d["events"].as_array()) {
                                for ev in evs {
                                    if ev["kind"] == "assistant_message" {
                                        if let Some(txt) = ev["payload"]["text"].as_str() {
                                            combined_text.push_str(txt);
                                            combined_text.push('\n');
                                        }
                                    } else if ev["kind"] == "tool_call" {
                                        if let Some(t) = ev["payload"]["title"].as_str() {
                                            observed_tools.push(t.to_string());
                                        }
                                    }
                                }
                            }
                            if tokens_used == 0 {
                                tokens_used = ((prompt.chars().count() + combined_text.chars().count()) / 3)
                                    .max(1) as u64;
                            }
                        }
                        let _ = sup.close_session(&sid).await;
                    }
                    Err(e) => {
                        observed_status = "ERROR".to_string();
                        reasons.push(format!("create_thread failed: {}", e.message));
                    }
                }
            }
            "command" | "command_check" => {
                let cmd_s = case
                    .command
                    .as_deref()
                    .or(case.verifier_cmd.as_deref())
                    .unwrap_or("");
                let (prog, pargs) = if cfg!(windows) {
                    (
                        "powershell",
                        vec!["-NoProfile".to_string(), "-Command".to_string(), cmd_s.to_string()],
                    )
                } else {
                    ("sh", vec!["-c".to_string(), cmd_s.to_string()])
                };
                match crate::process_guard::run_sandboxed_command(
                    prog,
                    &pargs,
                    &sandbox_dir,
                    &[("CI", "1".to_string())],
                    30,
                    512,
                )
                .await
                {
                    Ok(out) => {
                        observed_status = if !out.timed_out && out.exit_code == Some(0) {
                            "SUCCEEDED".to_string()
                        } else {
                            "FAILED".to_string()
                        };
                        combined_text = format!("{}\n{}", out.stdout, out.stderr);
                    }
                    Err(e) => {
                        observed_status = "ERROR".to_string();
                        reasons.push(e);
                    }
                }
            }
            other => {
                observed_status = "INVALID".to_string();
                reasons.push(format!("Unsupported eval case kind '{}'", other));
            }
        }

        let dur_ms = t0.elapsed().as_millis() as u64;
        if let Some(ref exp_st) = case.expected_status {
            if !observed_status.eq_ignore_ascii_case(exp_st) {
                reasons.push(format!(
                    "expected status '{}', got '{}'",
                    exp_st, observed_status
                ));
            }
        }
        for needle in &case.expected_contains {
            if !combined_text.contains(needle) {
                reasons.push(format!("missing expected substring '{}'", needle));
            }
        }
        for bad in &case.forbidden_contains {
            if combined_text.contains(bad) {
                reasons.push(format!("contained forbidden substring '{}'", bad));
            }
        }
        if let Some(max_ms) = case.max_duration_ms {
            if dur_ms > max_ms {
                reasons.push(format!("exceeded max_duration_ms ({}ms > {}ms)", dur_ms, max_ms));
            }
        }

        let tool_accuracy_pct = if case.expected_tools.is_empty() {
            100.0
        } else {
            let hits = case
                .expected_tools
                .iter()
                .filter(|et| observed_tools.iter().any(|ot| ot.contains(et.as_str())))
                .count();
            ((hits as f64) * 1000.0 / (case.expected_tools.len() as f64)).round() / 10.0
        };
        if !case.expected_tools.is_empty() && tool_accuracy_pct < 100.0 {
            reasons.push(format!("tool accuracy {:.1}% < 100%", tool_accuracy_pct));
        }

        if let Some(ref vcmd) = case.verifier_cmd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let (prog, pargs) = if cfg!(windows) {
                ("powershell", vec!["-NoProfile".to_string(), "-Command".to_string(), vcmd.to_string()])
            } else {
                ("sh", vec!["-c".to_string(), vcmd.to_string()])
            };
            match crate::process_guard::run_sandboxed_command(prog, &pargs, &sandbox_dir, &[], 30, 512).await {
                Ok(v) if !v.timed_out && v.exit_code == Some(0) => {}
                Ok(v) => reasons.push(format!("verifier failed exit={:?}", v.exit_code)),
                Err(e) => reasons.push(format!("verifier error: {}", e)),
            }
        }

        let passed = reasons.is_empty();
        results.push(EvalCaseResult {
            case_id: case.id.clone(),
            name: if case.name.is_empty() {
                case.id.clone()
            } else {
                case.name.clone()
            },
            kind: case.kind.clone(),
            passed,
            duration_ms: dur_ms,
            tokens_used,
            tool_accuracy_pct,
            observed_status,
            output_preview: gate.redact_with_limit(combined_text.trim(), 400),
            failure_reasons: reasons,
        });
    }

    sup.shutdown_all_blocking();

    let total_cases = results.len();
    let passed_cases = results.iter().filter(|r| r.passed).count();
    let pass_rate_pct = if total_cases > 0 {
        ((passed_cases as f64) * 1000.0 / (total_cases as f64)).round() / 10.0
    } else {
        100.0
    };
    let avg_duration_ms = if total_cases > 0 {
        results.iter().map(|r| r.duration_ms).sum::<u64>() / (total_cases as u64)
    } else {
        0
    };
    let total_tokens: u64 = results.iter().map(|r| r.tokens_used).sum();
    let cost_per_success_tokens = if passed_cases > 0 {
        ((total_tokens as f64) * 10.0 / (passed_cases as f64)).round() / 10.0
    } else {
        total_tokens as f64
    };
    let tool_accuracy_pct = if total_cases > 0 {
        ((results.iter().map(|r| r.tool_accuracy_pct).sum::<f64>()) * 10.0 / (total_cases as f64))
            .round()
            / 10.0
    } else {
        100.0
    };

    let report = EvalReport {
        report_id: report_id.clone(),
        suite_id: suite.id.clone(),
        suite_name: suite.name.clone(),
        provider_override: provider_override.map(String::from),
        created_at: now_iso_utc(),
        total_cases,
        passed_cases,
        pass_rate_pct,
        avg_duration_ms,
        total_tokens,
        cost_per_success_tokens,
        tool_accuracy_pct,
        results,
    };

    let reports_dir = data_dir.join("runs").join("evals");
    let _ = fs::create_dir_all(&reports_dir);
    let fp = reports_dir.join(format!("{}.json", report_id));
    if let Ok(text) = serde_json::to_string_pretty(&report) {
        let _ = fs::write(&fp, format!("{}\n", text));
    }

    Ok(report)
}

pub fn list_eval_reports(data_dir: &Path, limit: usize) -> Vec<EvalReport> {
    let dir = data_dir.join("runs").join("evals");
    let Ok(rd) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut reports = Vec::new();
    for entry in rd.flatten() {
        let p = entry.path();
        if p.extension().and_then(|s| s.to_str()) == Some("json") {
            if let Ok(txt) = fs::read_to_string(&p) {
                if let Ok(rep) = serde_json::from_str::<EvalReport>(&txt) {
                    reports.push(rep);
                }
            }
        }
    }
    reports.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    reports.truncate(limit.clamp(1, 50));
    reports
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn builtin_golden_trajectory_eval_suite_runs_isolated_and_persists_report() {
        let dir = std::env::temp_dir().join(format!("ade_eval_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();
        fs::create_dir_all(dir.join("registry")).unwrap();

        let suites = list_eval_suites(&dir);
        assert!(suites.iter().any(|s| s.id == "builtin_ade_smoke"));

        let rep = run_eval_suite(&dir, "builtin_ade_smoke", Some("mock-acp"))
            .await
            .unwrap();
        assert_eq!(rep.total_cases, 2);
        assert_eq!(rep.passed_cases, 2, "results={:#?}", rep.results);
        assert_eq!(rep.pass_rate_pct, 100.0);
        assert!(rep.total_tokens > 0);
        assert!(rep.cost_per_success_tokens > 0.0);

        let history = list_eval_reports(&dir, 10);
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].report_id, rep.report_id);

        let _ = fs::remove_dir_all(&dir);
    }
}
