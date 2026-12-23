//! Bot Swarm & Self-Propagation / Recursion runtime kernel with Live Control Plane.
//!
//! Parity with `runtime/bot_swarm.py`:
//! - Lineage tracking (`lineage_path`, `depth`, `generation`, `dedup_key`)
//! - 5 hard safety guards before accepting any `spawn` / `recurse`
//! - Quota slicing from parent instance budget
//! - 3-scope live control (`instance` | `group` | `subtree`):
//!   `pause` | `resume` | `quarantine` | `unquarantine` | `prune` | `steer` | `hot_policy`

use crate::settings::utc_now_iso;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Instant;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResourceQuota {
    #[serde(default = "default_max_steps")]
    pub max_steps: i64,
    #[serde(default = "default_max_tokens")]
    pub max_tokens: i64,
    #[serde(default = "default_wall_clock_sec")]
    pub wall_clock_sec: i64,
}

fn default_max_steps() -> i64 {
    12
}
fn default_max_tokens() -> i64 {
    64_000
}
fn default_wall_clock_sec() -> i64 {
    300
}

impl Default for ResourceQuota {
    fn default() -> Self {
        Self {
            max_steps: 12,
            max_tokens: 64_000,
            wall_clock_sec: 300,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BotControlEnvelope {
    #[serde(default = "default_autonomy")]
    pub autonomy: String,
    #[serde(default = "default_max_depth")]
    pub max_depth: i64,
    #[serde(default = "default_max_fanout")]
    pub max_fanout: i64,
    #[serde(default = "default_max_concurrency")]
    pub max_concurrency: i64,
    #[serde(default = "default_run_max_instances")]
    pub run_max_instances: i64,
    #[serde(default = "default_true")]
    pub allow_spawn: bool,
    #[serde(default = "default_true")]
    pub allow_recurse: bool,
    #[serde(default)]
    pub quota: ResourceQuota,
}

fn default_autonomy() -> String {
    "bounded_auto".to_string()
}
fn default_max_depth() -> i64 {
    3
}
fn default_max_fanout() -> i64 {
    16
}
fn default_max_concurrency() -> i64 {
    8
}
fn default_run_max_instances() -> i64 {
    128
}
fn default_true() -> bool {
    true
}

impl Default for BotControlEnvelope {
    fn default() -> Self {
        Self {
            autonomy: default_autonomy(),
            max_depth: 3,
            max_fanout: 16,
            max_concurrency: 8,
            run_max_instances: 128,
            allow_spawn: true,
            allow_recurse: true,
            quota: ResourceQuota::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DirectiveMessage {
    pub id: String,
    pub text: String,
    #[serde(default = "default_priority")]
    pub priority: String,
    pub created_at: String,
}

fn default_priority() -> String {
    "normal".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpawnEnvelope {
    pub root_run_id: String,
    pub instance_id: String,
    pub parent_instance_id: Option<String>,
    pub group_id: Option<String>,
    pub blueprint_id: String,
    pub bot_type: String,
    pub mode: String,
    pub lineage_path: Vec<String>,
    pub depth: i64,
    pub generation: i64,
    pub dedup_key: String,
    pub budget_slice: ResourceQuota,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BotInstanceRecord {
    pub envelope: SpawnEnvelope,
    pub name: String,
    pub task: String,
    pub status: String,
    pub policy: BotControlEnvelope,
    pub effective_tools: Value,
    pub directives: Vec<DirectiveMessage>,
    pub children_ids: Vec<String>,
    pub result_summary: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SwarmRunState {
    pub run_id: String,
    pub canvas_mode: String,
    pub global_policy: BotControlEnvelope,
    pub group_policies: HashMap<String, BotControlEnvelope>,
    pub instances: HashMap<String, BotInstanceRecord>,
    pub blackboard: serde_json::Map<String, Value>,
    pub dedup_index: HashMap<String, String>,
    pub events: Vec<Value>,
    #[serde(skip, default = "Instant::now")]
    pub last_touched: Instant,
}

impl SwarmRunState {
    fn new(run_id: &str, canvas_mode: &str, global_policy: BotControlEnvelope) -> Self {
        Self {
            run_id: run_id.to_string(),
            canvas_mode: canvas_mode.to_string(),
            global_policy,
            group_policies: HashMap::new(),
            instances: HashMap::new(),
            blackboard: serde_json::Map::new(),
            dedup_index: HashMap::new(),
            events: Vec::new(),
            last_touched: Instant::now(),
        }
    }
}

#[derive(Debug, Default)]
pub struct SpawnParams {
    pub name: String,
    pub blueprint_id: String,
    pub bot_type: String,
    pub mode: String,
    pub task: String,
    pub parent_instance_id: Option<String>,
    pub group_id: Option<String>,
    pub dedup_key: String,
    pub effective_tools: Option<Value>,
    pub policy_override: Option<BotControlEnvelope>,
    pub budget_share_ratio: f64,
}

/// Thread-safe in-memory coordinator for Bot Swarm runs.
pub struct SwarmEngine {
    runs: Mutex<HashMap<String, SwarmRunState>>,
}

impl Default for SwarmEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl SwarmEngine {
    pub fn new() -> Self {
        Self {
            runs: Mutex::new(HashMap::new()),
        }
    }

    pub fn active_run_count(&self) -> usize {
        self.runs.lock().map(|g| g.len()).unwrap_or(0)
    }

    /// Evicts oldest in-memory Swarm run states when count exceeds `max_runs` to bound RAM usage.
    pub fn prune_stale_runs(&self, max_runs: usize) -> usize {
        let cap = max_runs.max(4);
        let Ok(mut g) = self.runs.lock() else {
            return 0;
        };
        if g.len() <= cap {
            return 0;
        }
        let mut order: Vec<(String, Instant)> = g
            .iter()
            .map(|(k, v)| (k.clone(), v.last_touched))
            .collect();
        order.sort_by_key(|(_, ts)| *ts);
        let remove_n = order.len().saturating_sub(cap);
        for (rid, _) in order.into_iter().take(remove_n) {
            g.remove(&rid);
        }
        remove_n
    }

    fn record_event(state: &mut SwarmRunState, kind: &str, mut payload: Value) {
        state.last_touched = Instant::now();
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("ts".to_string(), json!(utc_now_iso()));
            obj.insert("kind".to_string(), json!(kind));
        }
        state.events.push(payload);
        if state.events.len() > 200 {
            let drain = state.events.len() - 200;
            state.events.drain(0..drain);
        }
    }

    fn resolve_scope_ids(state: &SwarmRunState, scope: &str, target_id: &str) -> Vec<String> {
        match scope {
            "instance" => {
                if state.instances.contains_key(target_id) {
                    vec![target_id.to_string()]
                } else {
                    Vec::new()
                }
            }
            "group" => state
                .instances
                .iter()
                .filter(|(_, rec)| rec.envelope.group_id.as_deref() == Some(target_id))
                .map(|(iid, _)| iid.clone())
                .collect(),
            "subtree" => {
                if !state.instances.contains_key(target_id) {
                    return Vec::new();
                }
                let mut out = Vec::new();
                let mut stack = vec![target_id.to_string()];
                let mut seen = HashSet::new();
                while let Some(cur) = stack.pop() {
                    if !seen.insert(cur.clone()) {
                        continue;
                    }
                    if let Some(rec) = state.instances.get(&cur) {
                        out.push(cur);
                        for ch in &rec.children_ids {
                            stack.push(ch.clone());
                        }
                    }
                }
                out
            }
            _ => Vec::new(),
        }
    }

    fn merge_policy(base: &BotControlEnvelope, patch: &Value) -> BotControlEnvelope {
        let mut merged = serde_json::to_value(base).unwrap_or_else(|_| json!({}));
        if let (Some(bm), Some(pm)) = (merged.as_object_mut(), patch.as_object()) {
            for (k, v) in pm {
                if k == "quota" {
                    if let (Some(qb), Some(qp)) = (
                        bm.get_mut("quota").and_then(|x| x.as_object_mut()),
                        v.as_object(),
                    ) {
                        for (qk, qv) in qp {
                            qb.insert(qk.clone(), qv.clone());
                        }
                        continue;
                    }
                }
                bm.insert(k.clone(), v.clone());
            }
        }
        serde_json::from_value(merged).unwrap_or_else(|_| base.clone())
    }

    pub fn ensure_run(
        &self,
        run_id: &str,
        canvas_mode: &str,
        global_policy: Option<BotControlEnvelope>,
    ) {
        let mut guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        guard.entry(run_id.to_string()).or_insert_with(|| {
            SwarmRunState::new(run_id, canvas_mode, global_policy.unwrap_or_default())
        });
    }

    pub fn set_group_policy(&self, run_id: &str, group_id: &str, policy: BotControlEnvelope) {
        let mut guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        let state = guard
            .entry(run_id.to_string())
            .or_insert_with(|| SwarmRunState::new(run_id, "bot_swarm", BotControlEnvelope::default()));
        state.group_policies.insert(group_id.to_string(), policy);
    }

    pub fn update_blackboard(&self, run_id: &str, key: &str, value: Value) {
        let mut guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        let state = guard
            .entry(run_id.to_string())
            .or_insert_with(|| SwarmRunState::new(run_id, "bot_swarm", BotControlEnvelope::default()));
        state.blackboard.insert(key.to_string(), value);
    }

    pub fn set_instance_result(&self, run_id: &str, instance_id: &str, status: &str, summary: &str) {
        let mut guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(state) = guard.get_mut(run_id) {
            if let Some(rec) = state.instances.get_mut(instance_id) {
                rec.status = status.to_string();
                rec.result_summary = summary.to_string();
                rec.updated_at = utc_now_iso();
            }
        }
    }

    /// Validates all 5 hard safety invariants, slices parent quota, and registers the new Bot instance.
    pub fn spawn_bot(
        &self,
        run_id: &str,
        params: SpawnParams,
    ) -> (bool, String, Option<BotInstanceRecord>) {
        let mut guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        let state = guard
            .entry(run_id.to_string())
            .or_insert_with(|| SwarmRunState::new(run_id, "bot_swarm", BotControlEnvelope::default()));

        let mode = if params.mode.trim().is_empty() {
            "spawn"
        } else {
            params.mode.trim()
        };
        let bot_type = if params.bot_type.trim().is_empty() {
            "worker"
        } else {
            params.bot_type.trim()
        };
        let parent_id_opt = params
            .parent_instance_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);

        let parent_snapshot = if let Some(ref pid) = parent_id_opt {
            let Some(p) = state.instances.get(pid) else {
                return (false, format!("父实例不存在：{}", pid), None);
            };
            if matches!(p.status.as_str(), "paused" | "quarantined" | "pruned") {
                return (
                    false,
                    format!("父实例处于 {} 状态，已拦截 {}", p.status, mode),
                    None,
                );
            }
            Some(p.clone())
        } else {
            None
        };

        let eff_policy = params.policy_override.unwrap_or_else(|| {
            parent_snapshot
                .as_ref()
                .map(|p| p.policy.clone())
                .unwrap_or_else(|| state.global_policy.clone())
        });
        let group_policy = params
            .group_id
            .as_deref()
            .and_then(|gid| state.group_policies.get(gid))
            .cloned();

        if mode == "recurse" && !eff_policy.allow_recurse {
            return (
                false,
                "当前策略禁止 Bot 递归 (allow_recurse=false)".to_string(),
                None,
            );
        }
        if mode == "spawn" && !eff_policy.allow_spawn {
            return (
                false,
                "当前策略禁止 Bot 自蔓延 (allow_spawn=false)".to_string(),
                None,
            );
        }

        // Guard 1: Depth
        let next_depth = parent_snapshot
            .as_ref()
            .map(|p| p.envelope.depth + 1)
            .unwrap_or(0);
        let max_depth = eff_policy
            .max_depth
            .min(group_policy.as_ref().map(|gp| gp.max_depth).unwrap_or(eff_policy.max_depth))
            .min(state.global_policy.max_depth);
        if parent_snapshot.is_some() && next_depth > max_depth {
            return (
                false,
                format!("超过最大递归/蔓延深度 ({} > {})", next_depth, max_depth),
                None,
            );
        }

        // Guard 2: Fanout
        if let Some(ref p) = parent_snapshot {
            if (p.children_ids.len() as i64) >= eff_policy.max_fanout {
                return (
                    false,
                    format!(
                        "父实例扇出已达上限 ({}/{})",
                        p.children_ids.len(),
                        eff_policy.max_fanout
                    ),
                    None,
                );
            }
        }

        // Guard 3: Group concurrency
        if let (Some(gid), Some(gp)) = (params.group_id.as_deref(), group_policy.as_ref()) {
            let active_in_group = state
                .instances
                .values()
                .filter(|rec| {
                    rec.envelope.group_id.as_deref() == Some(gid)
                        && matches!(rec.status.as_str(), "queued" | "running")
                })
                .count() as i64;
            if active_in_group >= gp.max_concurrency {
                return (
                    false,
                    format!(
                        "分组 {} 并发已达上限 ({}/{})",
                        gid, active_in_group, gp.max_concurrency
                    ),
                    None,
                );
            }
        }

        // Guard 4: Total run instances
        if (state.instances.len() as i64) >= state.global_policy.run_max_instances {
            return (
                false,
                format!(
                    "全局实例数已达上限 ({}/{})",
                    state.instances.len(),
                    state.global_policy.run_max_instances
                ),
                None,
            );
        }

        // Guard 5: Dedup & cycle prevention
        let dedup_key = params.dedup_key.trim().to_string();
        if !dedup_key.is_empty() {
            if let Some(existing_id) = state.dedup_index.get(&dedup_key) {
                if let Some(existing) = state.instances.get(existing_id) {
                    return (
                        false,
                        format!("命中幂等去重键 {}（已有实例 {}）", dedup_key, existing_id),
                        Some(existing.clone()),
                    );
                }
            }
        }

        let instance_id = format!("bot_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let mut lineage_path = parent_snapshot
            .as_ref()
            .map(|p| p.envelope.lineage_path.clone())
            .unwrap_or_default();
        lineage_path.push(instance_id.clone());
        let generation = parent_snapshot
            .as_ref()
            .map(|p| p.envelope.generation + if mode == "spawn" { 1 } else { 0 })
            .unwrap_or(0);

        let budget_slice = if let Some(ref p) = parent_snapshot {
            let raw_ratio = if params.budget_share_ratio <= 0.0 {
                0.5
            } else {
                params.budget_share_ratio
            };
            let ratio = raw_ratio.clamp(0.1, 0.9);
            let pq = &p.envelope.budget_slice;
            ResourceQuota {
                max_steps: ((pq.max_steps as f64) * ratio).floor().max(1.0) as i64,
                max_tokens: ((pq.max_tokens as f64) * ratio).floor().max(1000.0) as i64,
                wall_clock_sec: ((pq.wall_clock_sec as f64) * ratio).floor().max(15.0) as i64,
            }
        } else {
            eff_policy.quota.clone()
        };

        let resolved_group_id = params
            .group_id
            .filter(|g| !g.trim().is_empty())
            .or_else(|| parent_snapshot.as_ref().and_then(|p| p.envelope.group_id.clone()));

        let now_iso = utc_now_iso();
        let record = BotInstanceRecord {
            envelope: SpawnEnvelope {
                root_run_id: run_id.to_string(),
                instance_id: instance_id.clone(),
                parent_instance_id: parent_id_opt.clone(),
                group_id: resolved_group_id.clone(),
                blueprint_id: params.blueprint_id,
                bot_type: bot_type.to_string(),
                mode: mode.to_string(),
                lineage_path,
                depth: next_depth,
                generation,
                dedup_key: dedup_key.clone(),
                budget_slice,
            },
            name: params.name,
            task: params.task,
            status: "running".to_string(),
            policy: eff_policy,
            effective_tools: params
                .effective_tools
                .unwrap_or_else(|| json!({ "source_packs": [], "mcp_servers": [], "skills": [], "actions": [], "deny_actions": [] })),
            directives: Vec::new(),
            children_ids: Vec::new(),
            result_summary: String::new(),
            created_at: now_iso.clone(),
            updated_at: now_iso.clone(),
        };

        state.instances.insert(instance_id.clone(), record.clone());
        if !dedup_key.is_empty() {
            state.dedup_index.insert(dedup_key, instance_id.clone());
        }
        if let Some(pid) = parent_id_opt {
            if let Some(parent_mut) = state.instances.get_mut(&pid) {
                parent_mut.children_ids.push(instance_id.clone());
                parent_mut.updated_at = now_iso;
            }
        }

        Self::record_event(
            state,
            "spawned",
            json!({
                "instance_id": instance_id,
                "parent_instance_id": record.envelope.parent_instance_id,
                "group_id": resolved_group_id,
                "mode": mode,
                "depth": next_depth,
            }),
        );
        (true, "ok".to_string(), Some(record))
    }

    /// Applies live external control over `instance`, `group`, or `subtree`.
    #[allow(clippy::too_many_arguments)]
    pub fn apply_control(
        &self,
        run_id: &str,
        scope: &str,
        target_id: &str,
        action: &str,
        directive_text: &str,
        priority: &str,
        policy_patch: Option<&Value>,
    ) -> Value {
        let mut guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        let state = guard
            .entry(run_id.to_string())
            .or_insert_with(|| SwarmRunState::new(run_id, "bot_swarm", BotControlEnvelope::default()));

        if action == "hot_policy" && scope == "group" {
            if let Some(patch) = policy_patch {
                let cur = state.group_policies.get(target_id).cloned().unwrap_or_default();
                state
                    .group_policies
                    .insert(target_id.to_string(), Self::merge_policy(&cur, patch));
            }
        }

        let ids = Self::resolve_scope_ids(state, scope, target_id);
        let mut affected = Vec::new();
        let now_iso = utc_now_iso();
        let dir_trim = directive_text.trim();
        let prio = if priority.trim().is_empty() {
            "normal"
        } else {
            priority.trim()
        };

        for iid in ids {
            if let Some(rec) = state.instances.get_mut(&iid) {
                match action {
                    "pause" => {
                        if matches!(rec.status.as_str(), "queued" | "running") {
                            rec.status = "paused".to_string();
                        }
                    }
                    "resume" => {
                        if rec.status == "paused" {
                            rec.status = "running".to_string();
                        }
                    }
                    "quarantine" => {
                        rec.status = "quarantined".to_string();
                        rec.policy.allow_spawn = false;
                        rec.policy.allow_recurse = false;
                    }
                    "unquarantine" => {
                        if rec.status == "quarantined" {
                            rec.status = "running".to_string();
                            rec.policy.allow_spawn = true;
                            rec.policy.allow_recurse = true;
                        }
                    }
                    "prune" => {
                        rec.status = "pruned".to_string();
                        rec.policy.allow_spawn = false;
                        rec.policy.allow_recurse = false;
                    }
                    "steer" if !dir_trim.is_empty() => {
                        rec.directives.push(DirectiveMessage {
                            id: uuid::Uuid::new_v4().simple().to_string()[..10].to_string(),
                            text: dir_trim.to_string(),
                            priority: prio.to_string(),
                            created_at: now_iso.clone(),
                        });
                    }
                    "hot_policy" => {
                        if let Some(patch) = policy_patch {
                            rec.policy = Self::merge_policy(&rec.policy, patch);
                        }
                    }
                    _ => {}
                }
                rec.updated_at = now_iso.clone();
                affected.push(iid);
            }
        }

        Self::record_event(
            state,
            &format!("control:{}", action),
            json!({
                "scope": scope,
                "target_id": target_id,
                "affected": affected,
            }),
        );
        json!({
            "ok": true,
            "action": action,
            "scope": scope,
            "target_id": target_id,
            "affected_count": affected.len(),
            "affected_ids": affected,
        })
    }

    pub fn snapshot(&self, run_id: &str) -> Value {
        let mut guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        let state = guard
            .entry(run_id.to_string())
            .or_insert_with(|| SwarmRunState::new(run_id, "bot_swarm", BotControlEnvelope::default()));
        serde_json::to_value(state).unwrap_or_else(|_| json!({ "run_id": run_id }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn swarm_enforces_all_five_guards_quota_slicing_and_three_scope_controls() {
        let engine = SwarmEngine::new();
        engine.ensure_run(
            "r_swarm",
            "bot_swarm",
            Some(BotControlEnvelope {
                max_depth: 2,
                max_fanout: 2,
                run_max_instances: 4,
                ..Default::default()
            }),
        );
        engine.set_group_policy(
            "r_swarm",
            "g1",
            BotControlEnvelope {
                max_depth: 2,
                max_fanout: 2,
                max_concurrency: 2,
                ..Default::default()
            },
        );

        let (ok, _, root) = engine.spawn_bot(
            "r_swarm",
            SpawnParams {
                name: "Lead".into(),
                blueprint_id: "bp_lead".into(),
                bot_type: "lead".into(),
                mode: "seed".into(),
                group_id: Some("g1".into()),
                dedup_key: "k_root".into(),
                budget_share_ratio: 0.5,
                ..Default::default()
            },
        );
        assert!(ok);
        let root = root.unwrap();
        assert_eq!(root.envelope.depth, 0);

        // Dedup guard
        let (ok_dup, reason_dup, _) = engine.spawn_bot(
            "r_swarm",
            SpawnParams {
                name: "LeadDup".into(),
                blueprint_id: "bp_lead".into(),
                mode: "spawn".into(),
                dedup_key: "k_root".into(),
                ..Default::default()
            },
        );
        assert!(!ok_dup);
        assert!(reason_dup.contains("去重"));

        // Child 1 with quota slicing
        let (ok1, _, c1) = engine.spawn_bot(
            "r_swarm",
            SpawnParams {
                name: "Worker1".into(),
                blueprint_id: "bp_w".into(),
                mode: "spawn".into(),
                parent_instance_id: Some(root.envelope.instance_id.clone()),
                group_id: Some("g1".into()),
                budget_share_ratio: 0.5,
                ..Default::default()
            },
        );
        assert!(ok1);
        let c1 = c1.unwrap();
        assert_eq!(c1.envelope.depth, 1);
        assert_eq!(c1.envelope.budget_slice.max_steps, 6);

        // Group concurrency guard (g1 now has 2 running: Lead + Worker1)
        let (ok_gc, reason_gc, _) = engine.spawn_bot(
            "r_swarm",
            SpawnParams {
                name: "Worker2".into(),
                blueprint_id: "bp_w".into(),
                mode: "spawn".into(),
                parent_instance_id: Some(root.envelope.instance_id.clone()),
                group_id: Some("g1".into()),
                ..Default::default()
            },
        );
        assert!(!ok_gc);
        assert!(reason_gc.contains("并发"));

        // Child 2 in g2 -> hits fanout after this
        let (ok2, _, c2) = engine.spawn_bot(
            "r_swarm",
            SpawnParams {
                name: "WorkerG2".into(),
                blueprint_id: "bp_w".into(),
                mode: "spawn".into(),
                parent_instance_id: Some(root.envelope.instance_id.clone()),
                group_id: Some("g2".into()),
                ..Default::default()
            },
        );
        assert!(ok2);
        let c2 = c2.unwrap();

        // Fanout guard (root already has 2 children)
        let (ok_fo, reason_fo, _) = engine.spawn_bot(
            "r_swarm",
            SpawnParams {
                name: "Worker3".into(),
                blueprint_id: "bp_w".into(),
                mode: "spawn".into(),
                parent_instance_id: Some(root.envelope.instance_id.clone()),
                group_id: Some("g3".into()),
                ..Default::default()
            },
        );
        assert!(!ok_fo);
        assert!(reason_fo.contains("扇出"));

        // Depth 2 OK, Depth 3 blocked
        let (ok_d2, _, d2) = engine.spawn_bot(
            "r_swarm",
            SpawnParams {
                name: "Grandchild".into(),
                blueprint_id: "bp_w".into(),
                mode: "recurse".into(),
                parent_instance_id: Some(c2.envelope.instance_id.clone()),
                group_id: Some("g2".into()),
                ..Default::default()
            },
        );
        assert!(ok_d2);
        let d2 = d2.unwrap();
        assert_eq!(d2.envelope.depth, 2);

        // Total run instances guard (now 4/4)
        let (ok_tot, reason_tot, _) = engine.spawn_bot(
            "r_swarm",
            SpawnParams {
                name: "Overflow".into(),
                blueprint_id: "bp_w".into(),
                mode: "spawn".into(),
                parent_instance_id: Some(c1.envelope.instance_id.clone()),
                group_id: Some("g3".into()),
                ..Default::default()
            },
        );
        assert!(!ok_tot);
        assert!(reason_tot.contains("全局实例数"));

        // Subtree control: quarantine c2 -> blocks d2 too
        let res = engine.apply_control(
            "r_swarm",
            "subtree",
            &c2.envelope.instance_id,
            "quarantine",
            "",
            "normal",
            None,
        );
        assert_eq!(res["affected_count"].as_i64(), Some(2));
        let snap = engine.snapshot("r_swarm");
        assert_eq!(
            snap["instances"][&d2.envelope.instance_id]["status"].as_str(),
            Some("quarantined")
        );

        // Group steer + instance pause/resume + prune
        let steer = engine.apply_control("r_swarm", "group", "g1", "steer", "check logs", "urgent", None);
        assert_eq!(steer["affected_count"].as_i64(), Some(2));
        let pause = engine.apply_control("r_swarm", "instance", &c1.envelope.instance_id, "pause", "", "normal", None);
        assert_eq!(pause["affected_count"].as_i64(), Some(1));
        let resume = engine.apply_control("r_swarm", "instance", &c1.envelope.instance_id, "resume", "", "normal", None);
        assert_eq!(resume["affected_count"].as_i64(), Some(1));
        let hot = engine.apply_control(
            "r_swarm",
            "group",
            "g2",
            "hot_policy",
            "",
            "normal",
            Some(&json!({ "max_concurrency": 6 })),
        );
        assert_eq!(hot["ok"].as_bool(), Some(true));
        let prune = engine.apply_control("r_swarm", "subtree", &c2.envelope.instance_id, "prune", "", "normal", None);
        assert_eq!(prune["affected_count"].as_i64(), Some(2));
    }
}
