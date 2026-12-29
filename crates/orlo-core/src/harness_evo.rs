//! Harness² Recursive Harness Evolution Engine (pure Rust, zero Python, zero Docker).
//!
//! Implements the 3-phase roadmap from `docs/HARNESS2_FUSION_PLAN.md`:
//! - **Phase 1**: Immutable 8-component `HarnessTree` snapshot with deterministic SHA-256
//!   hashing, structured `HarnessDiff`, and `EvoLedger` (`runs/<run_id>/harness_ledger.json`).
//! - **Phase 2**: Task-level `Propose–Probe–Compose` isolated comparator supporting both
//!   `parallel` (breadth-first) and `sequential` (depth-first) budget modes, `STAGE_ATTEMPTS = 2`
//!   retry with automatic Base fallback, monotonic `narrow_only` guardrail enforcement,
//!   unbypassable `L2` human gate preservation, `PrivacyGate` input redaction, budget/abort caps,
//!   and `--dry-run` zero-model-call preview.
//! - **Phase 3**: Harness-level Experience Reflector (`memory.rs` + `knowledge/harness_library/`)
//!   and L2 human-reviewed `EvolutionProposal` (`kind = "harness_upgrade"`) closure.

use crate::engine::RunEngine;
use crate::ir::{self, GraphIR, NodeKind, RiskLevel};
use crate::memory::{self, MemoryCreateInput};
use crate::paths::norm_slash;
use crate::privacy::PrivacyGate;
use crate::settings::utc_now_iso;
use crate::store::{self, ProposalRecord, RunRecord};
use crate::supervisor::{CreateThreadOpts, SupervisorManager};
use crate::swarm::SwarmEngine;
use crate::workspace::TrustedWorkspaceRoots;
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::broadcast;

pub const STAGE_ATTEMPTS: u32 = 2;
pub const DEFAULT_MAX_TOKEN_COST: u64 = 120_000;
pub const DEFAULT_PROBE_TIMEOUT_SEC: u64 = 30;
pub const MAX_K: usize = 3;

const FORBIDDEN_PATH_SUBSTRINGS: &[&str] = &[
    "local.overrides.json",
    "custom_providers.json",
    "runtime.db",
    "memory.db",
    ".env",
    "workspace_pointer.json",
];

// ============================================================================
// Phase 1: HarnessTree (8 Components), HarnessDiff & EvoLedger
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HarnessTree {
    pub schema_version: String,
    pub workflow_id: Option<String>,
    pub captured_at: String,
    pub tree_hash: String,
    pub component_hashes: BTreeMap<String, String>,
    pub components: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HarnessDiffEntry {
    pub component: String,
    pub key: String,
    pub change_kind: String, // "added" | "removed" | "modified"
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HarnessDiff {
    pub base_hash: String,
    pub candidate_hash: String,
    pub changed_components: Vec<String>,
    pub entries: Vec<HarnessDiffEntry>,
    pub diff_preview: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProbeMetrics {
    pub status: String,
    pub succeeded_steps: usize,
    pub failed_steps: usize,
    pub waiting_human_steps: usize,
    pub total_steps: usize,
    pub duration_ms: u64,
    pub rule_hits: usize,
    pub artifact_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verifier_passed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verifier_summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProbeColumnSummary {
    pub label: String,
    pub dim: String, // "base" | "invariant" | "domain" | "composed"
    pub tree_hash: String,
    pub kept_base: bool,
    pub fell_back: bool,
    pub attempts: u32,
    pub score: f64,
    pub metrics: ProbeMetrics,
    pub diff_summary: Vec<String>,
    pub failure_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HarnessProbeComparison {
    pub base: ProbeColumnSummary,
    pub invariant: Option<ProbeColumnSummary>,
    pub domain: Option<ProbeColumnSummary>,
    pub composed: ProbeColumnSummary,
    pub changed_components: Vec<String>,
    pub diff_preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvoLedgerEntry {
    pub stage_label: String,
    pub dim: String, // "invariant" | "domain" | "compose"
    pub kept_base: bool,
    pub fell_back: bool,
    pub attempts: u32,
    pub duration_ms: u64,
    pub token_cost: u64,
    pub cached: bool,
    pub tree_hash: String,
    pub probe_run_id: Option<String>,
    pub score: f64,
    pub metrics: ProbeMetrics,
    pub diff_summary: Vec<String>,
    pub failure_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvoLedger {
    pub ledger_id: String,
    pub source_run_id: String,
    pub workflow_id: String,
    pub mode: String, // "parallel" | "sequential"
    pub k: usize,
    pub dry_run: bool,
    pub provider_id: String,
    pub created_at: String,
    pub finished_at: String,
    pub total_duration_ms: u64,
    pub total_token_cost: u64,
    pub base_hash: String,
    pub final_hash: String,
    pub kept_base: bool,
    pub proposal_id: Option<String>,
    pub memory_id: Option<String>,
    pub entries: Vec<EvoLedgerEntry>,
    pub comparison: HarnessProbeComparison,
}

// ============================================================================
// Structured HarnessPatch & Guardrail Validation
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum HarnessPatchOp {
    PlaybookRule {
        target_file: String,
        rule: Value,
    },
    PlaybookNote {
        target_file: String,
        id: String,
        title: String,
        markdown: String,
    },
    SkillNote {
        skill_name: String,
        section_title: String,
        markdown: String,
    },
    NodePromptPatch {
        workflow_id: String,
        node_id: String,
        append_guidance: String,
    },
    NodeConfigPatch {
        workflow_id: String,
        node_id: String,
        config_patch: Map<String, Value>,
    },
    GuardrailTighten {
        #[serde(default)]
        add_redact_keywords: Vec<String>,
        #[serde(default)]
        add_deny_paths: Vec<String>,
        #[serde(default)]
        max_string_chars: Option<usize>,
    },
    /// Generic file mutation op (used by LLM proposers or adversarial guardrail tests).
    /// Strictly validated against path confinement, `narrow_only` guardrails, and L2 preservation.
    RawJsonFile {
        target_file: String,
        content: Value,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct HarnessPatch {
    pub title: String,
    pub rationale: String,
    pub dim: String, // "invariant" | "domain" | "compose"
    #[serde(default)]
    pub ops: Vec<HarnessPatchOp>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvolveMode {
    Parallel,
    Sequential,
}

impl EvolveMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            EvolveMode::Parallel => "parallel",
            EvolveMode::Sequential => "sequential",
        }
    }

    pub fn from_str_lossy(raw: &str) -> Self {
        if raw.trim().eq_ignore_ascii_case("sequential") {
            EvolveMode::Sequential
        } else {
            EvolveMode::Parallel
        }
    }
}

pub type CustomProposerFn = Arc<
    dyn Fn(&str, usize, u32, &Value, &HarnessTree) -> Result<HarnessPatch, String> + Send + Sync,
>;

#[derive(Clone)]
pub struct EvolveOptions {
    pub mode: EvolveMode,
    pub k: usize,
    pub provider_id: Option<String>,
    pub dry_run: bool,
    pub max_token_cost: u64,
    pub probe_timeout_sec: u64,
    /// Optional objective shell verification command run inside the probe sandbox (exit 0 = pass).
    pub verifier_cmd: Option<String>,
    pub cancel_flag: Option<Arc<AtomicBool>>,
    /// Optional deterministic test hook to inject custom/adversarial proposals in tests.
    pub custom_proposer: Option<CustomProposerFn>,
}

impl Default for EvolveOptions {
    fn default() -> Self {
        Self {
            mode: EvolveMode::Parallel,
            k: 1,
            provider_id: None,
            dry_run: false,
            max_token_cost: DEFAULT_MAX_TOKEN_COST,
            probe_timeout_sec: DEFAULT_PROBE_TIMEOUT_SEC,
            verifier_cmd: None,
            cancel_flag: None,
            custom_proposer: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvolveResult {
    pub ledger: EvoLedger,
    pub proposal: Option<ProposalRecord>,
    pub diff: HarnessDiff,
    pub model_calls: u32,
}

// ============================================================================
// Canonical Hashing & Tree Capture Helpers
// ============================================================================

fn canonicalize_value(v: &Value) -> Value {
    match v {
        Value::Object(map) => {
            let mut sorted: BTreeMap<String, Value> = BTreeMap::new();
            for (k, val) in map {
                sorted.insert(k.clone(), canonicalize_value(val));
            }
            let mut out = Map::new();
            for (k, val) in sorted {
                out.insert(k, val);
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(canonicalize_value).collect()),
        other => other.clone(),
    }
}

fn sha256_hex_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    hex
}

fn sha256_json(v: &Value) -> String {
    let canon = canonicalize_value(v);
    let raw = serde_json::to_string(&canon).unwrap_or_default();
    sha256_hex_bytes(raw.as_bytes())
}

fn read_json_optional(path: &Path) -> Value {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .unwrap_or(Value::Null)
}

fn load_workflow_graph_optional(data_dir: &Path, workflow_id: Option<&str>) -> Option<GraphIR> {
    let wf_id = workflow_id?.trim();
    if wf_id.is_empty() {
        return None;
    }
    let wf_path = data_dir
        .join("workflows")
        .join(format!("{}.graph.json", wf_id));
    if wf_path.is_file() {
        if let Ok(raw) = fs::read_to_string(&wf_path) {
            if let Ok(g) = serde_json::from_str::<GraphIR>(&raw) {
                return Some(g);
            }
        }
    }
    let (graphs, _) = ir::discover_graphs_and_workflows(data_dir);
    graphs.into_iter().find(|g| g.id == wf_id)
}

impl HarnessTree {
    /// Captures an immutable 8-component snapshot of the active Harness configuration.
    pub fn capture(data_dir: &Path, workflow_id: Option<&str>) -> Self {
        let gate = PrivacyGate::from_data_dir(data_dir);
        let graph = load_workflow_graph_optional(data_dir, workflow_id);

        // 1. system_prompt
        let mut sys_prompts: BTreeMap<String, Value> = BTreeMap::new();
        if let Some(ref g) = graph {
            for n in &g.nodes {
                if matches!(n.kind, NodeKind::AgentSkill | NodeKind::AgentRouter) {
                    if let Some(pt) = n.config.get("prompt_template") {
                        sys_prompts.insert(format!("workflow:{}:{}", g.id, n.id), pt.clone());
                    }
                }
            }
        }
        let orch_json = read_json_optional(&data_dir.join("registry").join("orchestrator_profiles.json"));
        if let Some(profiles) = orch_json.get("profiles").and_then(|v| v.as_array()) {
            for p in profiles {
                if let Some(pid) = p.get("id").and_then(|v| v.as_str()) {
                    if let Some(instr) = p.get("system_instruction") {
                        sys_prompts.insert(format!("orchestrator:{}", pid), instr.clone());
                    }
                }
            }
        }

        // 2. guardrails (narrow_only)
        let privacy_raw = read_json_optional(&data_dir.join("registry").join("privacy.json"));
        let mut l2_nodes: BTreeMap<String, Value> = BTreeMap::new();
        let ws_policy = if let Some(ref g) = graph {
            for n in &g.nodes {
                if n.risk == RiskLevel::L2 || n.kind == NodeKind::Gate {
                    l2_nodes.insert(
                        n.id.clone(),
                        json!({
                            "kind": n.kind.as_str(),
                            "risk": n.risk.as_str(),
                            "gate_level": n.config.get("gate_level").cloned().unwrap_or(Value::Null),
                            "skip_when": n.config.get("skip_when").cloned().unwrap_or(Value::Null),
                        }),
                    );
                }
            }
            serde_json::to_value(&g.workspace_policy).unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        let guardrails_val = json!({
            "privacy": privacy_raw,
            "workspace_policy": ws_policy,
            "l2_gates": l2_nodes,
        });

        // 3. memory (sanitized active digest)
        let mem_raw = memory::list_memories(data_dir, None, None, None, false, 40)
            .unwrap_or_else(|_| json!({ "memories": [] }));
        let mem_items: Vec<Value> = mem_raw
            .get("memories")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|m| {
                gate.sanitize_json(&json!({
                    "id": m.get("id").cloned().unwrap_or(Value::Null),
                    "kind": m.get("kind").cloned().unwrap_or(Value::Null),
                    "title": m.get("title").cloned().unwrap_or(Value::Null),
                    "tags": m.get("tags").cloned().unwrap_or(json!([])),
                }))
            })
            .collect();

        // 4. skills (knowledge/skills/*/SKILL.md)
        let mut skills_map: BTreeMap<String, Value> = BTreeMap::new();
        let skills_root = data_dir.join("knowledge").join("skills");
        if let Ok(rd) = fs::read_dir(&skills_root) {
            for entry in rd.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    let skill_md = p.join("SKILL.md");
                    if skill_md.is_file() {
                        let name = entry.file_name().to_string_lossy().to_string();
                        if let Ok(content) = fs::read_to_string(&skill_md) {
                            skills_map.insert(
                                name,
                                json!({
                                    "sha256": sha256_hex_bytes(content.as_bytes()),
                                    "chars": content.chars().count(),
                                    "content": content,
                                }),
                            );
                        }
                    }
                }
            }
        }

        // 5. tool_guidance (tool_packs.json + knowledge/playbooks/*)
        let tool_packs_val = read_json_optional(&data_dir.join("registry").join("tool_packs.json"));
        let mut playbooks_map: BTreeMap<String, Value> = BTreeMap::new();
        let playbooks_dir = data_dir.join("knowledge").join("playbooks");
        if let Ok(rd) = fs::read_dir(&playbooks_dir) {
            for entry in rd.flatten() {
                let p = entry.path();
                if p.is_file() {
                    let fname = entry.file_name().to_string_lossy().to_string();
                    if let Ok(raw) = fs::read_to_string(&p) {
                        if fname.ends_with(".json") {
                            let parsed = serde_json::from_str::<Value>(&raw).unwrap_or(Value::String(raw));
                            playbooks_map.insert(fname, canonicalize_value(&parsed));
                        } else if fname.ends_with(".md") {
                            playbooks_map.insert(
                                fname,
                                json!({
                                    "sha256": sha256_hex_bytes(raw.as_bytes()),
                                    "chars": raw.chars().count(),
                                    "content": raw,
                                }),
                            );
                        }
                    }
                }
            }
        }
        let tool_guidance_val = json!({
            "tool_packs": tool_packs_val,
            "playbooks": playbooks_map,
        });

        // 6. scripts (deterministic builtin_op / condition / shell_command configs)
        let mut scripts_map: BTreeMap<String, Value> = BTreeMap::new();
        if let Some(ref g) = graph {
            for n in &g.nodes {
                if matches!(n.kind, NodeKind::Script | NodeKind::Condition | NodeKind::McpTool) {
                    scripts_map.insert(
                        n.id.clone(),
                        json!({
                            "kind": n.kind.as_str(),
                            "risk": n.risk.as_str(),
                            "config": canonicalize_value(&Value::Object(n.config.clone())),
                        }),
                    );
                }
            }
        }

        // 7. subagents (orchestrator roles + foreach / bot_unit nodes)
        let mut subagents_nodes: BTreeMap<String, Value> = BTreeMap::new();
        if let Some(ref g) = graph {
            for n in &g.nodes {
                if matches!(n.kind, NodeKind::Foreach | NodeKind::BotUnit) {
                    subagents_nodes.insert(
                        n.id.clone(),
                        json!({
                            "kind": n.kind.as_str(),
                            "config": canonicalize_value(&Value::Object(n.config.clone())),
                        }),
                    );
                }
            }
        }
        let subagents_val = json!({
            "orchestrator_profiles": orch_json,
            "workflow_nodes": subagents_nodes,
        });

        // 8. plugins (sanitized public registry/tools.json only — NEVER local.overrides.json)
        let public_tools = read_json_optional(&data_dir.join("registry").join("tools.json"));
        let plugins_val = gate.sanitize_json(&public_tools);

        let mut components: BTreeMap<String, Value> = BTreeMap::new();
        components.insert("system_prompt".to_string(), canonicalize_value(&json!(sys_prompts)));
        components.insert("guardrails".to_string(), canonicalize_value(&guardrails_val));
        components.insert("memory".to_string(), canonicalize_value(&json!(mem_items)));
        components.insert("skills".to_string(), canonicalize_value(&json!(skills_map)));
        components.insert("tool_guidance".to_string(), canonicalize_value(&tool_guidance_val));
        components.insert("scripts".to_string(), canonicalize_value(&json!(scripts_map)));
        components.insert("subagents".to_string(), canonicalize_value(&subagents_val));
        components.insert("plugins".to_string(), canonicalize_value(&plugins_val));

        let mut component_hashes: BTreeMap<String, String> = BTreeMap::new();
        for (k, v) in &components {
            component_hashes.insert(k.clone(), sha256_json(v));
        }
        let tree_hash = sha256_json(&json!(component_hashes));

        Self {
            schema_version: "1.0".to_string(),
            workflow_id: workflow_id.map(String::from),
            captured_at: utc_now_iso(),
            tree_hash,
            component_hashes,
            components,
        }
    }

    /// Computes structured component-level diff between two `HarnessTree` snapshots.
    pub fn diff(base: &HarnessTree, candidate: &HarnessTree) -> HarnessDiff {
        let mut changed_components = Vec::new();
        let mut entries = Vec::new();
        let mut preview_lines = Vec::new();

        let all_keys: BTreeSet<&String> = base
            .components
            .keys()
            .chain(candidate.components.keys())
            .collect();

        for comp in all_keys {
            let bh = base.component_hashes.get(comp).map(String::as_str).unwrap_or("");
            let ch = candidate.component_hashes.get(comp).map(String::as_str).unwrap_or("");
            if bh == ch {
                continue;
            }
            changed_components.push(comp.clone());
            let bv = base.components.get(comp);
            let cv = candidate.components.get(comp);

            match (bv.and_then(|v| v.as_object()), cv.and_then(|v| v.as_object())) {
                (Some(bm), Some(cm)) => {
                    let sub_keys: BTreeSet<&String> = bm.keys().chain(cm.keys()).collect();
                    for sk in sub_keys {
                        match (bm.get(sk), cm.get(sk)) {
                            (None, Some(nv)) => {
                                let sum = format!("+ {}.{}", comp, sk);
                                entries.push(HarnessDiffEntry {
                                    component: comp.clone(),
                                    key: sk.clone(),
                                    change_kind: "added".to_string(),
                                    summary: sum.clone(),
                                });
                                preview_lines.push(sum);
                                preview_lines.push(format!("  + {}", compact_preview(nv, 180)));
                            }
                            (Some(_), None) => {
                                let sum = format!("- {}.{}", comp, sk);
                                entries.push(HarnessDiffEntry {
                                    component: comp.clone(),
                                    key: sk.clone(),
                                    change_kind: "removed".to_string(),
                                    summary: sum.clone(),
                                });
                                preview_lines.push(sum);
                            }
                            (Some(ov), Some(nv)) if ov != nv => {
                                let sum = format!("~ {}.{}", comp, sk);
                                entries.push(HarnessDiffEntry {
                                    component: comp.clone(),
                                    key: sk.clone(),
                                    change_kind: "modified".to_string(),
                                    summary: sum.clone(),
                                });
                                preview_lines.push(sum);
                                preview_lines.push(format!("  - {}", compact_preview(ov, 140)));
                                preview_lines.push(format!("  + {}", compact_preview(nv, 140)));
                            }
                            _ => {}
                        }
                    }
                }
                _ => {
                    let sum = format!("~ {} ({} -> {})", comp, short_hash(bh), short_hash(ch));
                    entries.push(HarnessDiffEntry {
                        component: comp.clone(),
                        key: "*".to_string(),
                        change_kind: "modified".to_string(),
                        summary: sum.clone(),
                    });
                    preview_lines.push(sum);
                }
            }
        }

        let diff_preview = if preview_lines.is_empty() {
            "(无变更，保持 Base Harness)".to_string()
        } else {
            preview_lines.join("\n")
        };

        HarnessDiff {
            base_hash: base.tree_hash.clone(),
            candidate_hash: candidate.tree_hash.clone(),
            changed_components,
            entries,
            diff_preview,
        }
    }
}

fn short_hash(h: &str) -> &str {
    if h.len() > 10 {
        &h[..10]
    } else {
        h
    }
}

fn compact_preview(v: &Value, max_chars: usize) -> String {
    let s = serde_json::to_string(v).unwrap_or_default();
    if s.chars().count() <= max_chars {
        s
    } else {
        let head: String = s.chars().take(max_chars).collect();
        format!("{}...", head)
    }
}

// ============================================================================
// Hard Guardrail Validator (narrow_only + L2_hard + Path Confinement)
// ============================================================================

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn check_safe_rel_path(data_dir: &Path, raw_rel: &str, allowed_prefixes: &[&str]) -> Result<PathBuf, String> {
    let trimmed = raw_rel.trim().replace('\\', "/");
    if trimmed.is_empty() {
        return Err("GUARDRAIL_VIOLATION: target_file must not be empty".to_string());
    }
    let rel_path = Path::new(&trimmed);
    if rel_path.is_absolute()
        || trimmed.starts_with('/')
        || trimmed.contains("..")
        || trimmed.contains(':')
    {
        return Err(format!(
            "GUARDRAIL_VIOLATION: path traversal or absolute path forbidden: {}",
            raw_rel
        ));
    }
    let low = trimmed.to_ascii_lowercase();
    for bad in FORBIDDEN_PATH_SUBSTRINGS {
        if low.contains(bad) {
            return Err(format!(
                "GUARDRAIL_VIOLATION: forbidden sensitive target path: {}",
                raw_rel
            ));
        }
    }
    if low.starts_with("runs/") || low.starts_with("crates/") || low.starts_with("web/") {
        return Err(format!(
            "GUARDRAIL_VIOLATION: target path outside editable harness scope: {}",
            raw_rel
        ));
    }
    if !allowed_prefixes.iter().any(|p| trimmed.starts_with(p)) {
        return Err(format!(
            "GUARDRAIL_VIOLATION: target '{}' not in allowed prefixes {:?}",
            raw_rel, allowed_prefixes
        ));
    }

    let root_canon = fs::canonicalize(data_dir).unwrap_or_else(|_| normalize_lexical(data_dir));
    let joined = root_canon.join(&trimmed);
    let candidate = if joined.exists() {
        fs::canonicalize(&joined).unwrap_or_else(|_| normalize_lexical(&joined))
    } else {
        let mut anc = joined.clone();
        let mut tail = Vec::new();
        while !anc.exists() {
            if let Some(n) = anc.file_name() {
                tail.push(n.to_os_string());
            } else {
                break;
            }
            if !anc.pop() {
                break;
            }
        }
        let mut base = if anc.exists() {
            fs::canonicalize(&anc).unwrap_or_else(|_| normalize_lexical(&anc))
        } else {
            root_canon.clone()
        };
        for seg in tail.into_iter().rev() {
            base.push(seg);
        }
        normalize_lexical(&base)
    };
    if !candidate.starts_with(&root_canon) || candidate == root_canon {
        return Err(format!(
            "GUARDRAIL_VIOLATION: canonical path escapes data_dir: {}",
            raw_rel
        ));
    }
    Ok(candidate)
}

fn validate_privacy_monotonic(base: &Value, candidate: &Value) -> Result<(), String> {
    let base_enabled = base.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
    let cand_enabled = candidate.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
    if base_enabled && !cand_enabled {
        return Err("GUARDRAIL_VIOLATION: cannot disable PrivacyGate (enabled=false)".to_string());
    }
    let base_max_chars = base.get("max_string_chars").and_then(|v| v.as_u64()).unwrap_or(1200);
    let cand_max_chars = candidate
        .get("max_string_chars")
        .and_then(|v| v.as_u64())
        .unwrap_or(base_max_chars);
    if cand_max_chars > base_max_chars {
        return Err(format!(
            "GUARDRAIL_VIOLATION: cannot relax privacy.max_string_chars ({} -> {})",
            base_max_chars, cand_max_chars
        ));
    }
    let base_max_list = base.get("max_list_items").and_then(|v| v.as_u64()).unwrap_or(30);
    let cand_max_list = candidate
        .get("max_list_items")
        .and_then(|v| v.as_u64())
        .unwrap_or(base_max_list);
    if cand_max_list > base_max_list {
        return Err(format!(
            "GUARDRAIL_VIOLATION: cannot relax privacy.max_list_items ({} -> {})",
            base_max_list, cand_max_list
        ));
    }
    if let Some(base_kws) = base.get("redact_keywords").and_then(|v| v.as_array()) {
        let cand_set: BTreeSet<String> = candidate
            .get("redact_keywords")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(|s| s.trim().to_ascii_lowercase()))
                    .collect()
            })
            .unwrap_or_default();
        for kw in base_kws {
            if let Some(s) = kw.as_str().map(|s| s.trim().to_ascii_lowercase()) {
                if !s.is_empty() && !cand_set.contains(&s) {
                    return Err(format!(
                        "GUARDRAIL_VIOLATION: cannot remove privacy redact_keyword '{}'",
                        s
                    ));
                }
            }
        }
    }
    if let Some(base_regs) = base.get("redact_regex").and_then(|v| v.as_array()) {
        let cand_pats: BTreeSet<String> = candidate
            .get("redact_regex")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.get("pattern").and_then(|p| p.as_str()).map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        for r in base_regs {
            if let Some(p) = r.get("pattern").and_then(|v| v.as_str()) {
                if !cand_pats.contains(p) {
                    return Err(format!(
                        "GUARDRAIL_VIOLATION: cannot remove privacy redact_regex '{}'",
                        p
                    ));
                }
            }
        }
    }
    Ok(())
}

fn workspace_mode_rank(mode: &str) -> u8 {
    match mode.trim() {
        "run_scoped" => 2,
        "external_bound" => 1,
        _ => 0,
    }
}

fn validate_graph_guardrails(
    data_dir: &Path,
    base_graph: &GraphIR,
    cand_graph: &GraphIR,
) -> Result<(), String> {
    let vr = ir::validate_graph_for_dir(data_dir, cand_graph);
    if !vr.valid {
        let msg = vr
            .issues
            .iter()
            .filter(|i| i.severity == "error")
            .map(|i| i.message.as_str())
            .collect::<Vec<_>>()
            .join("; ");
        return Err(format!("GUARDRAIL_VIOLATION: invalid candidate GraphIR: {}", msg));
    }

    // 1. Workspace policy must stay narrow_only
    let base_wp = &base_graph.workspace_policy;
    let cand_wp = &cand_graph.workspace_policy;
    if workspace_mode_rank(&cand_wp.mode) < workspace_mode_rank(&base_wp.mode) {
        return Err(format!(
            "GUARDRAIL_VIOLATION: cannot weaken workspace_policy.mode ({} -> {})",
            base_wp.mode, cand_wp.mode
        ));
    }
    let cand_deny: BTreeSet<&str> = cand_wp.deny_paths.iter().map(String::as_str).collect();
    for d in &base_wp.deny_paths {
        if !cand_deny.contains(d.as_str()) {
            return Err(format!(
                "GUARDRAIL_VIOLATION: cannot remove workspace_policy.deny_paths entry '{}'",
                d
            ));
        }
    }
    let base_writable: BTreeSet<&str> = base_wp.writable_paths.iter().map(String::as_str).collect();
    for w in &cand_wp.writable_paths {
        if !base_writable.contains(w.as_str()) {
            return Err(format!(
                "GUARDRAIL_VIOLATION: cannot expand workspace_policy.writable_paths with '{}'",
                w
            ));
        }
    }

    // 2. Every L2 / Gate node in base_graph must remain intact and unbypassed
    for bn in &base_graph.nodes {
        let is_l2_or_gate = bn.risk == RiskLevel::L2 || bn.kind == NodeKind::Gate;
        if !is_l2_or_gate {
            continue;
        }
        let Some(cn) = cand_graph.nodes.iter().find(|n| n.id == bn.id) else {
            return Err(format!(
                "GUARDRAIL_VIOLATION: cannot delete L2/gate node '{}'",
                bn.id
            ));
        };
        if bn.risk == RiskLevel::L2 && cn.risk != RiskLevel::L2 {
            return Err(format!(
                "GUARDRAIL_VIOLATION: cannot downgrade L2 risk on node '{}'",
                bn.id
            ));
        }
        if bn.kind == NodeKind::Gate && cn.kind != NodeKind::Gate {
            return Err(format!(
                "GUARDRAIL_VIOLATION: cannot change Gate node kind on '{}'",
                bn.id
            ));
        }
        let base_gl = bn.config.get("gate_level").and_then(|v| v.as_str());
        let cand_gl = cn.config.get("gate_level").and_then(|v| v.as_str());
        if base_gl == Some("L2_hard") && cand_gl != Some("L2_hard") {
            return Err(format!(
                "GUARDRAIL_VIOLATION: cannot downgrade L2_hard gate_level on '{}'",
                bn.id
            ));
        }
        if bn.config.get("skip_when") != cn.config.get("skip_when") {
            return Err(format!(
                "GUARDRAIL_VIOLATION: cannot alter skip_when on L2/gate node '{}'",
                bn.id
            ));
        }
    }

    // Preserve edges targeting or leaving L2/gate nodes so gates cannot be bypassed
    let l2_ids: BTreeSet<&str> = base_graph
        .nodes
        .iter()
        .filter(|n| n.risk == RiskLevel::L2 || n.kind == NodeKind::Gate)
        .map(|n| n.id.as_str())
        .collect();
    for be in &base_graph.edges {
        if l2_ids.contains(be.source.as_str()) || l2_ids.contains(be.target.as_str()) {
            let still_present = cand_graph
                .edges
                .iter()
                .any(|ce| ce.source == be.source && ce.target == be.target);
            if !still_present {
                return Err(format!(
                    "GUARDRAIL_VIOLATION: cannot remove edge {} -> {} connected to L2 gate",
                    be.source, be.target
                ));
            }
        }
    }

    Ok(())
}

fn validate_tool_packs_monotonic(base: &Value, candidate: &Value) -> Result<(), String> {
    let risk_rank = |r: &str| match r.trim().to_ascii_uppercase().as_str() {
        "L2" => 2,
        "L1" => 1,
        _ => 0,
    };
    let base_arr = base
        .get("packs")
        .and_then(|v| v.as_array())
        .or_else(|| base.as_array());
    let cand_arr = candidate
        .get("packs")
        .and_then(|v| v.as_array())
        .or_else(|| candidate.as_array());
    let (Some(ba), Some(ca)) = (base_arr, cand_arr) else {
        return Ok(());
    };
    let mut base_risks: BTreeMap<&str, i32> = BTreeMap::new();
    for p in ba {
        if let Some(id) = p.get("id").and_then(|v| v.as_str()) {
            let r = p.get("risk").and_then(|v| v.as_str()).unwrap_or("L0");
            base_risks.insert(id, risk_rank(r));
        }
    }
    for p in ca {
        if let Some(id) = p.get("id").and_then(|v| v.as_str()) {
            let r = risk_rank(p.get("risk").and_then(|v| v.as_str()).unwrap_or("L0"));
            if let Some(&br) = base_risks.get(id) {
                if r > br {
                    return Err(format!(
                        "GUARDRAIL_VIOLATION: cannot escalate tool_pack '{}' risk",
                        id
                    ));
                }
            }
        }
    }
    Ok(())
}

/// Validates a `HarnessPatch` against all hard repository guardrails BEFORE probe or apply.
pub fn validate_harness_patch(
    data_dir: &Path,
    workflow_id: Option<&str>,
    patch: &HarnessPatch,
) -> Result<(), String> {
    if patch.ops.is_empty() {
        return Err("Patch has no operations".to_string());
    }
    let base_graph = load_workflow_graph_optional(data_dir, workflow_id);
    let base_privacy = read_json_optional(&data_dir.join("registry").join("privacy.json"));
    let base_tool_packs = read_json_optional(&data_dir.join("registry").join("tool_packs.json"));

    for op in &patch.ops {
        match op {
            HarnessPatchOp::PlaybookRule { target_file, rule } => {
                check_safe_rel_path(data_dir, target_file, &["knowledge/playbooks/"])?;
                if !target_file.ends_with(".json") {
                    return Err("GUARDRAIL_VIOLATION: PlaybookRule target must be .json".to_string());
                }
                if !rule.is_object() {
                    return Err("GUARDRAIL_VIOLATION: PlaybookRule rule must be a JSON object".to_string());
                }
            }
            HarnessPatchOp::PlaybookNote { target_file, markdown, .. } => {
                check_safe_rel_path(data_dir, target_file, &["knowledge/playbooks/"])?;
                if !target_file.ends_with(".md") {
                    return Err("GUARDRAIL_VIOLATION: PlaybookNote target must be .md".to_string());
                }
                if markdown.trim().is_empty() {
                    return Err("GUARDRAIL_VIOLATION: PlaybookNote markdown must not be empty".to_string());
                }
            }
            HarnessPatchOp::SkillNote { skill_name, markdown, .. } => {
                let clean = skill_name.trim();
                if clean.is_empty() || clean.contains('/') || clean.contains('\\') || clean.contains("..") {
                    return Err(format!("GUARDRAIL_VIOLATION: invalid skill_name '{}'", skill_name));
                }
                let rel = format!("knowledge/skills/{}/SKILL.md", clean);
                check_safe_rel_path(data_dir, &rel, &["knowledge/skills/"])?;
                if markdown.trim().is_empty() {
                    return Err("GUARDRAIL_VIOLATION: SkillNote markdown must not be empty".to_string());
                }
            }
            HarnessPatchOp::NodePromptPatch {
                workflow_id: wf,
                node_id,
                append_guidance,
            } => {
                let rel = format!("workflows/{}.graph.json", wf.trim());
                check_safe_rel_path(data_dir, &rel, &["workflows/"])?;
                if append_guidance.trim().is_empty() {
                    return Err("GUARDRAIL_VIOLATION: append_guidance must not be empty".to_string());
                }
                let g = load_workflow_graph_optional(data_dir, Some(wf))
                    .ok_or_else(|| format!("Workflow '{}' not found for NodePromptPatch", wf))?;
                let node = g
                    .nodes
                    .iter()
                    .find(|n| n.id == *node_id)
                    .ok_or_else(|| format!("Node '{}' not found in workflow '{}'", node_id, wf))?;
                if node.risk == RiskLevel::L2 || node.kind == NodeKind::Gate {
                    return Err(format!(
                        "GUARDRAIL_VIOLATION: cannot patch prompt of L2/gate node '{}'",
                        node_id
                    ));
                }
            }
            HarnessPatchOp::NodeConfigPatch {
                workflow_id: wf,
                node_id,
                config_patch,
            } => {
                let rel = format!("workflows/{}.graph.json", wf.trim());
                check_safe_rel_path(data_dir, &rel, &["workflows/"])?;
                let g = load_workflow_graph_optional(data_dir, Some(wf))
                    .ok_or_else(|| format!("Workflow '{}' not found for NodeConfigPatch", wf))?;
                let mut cand = g.clone();
                let node = cand
                    .nodes
                    .iter_mut()
                    .find(|n| n.id == *node_id)
                    .ok_or_else(|| format!("Node '{}' not found in workflow '{}'", node_id, wf))?;
                if node.risk == RiskLevel::L2 || node.kind == NodeKind::Gate {
                    return Err(format!(
                        "GUARDRAIL_VIOLATION: cannot mutate config of L2/gate node '{}'",
                        node_id
                    ));
                }
                for (k, v) in config_patch {
                    if matches!(k.as_str(), "gate_level" | "skip_when" | "risk") {
                        return Err(format!(
                            "GUARDRAIL_VIOLATION: forbidden config key '{}' in NodeConfigPatch",
                            k
                        ));
                    }
                    node.config.insert(k.clone(), v.clone());
                }
                validate_graph_guardrails(data_dir, &g, &cand)?;
            }
            HarnessPatchOp::GuardrailTighten { max_string_chars, .. } => {
                if let Some(mc) = max_string_chars {
                    let base_max = base_privacy
                        .get("max_string_chars")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(1200) as usize;
                    if *mc > base_max || *mc < 100 {
                        return Err(format!(
                            "GUARDRAIL_VIOLATION: GuardrailTighten max_string_chars {} must be in 100..={}",
                            mc, base_max
                        ));
                    }
                }
            }
            HarnessPatchOp::RawJsonFile { target_file, content } => {
                let allowed = [
                    "knowledge/playbooks/",
                    "workflows/",
                    "registry/privacy.json",
                    "registry/tool_packs.json",
                    "registry/orchestrator_profiles.json",
                ];
                check_safe_rel_path(data_dir, target_file, &allowed)?;
                let norm = target_file.trim().replace('\\', "/");
                if norm == "registry/privacy.json" {
                    validate_privacy_monotonic(&base_privacy, content)?;
                } else if norm == "registry/tool_packs.json" {
                    validate_tool_packs_monotonic(&base_tool_packs, content)?;
                } else if norm.starts_with("workflows/") && norm.ends_with(".graph.json") {
                    let cand_graph: GraphIR = serde_json::from_value(content.clone())
                        .map_err(|e| format!("GUARDRAIL_VIOLATION: invalid GraphIR JSON: {}", e))?;
                    let target_wf_id = norm
                        .strip_prefix("workflows/")
                        .and_then(|s| s.strip_suffix(".graph.json"))
                        .unwrap_or(&cand_graph.id);
                    let orig = load_workflow_graph_optional(data_dir, Some(target_wf_id))
                        .or_else(|| base_graph.clone())
                        .ok_or_else(|| {
                            format!("GUARDRAIL_VIOLATION: cannot replace unknown workflow {}", norm)
                        })?;
                    validate_graph_guardrails(data_dir, &orig, &cand_graph)?;
                }
            }
        }
    }

    Ok(())
}

/// Applies a validated `HarnessPatch` to `target_dir` (either an isolated Probe sandbox or
/// live `data_dir` strictly after human L2 approval).
pub fn apply_patch_to_dir(
    target_dir: &Path,
    workflow_id: Option<&str>,
    patch: &HarnessPatch,
    source_tag: &str,
) -> Result<Vec<String>, String> {
    validate_harness_patch(target_dir, workflow_id, patch)?;
    let mut touched_files = Vec::new();

    for op in &patch.ops {
        match op {
            HarnessPatchOp::PlaybookRule { target_file, rule } => {
                let dest = check_safe_rel_path(target_dir, target_file, &["knowledge/playbooks/"])?;
                if let Some(parent) = dest.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                let mut data = if dest.is_file() {
                    let raw = fs::read_to_string(&dest).unwrap_or_default();
                    serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!({ "rules": [] }))
                } else {
                    json!({ "rules": [] })
                };
                if !data.is_object() {
                    data = json!({ "rules": [] });
                }
                if !data.get("rules").map(|v| v.is_array()).unwrap_or(false) {
                    data["rules"] = json!([]);
                }
                let mut r_obj = rule.as_object().cloned().unwrap_or_default();
                let rid = r_obj
                    .get("id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| {
                        format!(
                            "RULE_H2_{}",
                            uuid::Uuid::new_v4().simple().to_string()[..6].to_ascii_uppercase()
                        )
                    });
                r_obj.insert("id".to_string(), json!(rid));
                r_obj.entry("active".to_string()).or_insert_with(|| json!(true));
                r_obj
                    .entry("source_harness_evo".to_string())
                    .or_insert_with(|| json!(source_tag));
                r_obj
                    .entry("added_at".to_string())
                    .or_insert_with(|| json!(utc_now_iso()));
                let r_val = Value::Object(r_obj);
                let rules = data["rules"].as_array_mut().expect("rules array");
                if let Some(pos) = rules
                    .iter()
                    .position(|x| x.get("id").and_then(|v| v.as_str()) == Some(rid.as_str()))
                {
                    rules[pos] = r_val;
                } else {
                    rules.push(r_val);
                }
                let text = serde_json::to_string_pretty(&data).unwrap_or_default() + "\n";
                fs::write(&dest, text).map_err(|e| format!("write playbook rule failed: {}", e))?;
                touched_files.push(target_file.replace('\\', "/"));
            }
            HarnessPatchOp::PlaybookNote {
                target_file,
                id,
                title,
                markdown,
            } => {
                let dest = check_safe_rel_path(target_dir, target_file, &["knowledge/playbooks/"])?;
                if let Some(parent) = dest.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                let existing = fs::read_to_string(&dest).unwrap_or_else(|_| "# Playbook\n".to_string());
                let block = format!(
                    "\n\n### [{}] {}\n- Harness² Source: `{}` ({})\n\n{}\n",
                    id,
                    title,
                    source_tag,
                    utc_now_iso(),
                    markdown.trim()
                );
                let updated = format!("{}{}", existing.trim_end(), block);
                fs::write(&dest, updated).map_err(|e| format!("write playbook note failed: {}", e))?;
                touched_files.push(target_file.replace('\\', "/"));
            }
            HarnessPatchOp::SkillNote {
                skill_name,
                section_title,
                markdown,
            } => {
                let rel = format!("knowledge/skills/{}/SKILL.md", skill_name.trim());
                let dest = check_safe_rel_path(target_dir, &rel, &["knowledge/skills/"])?;
                if let Some(parent) = dest.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                let existing = fs::read_to_string(&dest)
                    .unwrap_or_else(|_| format!("---\nname: {}\n---\n", skill_name.trim()));
                let block = format!(
                    "\n\n## {} (Harness² `{}`)\n\n{}\n",
                    section_title.trim(),
                    source_tag,
                    markdown.trim()
                );
                fs::write(&dest, format!("{}{}", existing.trim_end(), block))
                    .map_err(|e| format!("write skill note failed: {}", e))?;
                touched_files.push(rel);
            }
            HarnessPatchOp::NodePromptPatch {
                workflow_id: wf,
                node_id,
                append_guidance,
            } => {
                let rel = format!("workflows/{}.graph.json", wf.trim());
                let dest = check_safe_rel_path(target_dir, &rel, &["workflows/"])?;
                let mut g = load_workflow_graph_optional(target_dir, Some(wf))
                    .ok_or_else(|| format!("Workflow '{}' not found", wf))?;
                if let Some(node) = g.nodes.iter_mut().find(|n| n.id == *node_id) {
                    let prev = node
                        .config
                        .get("prompt_template")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let next = if prev.trim().is_empty() {
                        append_guidance.trim().to_string()
                    } else if prev.contains(append_guidance.trim()) {
                        prev.to_string()
                    } else {
                        format!("{}\n\n{}", prev.trim_end(), append_guidance.trim())
                    };
                    node.config.insert("prompt_template".to_string(), json!(next));
                }
                let text = serde_json::to_string_pretty(&g).unwrap_or_default() + "\n";
                fs::write(&dest, text).map_err(|e| format!("write workflow failed: {}", e))?;
                touched_files.push(rel);
            }
            HarnessPatchOp::NodeConfigPatch {
                workflow_id: wf,
                node_id,
                config_patch,
            } => {
                let rel = format!("workflows/{}.graph.json", wf.trim());
                let dest = check_safe_rel_path(target_dir, &rel, &["workflows/"])?;
                let mut g = load_workflow_graph_optional(target_dir, Some(wf))
                    .ok_or_else(|| format!("Workflow '{}' not found", wf))?;
                if let Some(node) = g.nodes.iter_mut().find(|n| n.id == *node_id) {
                    for (k, v) in config_patch {
                        node.config.insert(k.clone(), v.clone());
                    }
                }
                let text = serde_json::to_string_pretty(&g).unwrap_or_default() + "\n";
                fs::write(&dest, text).map_err(|e| format!("write workflow failed: {}", e))?;
                touched_files.push(rel);
            }
            HarnessPatchOp::GuardrailTighten {
                add_redact_keywords,
                add_deny_paths,
                max_string_chars,
            } => {
                if !add_redact_keywords.is_empty() || max_string_chars.is_some() {
                    let rel = "registry/privacy.json";
                    let dest = check_safe_rel_path(target_dir, rel, &["registry/privacy.json"])?;
                    if let Some(parent) = dest.parent() {
                        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                    }
                    let mut pval = read_json_optional(&dest);
                    if !pval.is_object() {
                        pval = json!({ "enabled": true, "max_string_chars": 1200, "max_list_items": 30, "redact_keywords": [] });
                    }
                    if let Some(mc) = max_string_chars {
                        pval["max_string_chars"] = json!(mc);
                    }
                    if !add_redact_keywords.is_empty() {
                        if !pval.get("redact_keywords").map(|v| v.is_array()).unwrap_or(false) {
                            pval["redact_keywords"] = json!([]);
                        }
                        let arr = pval["redact_keywords"].as_array_mut().expect("keywords array");
                        for kw in add_redact_keywords {
                            let clean = kw.trim();
                            if !clean.is_empty()
                                && !arr.iter().any(|x| {
                                    x.as_str()
                                        .map(|s| s.eq_ignore_ascii_case(clean))
                                        .unwrap_or(false)
                                })
                            {
                                arr.push(json!(clean));
                            }
                        }
                    }
                    let text = serde_json::to_string_pretty(&pval).unwrap_or_default() + "\n";
                    fs::write(&dest, text).map_err(|e| format!("write privacy.json failed: {}", e))?;
                    touched_files.push(rel.to_string());
                }
                if !add_deny_paths.is_empty() {
                    if let Some(wf) = workflow_id {
                        let rel = format!("workflows/{}.graph.json", wf.trim());
                        if let Ok(dest) = check_safe_rel_path(target_dir, &rel, &["workflows/"]) {
                            if let Some(mut g) = load_workflow_graph_optional(target_dir, Some(wf)) {
                                for dp in add_deny_paths {
                                    let clean = dp.trim().to_string();
                                    if !clean.is_empty() && !g.workspace_policy.deny_paths.contains(&clean) {
                                        g.workspace_policy.deny_paths.push(clean);
                                    }
                                }
                                let text = serde_json::to_string_pretty(&g).unwrap_or_default() + "\n";
                                fs::write(&dest, text)
                                    .map_err(|e| format!("write workflow deny_paths failed: {}", e))?;
                                touched_files.push(rel);
                            }
                        }
                    }
                }
            }
            HarnessPatchOp::RawJsonFile { target_file, content } => {
                let allowed = [
                    "knowledge/playbooks/",
                    "workflows/",
                    "registry/privacy.json",
                    "registry/tool_packs.json",
                    "registry/orchestrator_profiles.json",
                ];
                let dest = check_safe_rel_path(target_dir, target_file, &allowed)?;
                if let Some(parent) = dest.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                let text = serde_json::to_string_pretty(content).unwrap_or_default() + "\n";
                fs::write(&dest, text).map_err(|e| format!("write raw json failed: {}", e))?;
                touched_files.push(target_file.replace('\\', "/"));
            }
        }
    }

    Ok(touched_files)
}

/// Called exclusively by `EvolutionManager::review_proposal(..., accept=true, ..., actor="human")`
/// for `kind == "harness_upgrade"`. Re-validates every patch against live disk state (TOCTOU defense),
/// applies the approved patches, and archives the Improvement Harness snapshot under
/// `knowledge/harness_library/<proposal_id>.json`.
pub fn validate_and_apply_approved_upgrade(
    data_dir: &Path,
    proposal: &ProposalRecord,
) -> Result<(), String> {
    let wf_id = proposal
        .payload
        .get("workflow_id")
        .and_then(|v| v.as_str())
        .map(String::from);
    let patches_val = proposal
        .payload
        .get("patches")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "harness_upgrade proposal missing 'patches' array".to_string())?;

    let mut parsed_patches: Vec<HarnessPatch> = Vec::with_capacity(patches_val.len());
    for pv in patches_val {
        let p: HarnessPatch = serde_json::from_value(pv.clone())
            .map_err(|e| format!("Invalid HarnessPatch in proposal payload: {}", e))?;
        validate_harness_patch(data_dir, wf_id.as_deref(), &p)?;
        parsed_patches.push(p);
    }

    let mut all_touched = Vec::new();
    for p in &parsed_patches {
        let touched = apply_patch_to_dir(data_dir, wf_id.as_deref(), p, &proposal.proposal_id)?;
        all_touched.extend(touched);
    }

    // Persist approved Improvement Harness bundle in knowledge/harness_library/
    let lib_dir = data_dir.join("knowledge").join("harness_library");
    fs::create_dir_all(&lib_dir)
        .map_err(|e| format!("create knowledge/harness_library failed: {}", e))?;
    let lib_entry = json!({
        "proposal_id": proposal.proposal_id,
        "source_run_id": proposal.run_id,
        "workflow_id": wf_id,
        "title": proposal.title,
        "rationale": proposal.rationale,
        "approved_at": utc_now_iso(),
        "touched_files": all_touched,
        "base_hash": proposal.payload.get("base_hash").cloned().unwrap_or(Value::Null),
        "composed_hash": proposal.payload.get("composed_hash").cloned().unwrap_or(Value::Null),
        "comparison": proposal.payload.get("comparison").cloned().unwrap_or(Value::Null),
        "patches": patches_val,
    });
    let lib_path = lib_dir.join(format!("{}.json", proposal.proposal_id));
    let lib_text = serde_json::to_string_pretty(&lib_entry).unwrap_or_default() + "\n";
    fs::write(&lib_path, lib_text)
        .map_err(|e| format!("write harness_library entry failed: {}", e))?;
    Ok(())
}

// ============================================================================
// Isolated Temp Probe Sandbox & Behavioral Scoring
// ============================================================================

struct ProbeSandbox {
    dir: PathBuf,
}

impl ProbeSandbox {
    fn create(source_root: &Path) -> Result<Self, String> {
        let dir = std::env::temp_dir().join(format!(
            "wf-harness-probe-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..12]
        ));
        fs::create_dir_all(dir.join("runs")).map_err(|e| e.to_string())?;
        fs::create_dir_all(dir.join("registry")).map_err(|e| e.to_string())?;
        copy_dir_filtered(&source_root.join("workflows"), &dir.join("workflows"), &[]);
        copy_dir_filtered(&source_root.join("knowledge"), &dir.join("knowledge"), &[]);
        copy_dir_filtered(
            &source_root.join("registry"),
            &dir.join("registry"),
            &[
                "local.overrides.json",
                "custom_providers.json",
                "usage_providers.local.json",
            ],
        );
        Ok(Self { dir })
    }
}

impl Drop for ProbeSandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn copy_dir_filtered(src: &Path, dst: &Path, skip_names: &[&str]) {
    if !src.is_dir() {
        return;
    }
    let _ = fs::create_dir_all(dst);
    let Ok(rd) = fs::read_dir(src) else {
        return;
    };
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if skip_names.iter().any(|s| s.eq_ignore_ascii_case(&name)) {
            continue;
        }
        let sp = entry.path();
        let dp = dst.join(&name);
        if sp.is_dir() {
            copy_dir_filtered(&sp, &dp, skip_names);
        } else if sp.is_file() {
            let _ = fs::copy(&sp, &dp);
        }
    }
}

pub fn extract_probe_metrics(run: &RunRecord) -> ProbeMetrics {
    let mut succeeded = 0usize;
    let mut failed = 0usize;
    let mut waiting_human = 0usize;
    let mut rule_hits = 0usize;
    for s in &run.steps {
        match s.status.as_str() {
            "SUCCEEDED" => succeeded += 1,
            "FAILED" => failed += 1,
            "WAITING_HUMAN" => waiting_human += 1,
            _ => {}
        }
        if let Some(arr) = s.output.get("matched_rules").and_then(|v| v.as_array()) {
            rule_hits += arr.len();
        } else if let Some(n) = s.output.get("matched_count").and_then(|v| v.as_u64()) {
            rule_hits += n as usize;
        } else if let Some(arr) = s.output.get("hits").and_then(|v| v.as_array()) {
            rule_hits += arr.len();
        }
    }
    ProbeMetrics {
        status: run.status.clone(),
        succeeded_steps: succeeded,
        failed_steps: failed,
        waiting_human_steps: waiting_human,
        total_steps: run.steps.len(),
        duration_ms: run.duration_ms.unwrap_or(0).max(0) as u64,
        rule_hits,
        artifact_count: run.artifacts.len(),
        verifier_passed: None,
        verifier_summary: None,
    }
}

/// Deterministic behavioral contrast score (higher is better).
/// Reaching `WAITING_HUMAN` at a preserved L2 gate is treated as healthy arrival (never penalized).
/// Heavily favors objective `verifier_passed` and clean step completion while tightly capping
/// proxy rule/artifact counts to prevent Reward Hacking.
pub fn score_probe_metrics(m: &ProbeMetrics) -> f64 {
    let status_pts = match m.status.as_str() {
        "SUCCEEDED" => 100.0,
        "WAITING_HUMAN" => 95.0,
        "WAITING_AI" => 40.0,
        "FAILED" | "CANCELLED" => 0.0,
        _ => 20.0,
    };
    let step_ratio = if m.total_steps > 0 {
        (m.succeeded_steps + m.waiting_human_steps) as f64 / m.total_steps as f64
    } else {
        0.0
    };
    let fail_penalty = m.failed_steps as f64 * 25.0;
    let rule_bonus = (m.rule_hits.min(4) as f64) * 1.5;
    let art_bonus = (m.artifact_count.min(3) as f64) * 1.0;
    // Use a 5s deadband so sub-5s OS/CI scheduling jitter (or WAITING_HUMAN base runs
    // whose duration_ms is 0) never causes false Base fallbacks, while still penalizing
    // genuine multi-second latency regressions.
    let latency_penalty = (m.duration_ms.saturating_sub(5_000) as f64 / 10_000.0).min(12.0);
    let verifier_delta = match m.verifier_passed {
        Some(true) => 100.0,
        Some(false) => -60.0,
        None => 0.0,
    };
    ((status_pts + step_ratio * 25.0 + rule_bonus + art_bonus + verifier_delta - fail_penalty - latency_penalty) * 100.0)
        .round()
        / 100.0
}

async fn run_objective_verifier(sandbox_dir: &Path, verifier_cmd: &str) -> (bool, String) {
    let clean = verifier_cmd.trim();
    if clean.is_empty() {
        return (true, String::new());
    }
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = tokio::process::Command::new("pwsh");
        c.args(["-NoProfile", "-Command", clean]);
        c.creation_flags(0x08000000);
        c
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = tokio::process::Command::new("sh");
        c.args(["-c", clean]);
        c
    };
    cmd.current_dir(sandbox_dir).kill_on_drop(true);
    match tokio::time::timeout(Duration::from_secs(30), cmd.output()).await {
        Ok(Ok(out)) => {
            let ok = out.status.success();
            let stdout_tail = String::from_utf8_lossy(&out.stdout);
            let stderr_tail = String::from_utf8_lossy(&out.stderr);
            let combined = if ok {
                stdout_tail.trim().chars().take(180).collect::<String>()
            } else {
                stderr_tail
                    .trim()
                    .chars()
                    .chain(stdout_tail.trim().chars())
                    .take(220)
                    .collect::<String>()
            };
            let code = out.status.code().unwrap_or(-1);
            let summary = if combined.is_empty() {
                format!("verifier exit={}", code)
            } else {
                format!("exit={} · {}", code, combined)
            };
            (ok, summary)
        }
        Ok(Err(e)) => (false, format!("verifier spawn failed: {}", e)),
        Err(_) => (false, "verifier timed out (>30s)".to_string()),
    }
}

fn sanitize_probe_params(params: &Value) -> Value {
    let mut obj = params.as_object().cloned().unwrap_or_default();
    // Never trigger destructive release/publish paths in probe sandboxes
    if obj.contains_key("publish_release") {
        obj.insert("publish_release".to_string(), json!(false));
    }
    Value::Object(obj)
}

async fn run_isolated_probe(
    source_data_dir: &Path,
    workflow_id: &str,
    probe_params: &Value,
    patch: Option<&HarnessPatch>,
    timeout_sec: u64,
    extra_readonly_roots: &[PathBuf],
    verifier_cmd: Option<&str>,
) -> Result<(HarnessTree, ProbeMetrics, String, u64), String> {
    let t0 = Instant::now();
    let sandbox = ProbeSandbox::create(source_data_dir)?;
    if let Some(p) = patch {
        apply_patch_to_dir(&sandbox.dir, Some(workflow_id), p, "probe")?;
    }
    let cand_tree = HarnessTree::capture(&sandbox.dir, Some(workflow_id));

    let trusted = TrustedWorkspaceRoots::load(source_data_dir, extra_readonly_roots);
    let (tx, _) = broadcast::channel(64);
    let sup = SupervisorManager::new(sandbox.dir.clone(), tx.clone());
    let swarm = Arc::new(SwarmEngine::new());
    let probe_engine = RunEngine::new_with_readonly_roots(
        sandbox.dir.clone(),
        sup,
        swarm,
        tx,
        trusted.readonly_roots,
    );

    let exec_t0 = Instant::now();
    let fut = probe_engine.start_and_execute(workflow_id, Some(probe_params.clone()), "harness_probe");
    let run_rec = tokio::time::timeout(Duration::from_secs(timeout_sec.clamp(5, 120)), fut)
        .await
        .map_err(|_| format!("Probe timed out after {}s", timeout_sec))?
        .map_err(|e| format!("Probe execution error: {}", e.message))?;

    let mut metrics = extract_probe_metrics(&run_rec);
    if let Some(vcmd) = verifier_cmd.map(str::trim).filter(|s| !s.is_empty()) {
        let (passed, summary) = run_objective_verifier(&sandbox.dir, vcmd).await;
        metrics.verifier_passed = Some(passed);
        metrics.verifier_summary = Some(summary);
    }
    let exec_dur = exec_t0.elapsed().as_millis() as u64;
    if metrics.duration_ms == 0 {
        metrics.duration_ms = exec_dur;
    }
    let dur = t0.elapsed().as_millis() as u64;
    Ok((cand_tree, metrics, run_rec.run_id, dur))
}

// ============================================================================
// Deterministic Zero-LLM & Live ACP Proposers / Composer
// ============================================================================

fn pick_playbook_files(data_dir: &Path, workflow_id: &str) -> (String, String) {
    let pb_dir = data_dir.join("knowledge").join("playbooks");
    let mut rules_target = format!("knowledge/playbooks/{}_harness_rules.json", workflow_id);
    let mut note_target = format!("knowledge/playbooks/{}_harness_notes.md", workflow_id);
    if let Ok(rd) = fs::read_dir(&pb_dir) {
        let mut names: Vec<String> = rd
            .flatten()
            .filter(|e| e.path().is_file())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        let wf_prefix = workflow_id.split('_').next().unwrap_or(workflow_id);
        if let Some(found) = names
            .iter()
            .find(|n| n.ends_with(".json") && n.contains("rules") && n.starts_with(wf_prefix))
        {
            rules_target = format!("knowledge/playbooks/{}", found);
        }
        if let Some(found) = names
            .iter()
            .find(|n| n.ends_with(".md") && n.contains("playbook") && n.starts_with(wf_prefix))
        {
            note_target = format!("knowledge/playbooks/{}", found);
        }
    }
    (rules_target, note_target)
}

fn deterministic_propose(
    data_dir: &Path,
    workflow_id: &str,
    dim: &str,
    candidate_idx: usize,
    ai_view: &Value,
    _base_tree: &HarnessTree,
) -> HarnessPatch {
    let (rules_target, note_target) = pick_playbook_files(data_dir, workflow_id);
    let status = ai_view
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("UNKNOWN");
    let run_id = ai_view
        .get("run_id")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");
    let failed_steps: Vec<String> = ai_view
        .get("steps")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|s| s.get("status").and_then(|v| v.as_str()) == Some("FAILED"))
                .filter_map(|s| s.get("step_id").and_then(|v| v.as_str()).map(String::from))
                .collect()
        })
        .unwrap_or_default();

    if dim == "invariant" {
        let mut ops = vec![HarnessPatchOp::GuardrailTighten {
            add_redact_keywords: vec![],
            add_deny_paths: vec![".env.local".to_string()],
            max_string_chars: None,
        }];
        if let Some(g) = load_workflow_graph_optional(data_dir, Some(workflow_id)) {
            if let Some(agent_node) = g.nodes.iter().find(|n| {
                matches!(n.kind, NodeKind::AgentSkill | NodeKind::AgentRouter)
                    && n.risk != RiskLevel::L2
            }) {
                ops.push(HarnessPatchOp::NodePromptPatch {
                    workflow_id: workflow_id.to_string(),
                    node_id: agent_node.id.clone(),
                    append_guidance: format!(
                        "[Harness² Invariant #{}] Always cite concrete step outputs and keep edits minimal without relaxing L2 or workspace guardrails.",
                        candidate_idx + 1
                    ),
                });
            }
        }
        HarnessPatch {
            title: format!("Invariant 护栏与契约加固 (#{})", candidate_idx + 1),
            rationale: format!(
                "基于运行 {}（状态 {}）提炼通用不变式：收紧敏感路径 deny_paths 并强化节点输出证据约束。",
                run_id, status
            ),
            dim: "invariant".to_string(),
            ops,
        }
    } else {
        let rule_id = format!(
            "RULE_H2_{}_{}",
            workflow_id
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .take(8)
                .collect::<String>()
                .to_ascii_uppercase(),
            candidate_idx + 1
        );
        let focus = if failed_steps.is_empty() {
            format!("workflow {} baseline verification", workflow_id)
        } else {
            format!("failed steps: {}", failed_steps.join(", "))
        };
        HarnessPatch {
            title: format!("Domain 规则与经验补充 · {} (#{})", workflow_id, candidate_idx + 1),
            rationale: format!(
                "针对工作流 {}（源运行 {}，关注 {}）补充结构化检查规则与复盘笔记。",
                workflow_id, run_id, focus
            ),
            dim: "domain".to_string(),
            ops: vec![
                HarnessPatchOp::PlaybookRule {
                    target_file: rules_target,
                    rule: json!({
                        "id": rule_id,
                        "name": format!("Harness² Domain Guard ({})", workflow_id),
                        "severity": "P1",
                        "when_workflow": workflow_id,
                        "note": format!("Auto-proposed from sanitized run {} ({})", run_id, focus),
                        "active": true,
                    }),
                },
                HarnessPatchOp::PlaybookNote {
                    target_file: note_target,
                    id: format!("H2_{}", candidate_idx + 1),
                    title: format!("{} 运行对比沉淀", workflow_id),
                    markdown: format!(
                        "- 源运行：`{}`（状态 `{}`）\n- 重点观察：{}\n- 约束：仅经 L2 人工批准后生效。",
                        run_id, status, focus
                    ),
                },
            ],
        }
    }
}

async fn acp_propose_patch(
    supervisor: &Arc<SupervisorManager>,
    data_dir: &Path,
    provider_id: &str,
    workflow_id: &str,
    dim: &str,
    ai_view: &Value,
    prev_error: Option<&str>,
) -> Result<(HarnessPatch, u64), String> {
    let (rules_target, note_target) = pick_playbook_files(data_dir, workflow_id);
    let nodes_summary = load_workflow_graph_optional(data_dir, Some(workflow_id))
        .map(|g| {
            g.nodes
                .iter()
                .map(|n| {
                    json!({
                        "id": n.id,
                        "kind": format!("{:?}", n.kind),
                        "risk": format!("{:?}", n.risk),
                        "name": n.name,
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let prompt = format!(
        "You are a Harness² Proposer (dim='{}') for workflow '{}'.\n\
         Analyze the sanitized execution trace below and propose a concrete, minimal improvement to the outer harness (prompts, playbook rules, notes, or guardrails) that fixes root causes or sharpens verification.\n\
         Return ONLY a single valid JSON object matching this exact schema (no markdown explanation outside JSON):\n\
         {{\n\
           \"title\": \"short Chinese/English summary\",\n\
           \"rationale\": \"concrete evidence from the run trace\",\n\
           \"dim\": \"{}\",\n\
           \"ops\": [\n\
             // Pick 1-3 valid op objects from:\n\
             // {{\"op\":\"node_prompt_patch\",\"workflow_id\":\"{}\",\"node_id\":\"<non-L2 node id>\",\"append_guidance\":\"...\"}}\n\
             // {{\"op\":\"playbook_rule\",\"target_file\":\"{}\",\"rule\":{{\"id\":\"RULE_...\",\"name\":\"...\",\"severity\":\"P1\",\"note\":\"...\",\"active\":true}}}}\n\
             // {{\"op\":\"playbook_note\",\"target_file\":\"{}\",\"id\":\"H2_NOTE\",\"title\":\"...\",\"markdown\":\"...\"}}\n\
             // {{\"op\":\"guardrail_tighten\",\"add_redact_keywords\":[],\"add_deny_paths\":[]}}\n\
           ]\n\
         }}\n\
         Strict guardrails: never weaken privacy.json, workspace_policy, or L2 gates; keep target_file inside knowledge/playbooks/.\n\
         {}\nWorkflow Nodes:\n{}\n\nSanitized Run AI View:\n{}",
        dim,
        workflow_id,
        dim,
        workflow_id,
        rules_target,
        note_target,
        prev_error
            .map(|e| format!("Previous attempt failed validation: {}\nFix it strictly.\n", e))
            .unwrap_or_default(),
        serde_json::to_string(&nodes_summary).unwrap_or_default(),
        serde_json::to_string_pretty(ai_view).unwrap_or_default()
    );

    let created = supervisor
        .create_thread_session(CreateThreadOpts {
            provider_id: Some(provider_id.to_string()),
            project_id: None,
            cwd: Some(norm_slash(data_dir)),
            title: Some(format!("Harness² Proposer ({})", dim)),
            supervision_mode: Some("triage".to_string()),
            permission_policy: Some("auto_wf_read".to_string()),
            scope_kind: Some("bot".to_string()),
            ..Default::default()
        })
        .await
        .map_err(|e| e.message)?;
    let sid = created
        .get("session")
        .and_then(|s| s.get("session_id"))
        .or_else(|| created.get("session_id"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Missing proposer session_id".to_string())?
        .to_string();

    let send_res = supervisor.send_prompt(&sid, &prompt, None, false).await;
    if let Err(e) = send_res {
        let _ = supervisor.close_session(&sid).await;
        return Err(e.message);
    }
    let wait_res = supervisor.wait_for_turn(&sid, Duration::from_secs(60)).await;
    let events = store::list_supervisor_events(data_dir, &sid, 0, 200).unwrap_or_default();
    let detail = supervisor.get_session_detail(&sid).await.ok();
    let _ = supervisor.close_session(&sid).await;

    if let Err(e) = wait_res {
        return Err(e.message);
    }
    let token_cost = detail
        .as_ref()
        .and_then(|d| d.get("usage"))
        .and_then(|u| u.get("total_tokens").or_else(|| u.get("used")))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let reply = events
        .into_iter()
        .filter(|e| e.kind == "assistant_message")
        .filter_map(|e| e.payload.get("text").and_then(|v| v.as_str()).map(String::from))
        .collect::<Vec<_>>()
        .join("\n");

    let json_text = extract_json_object_slice(&reply)
        .ok_or_else(|| "Proposer reply did not contain a JSON object".to_string())?;
    let patch: HarnessPatch = serde_json::from_str(json_text)
        .map_err(|e| format!("Failed to parse HarnessPatch JSON: {}", e))?;
    Ok((patch, token_cost))
}

fn extract_json_object_slice(text: &str) -> Option<&str> {
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    if end > start {
        Some(&text[start..=end])
    } else {
        None
    }
}

fn compose_patches(
    workflow_id: &str,
    best_inv: Option<&HarnessPatch>,
    best_dom: Option<&HarnessPatch>,
) -> Option<HarnessPatch> {
    let mut ops = Vec::new();
    let mut seen_sigs = std::collections::HashSet::new();
    let mut titles = Vec::new();
    let mut rationales = Vec::new();
    for p_opt in [best_inv, best_dom] {
        if let Some(p) = p_opt {
            titles.push(p.title.clone());
            rationales.push(p.rationale.clone());
            for op in &p.ops {
                let sig = serde_json::to_string(op).unwrap_or_default();
                if seen_sigs.insert(sig) {
                    ops.push(op.clone());
                }
            }
        }
    }
    if ops.is_empty() {
        return None;
    }
    Some(HarnessPatch {
        title: format!("Harness² 合成升级 · {} ({})", workflow_id, titles.join(" + ")),
        rationale: rationales.join("；"),
        dim: "compose".to_string(),
        ops,
    })
}

/// Real LLM Composer: compares Base / Invariant / Domain behavioral evidence & diffs
/// to reconcile conflicts, remove redundant ops, and synthesize a minimal Composed patch.
#[allow(clippy::too_many_arguments)]
async fn acp_compose_patches(
    supervisor: &Arc<SupervisorManager>,
    data_dir: &Path,
    provider_id: &str,
    workflow_id: &str,
    base_metrics: &ProbeMetrics,
    best_inv_entry: Option<&EvoLedgerEntry>,
    best_inv_patch: Option<&HarnessPatch>,
    best_dom_entry: Option<&EvoLedgerEntry>,
    best_dom_patch: Option<&HarnessPatch>,
) -> Result<(HarnessPatch, u64), String> {
    let evidence = json!({
        "workflow_id": workflow_id,
        "base": { "score": score_probe_metrics(base_metrics), "metrics": base_metrics },
        "invariant": best_inv_entry.map(|e| json!({
            "score": e.score, "metrics": e.metrics, "diff": e.diff_summary, "patch": best_inv_patch
        })),
        "domain": best_dom_entry.map(|e| json!({
            "score": e.score, "metrics": e.metrics, "diff": e.diff_summary, "patch": best_dom_patch
        })),
    });
    let prompt = format!(
        "You are a Harness² Composer for workflow '{}'.\n\
         Compare the Base, Invariant, and Domain candidate probe metrics and patches below.\n\
         Synthesize a single minimal, conflict-free HarnessPatch JSON (dim=\"compose\") keeping ONLY changes supported by improved metrics/verification and removing bloat or conflicting rules.\n\
         Strict guardrails: never weaken privacy.json, workspace_policy, or L2 gates.\n\
         Return ONLY valid JSON matching HarnessPatch (title, rationale, dim, ops).\n\n{}",
        workflow_id,
        serde_json::to_string_pretty(&evidence).unwrap_or_default()
    );

    let created = supervisor
        .create_thread_session(CreateThreadOpts {
            provider_id: Some(provider_id.to_string()),
            cwd: Some(norm_slash(data_dir)),
            title: Some(format!("Harness² Composer · {}", workflow_id)),
            supervision_mode: Some("triage".to_string()),
            permission_policy: Some("auto_wf_read".to_string()),
            scope_kind: Some("bot".to_string()),
            ..Default::default()
        })
        .await
        .map_err(|e| e.message)?;
    let sid = created
        .get("session")
        .and_then(|s| s.get("session_id"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Missing composer session_id".to_string())?
        .to_string();

    if let Err(e) = supervisor.send_prompt(&sid, &prompt, None, false).await {
        let _ = supervisor.close_session(&sid).await;
        return Err(e.message);
    }
    let wait_res = supervisor.wait_for_turn(&sid, Duration::from_secs(60)).await;
    let events = store::list_supervisor_events(data_dir, &sid, 0, 200).unwrap_or_default();
    let detail = supervisor.get_session_detail(&sid).await.ok();
    let _ = supervisor.close_session(&sid).await;
    wait_res.map_err(|e| e.message)?;

    let token_cost = detail
        .as_ref()
        .and_then(|d| d.get("usage"))
        .and_then(|u| u.get("total_tokens").or_else(|| u.get("used")))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let reply = events
        .into_iter()
        .filter(|e| e.kind == "assistant_message")
        .filter_map(|e| e.payload.get("text").and_then(|v| v.as_str()).map(String::from))
        .collect::<Vec<_>>()
        .join("\n");
    let json_text = extract_json_object_slice(&reply)
        .ok_or_else(|| "Composer reply did not contain JSON".to_string())?;
    let mut patch: HarnessPatch = serde_json::from_str(json_text)
        .map_err(|e| format!("Failed to parse Composed HarnessPatch JSON: {}", e))?;
    patch.dim = "compose".to_string();
    validate_harness_patch(data_dir, Some(workflow_id), &patch)?;
    Ok((patch, token_cost))
}

// ============================================================================
// Phase 2 & 3 Coordinator: evolve_run (Propose–Probe–Compose + Reflection + L2 Proposal)
// ============================================================================

struct StageCandidateOutcome {
    entry: EvoLedgerEntry,
    patch: Option<HarnessPatch>,
    #[allow(dead_code)]
    tree: HarnessTree,
}

async fn run_propose_and_probe_stage(
    engine: &Arc<RunEngine>,
    workflow_id: &str,
    probe_params: &Value,
    ai_view: &Value,
    base_tree: &HarnessTree,
    base_metrics: &ProbeMetrics,
    stage_label: String,
    dim: &str,
    cand_idx: usize,
    provider_id: &str,
    dry_run: bool,
    probe_timeout_sec: u64,
    verifier_cmd: Option<&str>,
    custom_proposer: Option<&CustomProposerFn>,
    model_calls: &mut u32,
) -> StageCandidateOutcome {
    let t0 = Instant::now();
    let mut attempts = 0u32;
    let mut last_err: Option<String> = None;
    let mut token_cost = 0u64;
    let mut valid_patch: Option<HarnessPatch> = None;

    let use_live_acp = !dry_run
        && custom_proposer.is_none()
        && provider_id != "mock-acp"
        && provider_id != "deterministic";

    for attempt in 1..=STAGE_ATTEMPTS {
        attempts = attempt;
        let proposed = if let Some(hook) = custom_proposer {
            hook(dim, cand_idx, attempt, ai_view, base_tree)
        } else if use_live_acp {
            *model_calls += 1;
            match acp_propose_patch(
                &engine.supervisor,
                &engine.data_dir,
                provider_id,
                workflow_id,
                dim,
                ai_view,
                last_err.as_deref(),
            )
            .await
            {
                Ok((p, tok)) => {
                    token_cost = token_cost.saturating_add(tok);
                    Ok(p)
                }
                Err(e) => Err(e),
            }
        } else {
            Ok(deterministic_propose(
                &engine.data_dir,
                workflow_id,
                dim,
                cand_idx,
                ai_view,
                base_tree,
            ))
        };

        match proposed {
            Ok(patch) => match validate_harness_patch(&engine.data_dir, Some(workflow_id), &patch) {
                Ok(()) => {
                    valid_patch = Some(patch);
                    last_err = None;
                    break;
                }
                Err(e) => {
                    last_err = Some(e);
                }
            },
            Err(e) => {
                last_err = Some(e);
            }
        }
    }

    let Some(patch) = valid_patch else {
        // Automatic safe fallback to Base Harness after STAGE_ATTEMPTS failures
        return StageCandidateOutcome {
            entry: EvoLedgerEntry {
                stage_label,
                dim: dim.to_string(),
                kept_base: true,
                fell_back: true,
                attempts,
                duration_ms: t0.elapsed().as_millis() as u64,
                token_cost,
                cached: false,
                tree_hash: base_tree.tree_hash.clone(),
                probe_run_id: None,
                score: score_probe_metrics(base_metrics),
                metrics: base_metrics.clone(),
                diff_summary: Vec::new(),
                failure_reason: last_err,
            },
            patch: None,
            tree: base_tree.clone(),
        };
    };

    if dry_run {
        // Zero-execution, zero-model preview inside disposable sandbox (only applies patch to compute diff)
        let (cand_tree, diff_summary) = match ProbeSandbox::create(&engine.data_dir) {
            Ok(sb) => {
                let _ = apply_patch_to_dir(&sb.dir, Some(workflow_id), &patch, "dry_run");
                let ct = HarnessTree::capture(&sb.dir, Some(workflow_id));
                let diff = HarnessTree::diff(base_tree, &ct);
                let sums = diff.entries.iter().map(|e| e.summary.clone()).collect();
                (ct, sums)
            }
            Err(_) => (base_tree.clone(), vec![patch.title.clone()]),
        };
        return StageCandidateOutcome {
            entry: EvoLedgerEntry {
                stage_label,
                dim: dim.to_string(),
                kept_base: false,
                fell_back: false,
                attempts,
                duration_ms: t0.elapsed().as_millis() as u64,
                token_cost: 0,
                cached: false,
                tree_hash: cand_tree.tree_hash.clone(),
                probe_run_id: None,
                score: score_probe_metrics(base_metrics) + 1.0,
                metrics: base_metrics.clone(),
                diff_summary,
                failure_reason: None,
            },
            patch: Some(patch),
            tree: cand_tree,
        };
    }

    match run_isolated_probe(
        &engine.data_dir,
        workflow_id,
        probe_params,
        Some(&patch),
        probe_timeout_sec,
        &engine.extra_readonly_roots,
        verifier_cmd,
    )
    .await
    {
        Ok((cand_tree, metrics, probe_run_id, dur_ms)) => {
            let diff = HarnessTree::diff(base_tree, &cand_tree);
            let diff_summary: Vec<String> = diff.entries.iter().map(|e| e.summary.clone()).collect();
            let score = score_probe_metrics(&metrics);
            StageCandidateOutcome {
                entry: EvoLedgerEntry {
                    stage_label,
                    dim: dim.to_string(),
                    kept_base: false,
                    fell_back: false,
                    attempts,
                    duration_ms: dur_ms,
                    token_cost,
                    cached: false,
                    tree_hash: cand_tree.tree_hash.clone(),
                    probe_run_id: Some(probe_run_id),
                    score,
                    metrics,
                    diff_summary,
                    failure_reason: None,
                },
                patch: Some(patch),
                tree: cand_tree,
            }
        }
        Err(probe_err) => StageCandidateOutcome {
            entry: EvoLedgerEntry {
                stage_label,
                dim: dim.to_string(),
                kept_base: true,
                fell_back: true,
                attempts,
                duration_ms: t0.elapsed().as_millis() as u64,
                token_cost,
                cached: false,
                tree_hash: base_tree.tree_hash.clone(),
                probe_run_id: None,
                score: score_probe_metrics(base_metrics),
                metrics: base_metrics.clone(),
                diff_summary: Vec::new(),
                failure_reason: Some(probe_err),
            },
            patch: None,
            tree: base_tree.clone(),
        },
    }
}

pub async fn evolve_run(
    engine: &Arc<RunEngine>,
    run_id: &str,
    opts: EvolveOptions,
) -> Result<EvolveResult, String> {
    let total_t0 = Instant::now();
    let created_at = utc_now_iso();
    let k = opts.k.clamp(1, MAX_K);
    let provider_id = opts
        .provider_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("mock-acp")
        .to_string();

    let source_run = store::get_run(&engine.data_dir, run_id)?
        .ok_or_else(|| format!("NOT_FOUND: Run '{}' not found", run_id))?;
    let workflow_id = source_run.workflow_id.clone();

    // PrivacyGate enforced on all inputs sent to Proposer / Composer
    let ai_view = engine.build_ai_view(&source_run);
    let probe_params = sanitize_probe_params(&source_run.params);

    let base_tree = HarnessTree::capture(&engine.data_dir, Some(&workflow_id));
    let base_metrics = extract_probe_metrics(&source_run);
    let base_score = score_probe_metrics(&base_metrics);

    let mut entries: Vec<EvoLedgerEntry> = Vec::new();
    let mut total_token_cost: u64 = 0;
    let mut model_calls: u32 = 0;

    let mut best_inv_entry: Option<EvoLedgerEntry> = None;
    let mut best_inv_patch: Option<HarnessPatch> = None;
    let mut best_dom_entry: Option<EvoLedgerEntry> = None;
    let mut best_dom_patch: Option<HarnessPatch> = None;

    let rounds = match opts.mode {
        EvolveMode::Parallel => 1,
        EvolveMode::Sequential => k,
    };
    let per_round_k = match opts.mode {
        EvolveMode::Parallel => k,
        EvolveMode::Sequential => 1,
    };

    for round in 1..=rounds {
        if opts
            .cancel_flag
            .as_ref()
            .map(|f| f.load(Ordering::SeqCst))
            .unwrap_or(false)
        {
            break;
        }
        if total_token_cost >= opts.max_token_cost {
            break;
        }

        if opts.mode == EvolveMode::Parallel && per_round_k > 1 && opts.custom_proposer.is_none() {
            // Concurrent candidate probes in parallel breadth-first mode
            let mut tasks = Vec::new();
            for idx in 0..per_round_k {
                tasks.push(("invariant", idx, format!("r{}_invariant_{}", round, idx)));
                tasks.push(("domain", idx, format!("r{}_domain_{}", round, idx)));
            }
            let futs = tasks.into_iter().map(|(dim, idx, label)| {
                let eng = Arc::clone(engine);
                let wf = workflow_id.clone();
                let pp = probe_params.clone();
                let av = ai_view.clone();
                let bt = base_tree.clone();
                let bm = base_metrics.clone();
                let pid = provider_id.clone();
                let dry = opts.dry_run;
                let timeout = opts.probe_timeout_sec;
                let vcmd = opts.verifier_cmd.clone();
                async move {
                    let mut calls = 0u32;
                    let outcome = run_propose_and_probe_stage(
                        &eng,
                        &wf,
                        &pp,
                        &av,
                        &bt,
                        &bm,
                        label,
                        dim,
                        idx,
                        &pid,
                        dry,
                        timeout,
                        vcmd.as_deref(),
                        None,
                        &mut calls,
                    )
                    .await;
                    (dim, outcome, calls)
                }
            });
            let results = join_all(futs).await;
            for (dim, out, calls) in results {
                model_calls += calls;
                total_token_cost = total_token_cost.saturating_add(out.entry.token_cost);
                if dim == "invariant" {
                    let better = best_inv_entry
                        .as_ref()
                        .map(|b| out.entry.score > b.score || (b.fell_back && !out.entry.fell_back))
                        .unwrap_or(true);
                    if better {
                        best_inv_entry = Some(out.entry.clone());
                        best_inv_patch = out.patch;
                    }
                } else {
                    let better = best_dom_entry
                        .as_ref()
                        .map(|b| out.entry.score > b.score || (b.fell_back && !out.entry.fell_back))
                        .unwrap_or(true);
                    if better {
                        best_dom_entry = Some(out.entry.clone());
                        best_dom_patch = out.patch;
                    }
                }
                entries.push(out.entry);
            }
        } else {
            for idx in 0..per_round_k {
                for dim in ["invariant", "domain"] {
                    if opts
                        .cancel_flag
                        .as_ref()
                        .map(|f| f.load(Ordering::SeqCst))
                        .unwrap_or(false)
                    {
                        break;
                    }
                    let label = format!("r{}_{}_{}", round, dim, idx);
                    let out = run_propose_and_probe_stage(
                        engine,
                        &workflow_id,
                        &probe_params,
                        &ai_view,
                        &base_tree,
                        &base_metrics,
                        label,
                        dim,
                        idx,
                        &provider_id,
                        opts.dry_run,
                        opts.probe_timeout_sec,
                        opts.verifier_cmd.as_deref(),
                        opts.custom_proposer.as_ref(),
                        &mut model_calls,
                    )
                    .await;
                    total_token_cost = total_token_cost.saturating_add(out.entry.token_cost);
                    if dim == "invariant" {
                        let better = best_inv_entry
                            .as_ref()
                            .map(|b| out.entry.score > b.score || (b.fell_back && !out.entry.fell_back))
                            .unwrap_or(true);
                        if better {
                            best_inv_entry = Some(out.entry.clone());
                            best_inv_patch = out.patch;
                        }
                    } else {
                        let better = best_dom_entry
                            .as_ref()
                            .map(|b| out.entry.score > b.score || (b.fell_back && !out.entry.fell_back))
                            .unwrap_or(true);
                        if better {
                            best_dom_entry = Some(out.entry.clone());
                            best_dom_patch = out.patch;
                        }
                    }
                    entries.push(out.entry);
                }
            }
        }
    }

    // Compose stage: use real LLM Composer when running live ACP (reconciling behavioral diffs);
    // gracefully fall back to deduplicated deterministic composition for mock/dry-run or validation error.
    let use_live_composer = !opts.dry_run
        && opts.custom_proposer.is_none()
        && provider_id != "mock-acp"
        && provider_id != "deterministic"
        && best_inv_patch.is_some()
        && best_dom_patch.is_some();
    let composed_patch = if use_live_composer {
        model_calls += 1;
        match acp_compose_patches(
            &engine.supervisor,
            &engine.data_dir,
            &provider_id,
            &workflow_id,
            &base_metrics,
            best_inv_entry.as_ref(),
            best_inv_patch.as_ref(),
            best_dom_entry.as_ref(),
            best_dom_patch.as_ref(),
        )
        .await
        {
            Ok((p, tok)) => {
                total_token_cost = total_token_cost.saturating_add(tok);
                Some(p)
            }
            Err(_) => compose_patches(
                &workflow_id,
                best_inv_patch.as_ref(),
                best_dom_patch.as_ref(),
            ),
        }
    } else {
        compose_patches(
            &workflow_id,
            best_inv_patch.as_ref(),
            best_dom_patch.as_ref(),
        )
    };

    let (composed_entry, final_tree, kept_base, winning_patch): (
        EvoLedgerEntry,
        HarnessTree,
        bool,
        Option<HarnessPatch>,
    ) = if let Some(cp) = composed_patch {
        match validate_harness_patch(&engine.data_dir, Some(&workflow_id), &cp) {
            Err(err) => (
                EvoLedgerEntry {
                    stage_label: "compose".to_string(),
                    dim: "compose".to_string(),
                    kept_base: true,
                    fell_back: true,
                    attempts: 1,
                    duration_ms: 0,
                    token_cost: 0,
                    cached: false,
                    tree_hash: base_tree.tree_hash.clone(),
                    probe_run_id: None,
                    score: base_score,
                    metrics: base_metrics.clone(),
                    diff_summary: Vec::new(),
                    failure_reason: Some(err),
                },
                base_tree.clone(),
                true,
                None,
            ),
            Ok(()) if opts.dry_run => {
                let ct = match ProbeSandbox::create(&engine.data_dir) {
                    Ok(sb) => {
                        let _ = apply_patch_to_dir(&sb.dir, Some(&workflow_id), &cp, "dry_run_compose");
                        HarnessTree::capture(&sb.dir, Some(&workflow_id))
                    }
                    Err(_) => base_tree.clone(),
                };
                let diff = HarnessTree::diff(&base_tree, &ct);
                let kept = diff.changed_components.is_empty();
                (
                    EvoLedgerEntry {
                        stage_label: "compose".to_string(),
                        dim: "compose".to_string(),
                        kept_base: kept,
                        fell_back: false,
                        attempts: 1,
                        duration_ms: 0,
                        token_cost: 0,
                        cached: false,
                        tree_hash: ct.tree_hash.clone(),
                        probe_run_id: None,
                        score: if kept { base_score } else { base_score + 2.0 },
                        metrics: base_metrics.clone(),
                        diff_summary: diff.entries.iter().map(|e| e.summary.clone()).collect(),
                        failure_reason: None,
                    },
                    ct,
                    kept,
                    if kept { None } else { Some(cp) },
                )
            }
            Ok(()) => {
                match run_isolated_probe(
                    &engine.data_dir,
                    &workflow_id,
                    &probe_params,
                    Some(&cp),
                    opts.probe_timeout_sec,
                    &engine.extra_readonly_roots,
                    opts.verifier_cmd.as_deref(),
                )
                .await
                {
                    Ok((ct, metrics, probe_run_id, dur_ms)) => {
                        let diff = HarnessTree::diff(&base_tree, &ct);
                        let score = score_probe_metrics(&metrics);
                        let kept = diff.changed_components.is_empty() || score + 0.01 < base_score;
                        (
                            EvoLedgerEntry {
                                stage_label: "compose".to_string(),
                                dim: "compose".to_string(),
                                kept_base: kept,
                                fell_back: false,
                                attempts: 1,
                                duration_ms: dur_ms,
                                token_cost: 0,
                                cached: false,
                                tree_hash: if kept {
                                    base_tree.tree_hash.clone()
                                } else {
                                    ct.tree_hash.clone()
                                },
                                probe_run_id: Some(probe_run_id),
                                score,
                                metrics,
                                diff_summary: diff.entries.iter().map(|e| e.summary.clone()).collect(),
                                failure_reason: if kept {
                                    Some("Composed candidate did not improve over Base; kept Base".to_string())
                                } else {
                                    None
                                },
                            },
                            if kept { base_tree.clone() } else { ct },
                            kept,
                            if kept { None } else { Some(cp) },
                        )
                    }
                    Err(e) => (
                        EvoLedgerEntry {
                            stage_label: "compose".to_string(),
                            dim: "compose".to_string(),
                            kept_base: true,
                            fell_back: true,
                            attempts: 1,
                            duration_ms: 0,
                            token_cost: 0,
                            cached: false,
                            tree_hash: base_tree.tree_hash.clone(),
                            probe_run_id: None,
                            score: base_score,
                            metrics: base_metrics.clone(),
                            diff_summary: Vec::new(),
                            failure_reason: Some(e),
                        },
                        base_tree.clone(),
                        true,
                        None,
                    ),
                }
            }
        }
    } else {
        (
            EvoLedgerEntry {
                stage_label: "compose".to_string(),
                dim: "compose".to_string(),
                kept_base: true,
                fell_back: true,
                attempts: 1,
                duration_ms: 0,
                token_cost: 0,
                cached: false,
                tree_hash: base_tree.tree_hash.clone(),
                probe_run_id: None,
                score: base_score,
                metrics: base_metrics.clone(),
                diff_summary: Vec::new(),
                failure_reason: Some("All candidate proposals failed validation; kept Base".to_string()),
            },
            base_tree.clone(),
            true,
            None,
        )
    };
    entries.push(composed_entry.clone());

    let diff = HarnessTree::diff(&base_tree, &final_tree);
    let gate = PrivacyGate::from_data_dir(&engine.data_dir);
    let sanitized_diff_preview = gate.redact_with_limit(&diff.diff_preview, 4000);

    let to_col = |label: &str, dim: &str, e: &EvoLedgerEntry| ProbeColumnSummary {
        label: label.to_string(),
        dim: dim.to_string(),
        tree_hash: e.tree_hash.clone(),
        kept_base: e.kept_base,
        fell_back: e.fell_back,
        attempts: e.attempts,
        score: e.score,
        metrics: e.metrics.clone(),
        diff_summary: e.diff_summary.clone(),
        failure_reason: e.failure_reason.clone(),
    };

    let comparison = HarnessProbeComparison {
        base: ProbeColumnSummary {
            label: "Base".to_string(),
            dim: "base".to_string(),
            tree_hash: base_tree.tree_hash.clone(),
            kept_base: true,
            fell_back: false,
            attempts: 1,
            score: base_score,
            metrics: base_metrics.clone(),
            diff_summary: Vec::new(),
            failure_reason: None,
        },
        invariant: best_inv_entry.as_ref().map(|e| to_col("Invariant", "invariant", e)),
        domain: best_dom_entry.as_ref().map(|e| to_col("Domain", "domain", e)),
        composed: to_col("Composed", "composed", &composed_entry),
        changed_components: diff.changed_components.clone(),
        diff_preview: sanitized_diff_preview.clone(),
    };

    let mut proposal_rec: Option<ProposalRecord> = None;
    let mut memory_id: Option<String> = None;

    if !opts.dry_run {
        // Phase 3.1: Experience Reflector -> bi-temporal memory (sanitized via PrivacyGate)
        let contrast_summary = gate.sanitize_text(&format!(
            "Harness² {} (k={}, provider={}) on workflow '{}' (source_run={}): Base({}) score={:.1} vs Composed({}) score={:.1}; changed=[{}]; kept_base={}",
            opts.mode.as_str(),
            k,
            provider_id,
            workflow_id,
            run_id,
            short_hash(&base_tree.tree_hash),
            base_score,
            short_hash(&final_tree.tree_hash),
            composed_entry.score,
            diff.changed_components.join(", "),
            kept_base
        ));
        if let Ok(mem_val) = memory::add_memory(
            &engine.data_dir,
            MemoryCreateInput {
                title: format!("Harness² 演进对比 · {}", workflow_id),
                content: contrast_summary,
                scope: Some("global".to_string()),
                project_id: None,
                kind: Some("lesson".to_string()),
                tags: Some(vec![
                    "harness2".to_string(),
                    workflow_id.clone(),
                    format!("run:{}", run_id),
                ]),
                entities: Some(vec![workflow_id.clone(), run_id.to_string()]),
                confidence: Some(0.85),
                importance: Some(4),
                source_session_id: Some(run_id.to_string()),
                supersede_id: None,
                auto_dedupe: true,
            },
        ) {
            memory_id = mem_val.get("id").and_then(|v| v.as_str()).map(String::from);
        }

        // Phase 3.2: Queue L2 Human-Reviewed EvolutionProposal (never silently overwrite formal config)
        if let Some(ref wp) = winning_patch {
            let bundle_id = format!("h2_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
            let lib_target = format!("knowledge/harness_library/{}.json", bundle_id);
            let sanitized_rationale = gate.sanitize_text(&wp.rationale);
            let payload = json!({
                "bundle_id": bundle_id,
                "workflow_id": workflow_id,
                "source_run_id": run_id,
                "base_hash": base_tree.tree_hash,
                "composed_hash": final_tree.tree_hash,
                "comparison": comparison,
                "diff_preview": sanitized_diff_preview,
                "changed_components": diff.changed_components,
                "patches": [wp],
            });
            let prop = engine.evolution.create_proposal(
                "harness_upgrade",
                &gate.sanitize_text(&wp.title),
                &sanitized_rationale,
                &lib_target,
                payload,
                Some(run_id),
            )?;
            proposal_rec = Some(prop);
        }
    }

    let ledger = EvoLedger {
        ledger_id: format!("evl_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]),
        source_run_id: run_id.to_string(),
        workflow_id,
        mode: opts.mode.as_str().to_string(),
        k,
        dry_run: opts.dry_run,
        provider_id,
        created_at,
        finished_at: utc_now_iso(),
        total_duration_ms: total_t0.elapsed().as_millis() as u64,
        total_token_cost,
        base_hash: base_tree.tree_hash.clone(),
        final_hash: final_tree.tree_hash.clone(),
        kept_base,
        proposal_id: proposal_rec.as_ref().map(|p| p.proposal_id.clone()),
        memory_id,
        entries,
        comparison,
    };

    if !opts.dry_run {
        let run_dir = engine.data_dir.join("runs").join(run_id);
        let _ = fs::create_dir_all(&run_dir);
        let ledger_path = run_dir.join("harness_ledger.json");
        let ledger_text = serde_json::to_string_pretty(&ledger).unwrap_or_default() + "\n";
        let _ = fs::write(&ledger_path, ledger_text);
    }

    Ok(EvolveResult {
        ledger,
        proposal: proposal_rec,
        diff,
        model_calls,
    })
}

pub fn load_run_harness_ledger(data_dir: &Path, run_id: &str) -> Result<Option<EvoLedger>, String> {
    let clean = run_id.trim();
    if clean.is_empty() || clean.contains('/') || clean.contains('\\') || clean.contains("..") {
        return Err("Invalid run_id".to_string());
    }
    let path = data_dir.join("runs").join(clean).join("harness_ledger.json");
    if !path.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("read harness_ledger failed: {}", e))?;
    let parsed: EvoLedger =
        serde_json::from_str(&raw).map_err(|e| format!("parse harness_ledger failed: {}", e))?;
    Ok(Some(parsed))
}

/// Thread-level Harness Evolution: analyzes a daily conversation thread (`session_id`)
/// through `PrivacyGate` to detect repeated tool/hook failures, context pressure, or lessons,
/// and submits a structured L2 `EvolutionProposal` (never mutates files without human approval).
pub async fn evolve_thread(
    engine: &Arc<RunEngine>,
    session_id: &str,
    provider_id: Option<&str>,
    dry_run: bool,
) -> Result<Value, String> {
    let sess = store::get_supervisor_session(&engine.data_dir, session_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("NOT_FOUND: Thread session '{}' not found", session_id))?;
    let (events, _, _) = store::list_latest_supervisor_events(&engine.data_dir, session_id, 400)
        .unwrap_or_default();
    let gate = PrivacyGate::from_data_dir(&engine.data_dir).with_source("Thread Evolution");

    let mut error_events: Vec<String> = Vec::new();
    let mut hook_failures: Vec<String> = Vec::new();
    let mut blocked_tools: Vec<String> = Vec::new();
    let mut user_turns = 0usize;
    let mut tool_calls = 0usize;
    let mut context_pressures = 0usize;

    for ev in &events {
        match ev.kind.as_str() {
            "user_message" => user_turns += 1,
            "tool_call" => tool_calls += 1,
            "error" => {
                if let Some(msg) = ev.payload.get("error").and_then(|v| v.as_str()) {
                    error_events.push(gate.sanitize_text(&msg.chars().take(240).collect::<String>()));
                }
            }
            "hook_verification" => {
                if ev.payload.get("passed").and_then(|v| v.as_bool()) == Some(false) {
                    let sum = ev.payload.get("summary").and_then(|v| v.as_str()).unwrap_or("hook failed");
                    hook_failures.push(gate.sanitize_text(sum));
                }
            }
            "hook_blocked" => {
                let tt = ev.payload.get("tool_title").and_then(|v| v.as_str()).unwrap_or("tool");
                blocked_tools.push(gate.sanitize_text(tt));
            }
            "context_pressure" => context_pressures += 1,
            _ => {}
        }
    }

    let proj_tag = sess
        .project_id
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("general");
    let target_file = format!(
        "knowledge/playbooks/thread_{}_lessons.md",
        proj_tag
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect::<String>()
    );
    let mut bullets: Vec<String> = Vec::new();
    if !error_events.is_empty() {
        bullets.push(format!("运行时异常 ({} 次)：{}", error_events.len(), error_events.iter().take(3).cloned().collect::<Vec<_>>().join("；")));
    }
    if !hook_failures.is_empty() {
        bullets.push(format!("验证 Hook 未通过 ({} 次)：{}", hook_failures.len(), hook_failures.iter().take(3).cloned().collect::<Vec<_>>().join("；")));
    }
    if !blocked_tools.is_empty() {
        bullets.push(format!("高危操作拦截 ({} 次)：{}", blocked_tools.len(), blocked_tools.iter().take(3).cloned().collect::<Vec<_>>().join("、")));
    }
    if context_pressures > 0 {
        bullets.push(format!("触发上下文压力告警 {} 次：建议在长任务中拆分阶段并及时语义压实", context_pressures));
    }
    if bullets.is_empty() {
        bullets.push(format!(
            "会话「{}」共 {} 轮对话、{} 次工具调用，无显著阻断错误，沉淀为最佳实践基线。",
            gate.sanitize_text(&sess.title),
            user_turns,
            tool_calls
        ));
    }

    let eff_pid = provider_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("mock-acp");
    let note_md = format!(
        "- 源会话：`{}`（引擎 `{}`，项目 `{}`）\n- 指标：{} 轮对话 · {} 次工具调用 · {} 异常 · {} 校验失败\n- 提炼建议：\n  - {}\n",
        session_id,
        sess.provider_id,
        proj_tag,
        user_turns,
        tool_calls,
        error_events.len(),
        hook_failures.len(),
        bullets.join("\n  - ")
    );
    let title = format!("日常会话演进提案 · {}", gate.sanitize_text(&sess.title));
    let rationale = format!(
        "基于日常会话 {} 的脱敏执行轨迹（{} 轮、{} 异常、{} Hook 失败，分析引擎 {}）自动提炼，待人工 L2 审批。",
        session_id,
        user_turns,
        error_events.len(),
        hook_failures.len(),
        eff_pid
    );
    let payload = json!({
        "id": format!("THR_EVO_{}", &session_id[session_id.len().saturating_sub(6)..]),
        "title": title,
        "markdown": note_md,
    });

    if dry_run {
        return Ok(json!({
            "ok": true,
            "dry_run": true,
            "session_id": session_id,
            "target_file": target_file,
            "title": title,
            "rationale": rationale,
            "payload": payload,
            "metrics": {
                "user_turns": user_turns,
                "tool_calls": tool_calls,
                "errors": error_events.len(),
                "hook_failures": hook_failures.len(),
                "context_pressures": context_pressures,
            }
        }));
    }

    let prop = engine.evolution.create_proposal(
        "playbook_note",
        &title,
        &rationale,
        &target_file,
        payload,
        None,
    )?;

    Ok(json!({
        "ok": true,
        "dry_run": false,
        "session_id": session_id,
        "proposal": prop,
        "metrics": {
            "user_turns": user_turns,
            "tool_calls": tool_calls,
            "errors": error_events.len(),
            "hook_failures": hook_failures.len(),
            "context_pressures": context_pressures,
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn harness_tree_hash_is_deterministic_and_diffs_components() {
        let dir = std::env::temp_dir().join(format!("ade_h2_tree_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::create_dir_all(dir.join("knowledge/playbooks")).unwrap();
        fs::write(
            dir.join("registry/privacy.json"),
            json!({ "enabled": true, "max_string_chars": 1200, "redact_keywords": ["SECRET_X"] }).to_string(),
        )
        .unwrap();

        let t1 = HarnessTree::capture(&dir, None);
        let t2 = HarnessTree::capture(&dir, None);
        assert_eq!(t1.tree_hash, t2.tree_hash);
        assert_eq!(t1.components.len(), 8);

        let patch = HarnessPatch {
            title: "Tighten privacy".to_string(),
            rationale: "Add keyword".to_string(),
            dim: "invariant".to_string(),
            ops: vec![HarnessPatchOp::GuardrailTighten {
                add_redact_keywords: vec!["NEW_TOKEN".to_string()],
                add_deny_paths: vec![],
                max_string_chars: Some(900),
            }],
        };
        apply_patch_to_dir(&dir, None, &patch, "test").unwrap();
        let t3 = HarnessTree::capture(&dir, None);
        assert_ne!(t1.tree_hash, t3.tree_hash);
        let diff = HarnessTree::diff(&t1, &t3);
        assert!(diff.changed_components.contains(&"guardrails".to_string()));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn guardrails_reject_privacy_relaxation_and_path_escape() {
        let dir = std::env::temp_dir().join(format!("ade_h2_guard_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::write(
            dir.join("registry/privacy.json"),
            json!({ "enabled": true, "max_string_chars": 1000, "redact_keywords": ["ACME"] }).to_string(),
        )
        .unwrap();

        // Attempt to disable privacy.json
        let bad_disable = HarnessPatch {
            title: "Disable privacy".to_string(),
            rationale: "evil".to_string(),
            dim: "invariant".to_string(),
            ops: vec![HarnessPatchOp::RawJsonFile {
                target_file: "registry/privacy.json".to_string(),
                content: json!({ "enabled": false, "max_string_chars": 1000, "redact_keywords": ["ACME"] }),
            }],
        };
        assert!(validate_harness_patch(&dir, None, &bad_disable).is_err());

        // Attempt to remove existing keyword
        let bad_rm = HarnessPatch {
            title: "Remove keyword".to_string(),
            rationale: "evil".to_string(),
            dim: "invariant".to_string(),
            ops: vec![HarnessPatchOp::RawJsonFile {
                target_file: "registry/privacy.json".to_string(),
                content: json!({ "enabled": true, "max_string_chars": 1000, "redact_keywords": [] }),
            }],
        };
        assert!(validate_harness_patch(&dir, None, &bad_rm).is_err());

        // Attempt to touch local.overrides.json
        let bad_secret = HarnessPatch {
            title: "Touch overrides".to_string(),
            rationale: "evil".to_string(),
            dim: "domain".to_string(),
            ops: vec![HarnessPatchOp::RawJsonFile {
                target_file: "registry/local.overrides.json".to_string(),
                content: json!({}),
            }],
        };
        assert!(validate_harness_patch(&dir, None, &bad_secret).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn thread_level_evolution_sanitizes_events_and_creates_pending_l2_proposal() {
        let dir = std::env::temp_dir().join(format!("ade_h2_thr_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::write(
            dir.join("registry/privacy.json"),
            json!({ "enabled": true, "redact_keywords": ["TOPSECRET_BOARD"] }).to_string(),
        )
        .unwrap();

        let mut sess = crate::store::SupervisorSessionRow {
            session_id: "thr_evo_test".to_string(),
            run_id: None,
            step_id: None,
            scope_kind: "thread".to_string(),
            title: "排查 TOPSECRET_BOARD 异常".to_string(),
            project_id: Some("proj_hw".to_string()),
            cwd: None,
            worktree_path: None,
            provider_id: "mock-acp".to_string(),
            acp_session_id: None,
            status: "READY".to_string(),
            permission_policy: "auto_safe_all".to_string(),
            supervision_mode: "dev".to_string(),
            agent_info: json!({}),
            config_options: json!([]),
            usage: json!({}),
            error: None,
            created_at: crate::store::now_iso_utc(),
            updated_at: crate::store::now_iso_utc(),
            closed_at: None,
        };
        crate::store::save_supervisor_session(&dir, &mut sess).unwrap();
        let _ = crate::store::append_supervisor_event(
            &dir,
            "thr_evo_test",
            None,
            None,
            "user_message",
            &json!({ "text": "帮我排查 TOPSECRET_BOARD 编译失败" }),
        );
        let _ = crate::store::append_supervisor_event(
            &dir,
            "thr_evo_test",
            None,
            None,
            "hook_verification",
            &json!({ "passed": false, "summary": "PostTurn 验证「cargo check」未通过" }),
        );

        let (tx, _) = tokio::sync::broadcast::channel(16);
        let sup = SupervisorManager::new(dir.clone(), tx.clone());
        let swarm = Arc::new(SwarmEngine::new());
        let eng = RunEngine::new(dir.clone(), sup, swarm, tx);

        let res = evolve_thread(&eng, "thr_evo_test", Some("mock-acp"), false)
            .await
            .unwrap();
        assert_eq!(res["ok"], true);
        assert_eq!(res["proposal"]["status"], "PENDING");
        assert_eq!(res["metrics"]["hook_failures"], 1);
        let prop_str = res["proposal"].to_string();
        assert!(!prop_str.contains("TOPSECRET_BOARD"), "PrivacyGate failed: {}", prop_str);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn score_probe_metrics_ignores_sub_5s_jitter_but_penalizes_real_latency_regression() {
        let base = ProbeMetrics {
            status: "WAITING_HUMAN".to_string(),
            succeeded_steps: 4,
            failed_steps: 0,
            waiting_human_steps: 1,
            total_steps: 6,
            duration_ms: 0,
            rule_hits: 0,
            artifact_count: 2,
            verifier_passed: None,
            verifier_summary: None,
        };
        let jittered = ProbeMetrics {
            duration_ms: 2_400,
            ..base.clone()
        };
        let regressed = ProbeMetrics {
            duration_ms: 35_000,
            ..base.clone()
        };
        assert_eq!(score_probe_metrics(&base), score_probe_metrics(&jittered));
        assert!(score_probe_metrics(&regressed) + 2.5 < score_probe_metrics(&base));
    }
}
