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
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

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
pub struct SwarmBoardPolicy {
    #[serde(default = "default_board_max_members")]
    pub max_members: usize,
    #[serde(default = "default_board_max_wakeups_total")]
    pub max_wakeups_total: u32,
    #[serde(default = "default_board_max_wakeups_per_member")]
    pub max_wakeups_per_member: u32,
    #[serde(default = "default_board_max_ping_pong_pair")]
    pub max_ping_pong_pair: u32,
    #[serde(default = "default_board_wall_clock_sec")]
    pub wall_clock_sec: u64,
    #[serde(default = "default_true")]
    pub auto_worktree_for_writers: bool,
    #[serde(default = "default_true")]
    pub allow_peer_mentions: bool,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

fn default_board_max_members() -> usize {
    6
}
fn default_board_max_wakeups_total() -> u32 {
    24
}
fn default_board_max_wakeups_per_member() -> u32 {
    6
}
fn default_board_max_ping_pong_pair() -> u32 {
    3
}
fn default_board_wall_clock_sec() -> u64 {
    600
}

impl Default for SwarmBoardPolicy {
    fn default() -> Self {
        Self {
            max_members: default_board_max_members(),
            max_wakeups_total: default_board_max_wakeups_total(),
            max_wakeups_per_member: default_board_max_wakeups_per_member(),
            max_ping_pong_pair: default_board_max_ping_pong_pair(),
            wall_clock_sec: default_board_wall_clock_sec(),
            auto_worktree_for_writers: true,
            allow_peer_mentions: true,
            extra: BTreeMap::new(),
        }
    }
}

impl SwarmBoardPolicy {
    pub fn sanitized(mut self) -> Self {
        self.max_members = self.max_members.clamp(1, 16);
        self.max_wakeups_total = self.max_wakeups_total.clamp(1, 128);
        self.max_wakeups_per_member = self.max_wakeups_per_member.clamp(1, 32);
        self.max_ping_pong_pair = self.max_ping_pong_pair.clamp(1, 12);
        self.wall_clock_sec = self.wall_clock_sec.clamp(30, 3600);
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BoardMessage {
    pub seq: u64,
    pub msg_id: String,
    pub author: String,
    #[serde(default = "default_board_msg_kind")]
    pub kind: String,
    #[serde(default)]
    pub mentions: Vec<String>,
    pub body: String,
    #[serde(default)]
    pub artifacts: Vec<String>,
    pub created_at: String,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

fn default_board_msg_kind() -> String {
    "update".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SwarmMemberRecord {
    pub member_name: String,
    #[serde(default)]
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default)]
    pub provider_id: String,
    #[serde(default)]
    pub model: String,
    #[serde(default = "default_triage")]
    pub supervision_mode: String,
    #[serde(default = "default_auto_wf_read")]
    pub permission_policy: String,
    #[serde(default)]
    pub sub_session_id: String,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub worktree_branch: Option<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub assigned_task: String,
    #[serde(default = "default_member_state")]
    pub state: String,
    #[serde(default)]
    pub wakeup_count: u32,
    #[serde(default)]
    pub last_read_seq: u64,
    #[serde(default)]
    pub last_summary: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

fn default_triage() -> String {
    "triage".to_string()
}
fn default_auto_wf_read() -> String {
    "auto_wf_read".to_string()
}
fn default_member_state() -> String {
    "waiting".to_string()
}

#[derive(Debug, Clone)]
pub struct BoardPostResult {
    pub message: BoardMessage,
    pub wake_targets: Vec<SwarmMemberRecord>,
    pub blocked_mentions: Vec<Value>,
    pub fuse_escalated: bool,
    pub escalation_message: Option<BoardMessage>,
    pub parent_session_id: Option<String>,
    pub mentions_coordinator: bool,
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn normalize_member_handle(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .trim_start_matches('@')
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('_').to_string();
    trimmed.chars().take(32).collect()
}

pub fn sanitize_board_scope_id(scope_id: &str) -> String {
    let cleaned: String = scope_id
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let s = cleaned.trim_matches('_');
    if s.is_empty() {
        "board_default".to_string()
    } else {
        s.chars().take(96).collect()
    }
}

pub fn parse_board_mentions(
    body: &str,
    explicit: &[String],
    valid_members: &HashSet<String>,
) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let mut push_if_valid = |raw: &str| {
        let norm = normalize_member_handle(raw);
        if norm.is_empty() {
            return;
        }
        if (norm == "coordinator" || norm == "all" || valid_members.contains(&norm))
            && seen.insert(norm.clone())
        {
            out.push(norm);
        }
    };

    for m in explicit {
        push_if_valid(m);
    }

    let chars: Vec<char> = body.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '@' {
            let prev_ok = i == 0
                || !(chars[i - 1].is_ascii_alphanumeric()
                    || chars[i - 1] == '_'
                    || chars[i - 1] == '.');
            if prev_ok {
                let mut j = i + 1;
                let mut token = String::new();
                while j < chars.len()
                    && token.len() < 32
                    && (chars[j].is_ascii_alphanumeric() || chars[j] == '_' || chars[j] == '-')
                {
                    token.push(chars[j]);
                    j += 1;
                }
                if !token.is_empty() {
                    push_if_valid(&token);
                }
                i = j;
                continue;
            }
        }
        i += 1;
    }

    out
}

fn unordered_pair_key(a: &str, b: &str) -> String {
    if a <= b {
        format!("{}<->{}", a, b)
    } else {
        format!("{}<->{}", b, a)
    }
}

fn board_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("runs").join("swarm_boards")
}

fn board_jsonl_path(data_dir: &Path, scope_id: &str) -> PathBuf {
    board_dir(data_dir).join(format!("{}.jsonl", sanitize_board_scope_id(scope_id)))
}

fn board_state_path(data_dir: &Path, scope_id: &str) -> PathBuf {
    board_dir(data_dir).join(format!("{}.state.json", sanitize_board_scope_id(scope_id)))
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
    #[serde(default)]
    pub board_policy: SwarmBoardPolicy,
    #[serde(default)]
    pub board_messages: Vec<BoardMessage>,
    #[serde(default)]
    pub members: HashMap<String, SwarmMemberRecord>,
    #[serde(default)]
    pub board_seq: u64,
    #[serde(default)]
    pub wakeups_used: u32,
    #[serde(default)]
    pub pair_counts: HashMap<String, u32>,
    #[serde(default)]
    pub board_started_ms: i64,
    #[serde(default)]
    pub board_closed: bool,
    #[serde(default)]
    pub board_title: String,
    #[serde(default)]
    pub parent_session_id: Option<String>,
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
            board_policy: SwarmBoardPolicy::default(),
            board_messages: Vec::new(),
            members: HashMap::new(),
            board_seq: 0,
            wakeups_used: 0,
            pair_counts: HashMap::new(),
            board_started_ms: now_epoch_ms(),
            board_closed: false,
            board_title: String::new(),
            parent_session_id: None,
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

    // =========================================================================
    // Heterogeneous Swarm Board (Shared Message Board + @mention Wake-up Engine)
    // =========================================================================

    fn persist_board_state_locked(state: &SwarmRunState, data_dir: &Path) {
        let dir = board_dir(data_dir);
        let _ = fs::create_dir_all(&dir);
        let path = board_state_path(data_dir, &state.run_id);
        if let Ok(text) = serde_json::to_string_pretty(state) {
            let _ = fs::write(path, text);
        }
    }

    fn append_board_jsonl(scope_id: &str, msg: &BoardMessage, data_dir: &Path) {
        let dir = board_dir(data_dir);
        let _ = fs::create_dir_all(&dir);
        let path = board_jsonl_path(data_dir, scope_id);
        if let Ok(line) = serde_json::to_string(msg) {
            if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
                let _ = writeln!(f, "{}", line);
            }
        }
    }

    fn hydrate_board_from_disk_locked(
        guard: &mut HashMap<String, SwarmRunState>,
        scope_id: &str,
        data_dir: &Path,
    ) {
        if guard.contains_key(scope_id) {
            return;
        }
        let state_file = board_state_path(data_dir, scope_id);
        let mut loaded: Option<SwarmRunState> = fs::read_to_string(&state_file)
            .ok()
            .and_then(|s| serde_json::from_str::<SwarmRunState>(&s).ok());

        let jsonl_file = board_jsonl_path(data_dir, scope_id);
        if let Ok(raw_lines) = fs::read_to_string(&jsonl_file) {
            let state = loaded.get_or_insert_with(|| {
                SwarmRunState::new(scope_id, "swarm_board", BotControlEnvelope::default())
            });
            let mut max_seq = state.board_seq;
            let existing_seqs: HashSet<u64> = state.board_messages.iter().map(|m| m.seq).collect();
            for line in raw_lines.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Ok(msg) = serde_json::from_str::<BoardMessage>(trimmed) {
                    max_seq = max_seq.max(msg.seq);
                    if !existing_seqs.contains(&msg.seq) {
                        state.board_messages.push(msg);
                    }
                }
            }
            state.board_messages.sort_by_key(|m| m.seq);
            state.board_seq = max_seq;
        }

        if let Some(mut st) = loaded {
            st.run_id = scope_id.to_string();
            st.last_touched = Instant::now();
            guard.insert(scope_id.to_string(), st);
        }
    }

    fn serialize_board_view(state: &SwarmRunState, since_seq: u64, limit: usize) -> Value {
        let mut members: Vec<&SwarmMemberRecord> = state.members.values().collect();
        members.sort_by(|a, b| a.member_name.cmp(&b.member_name));
        let filtered: Vec<&BoardMessage> = state
            .board_messages
            .iter()
            .filter(|m| m.seq > since_seq)
            .collect();
        let eff_limit = limit.clamp(1, 500);
        let messages: Vec<&BoardMessage> = if filtered.len() > eff_limit {
            filtered[filtered.len() - eff_limit..].to_vec()
        } else {
            filtered
        };
        let elapsed_sec = if state.board_started_ms > 0 {
            ((now_epoch_ms() - state.board_started_ms).max(0) / 1000) as u64
        } else {
            0
        };
        json!({
            "ok": true,
            "scope_id": state.run_id,
            "title": state.board_title,
            "parent_session_id": state.parent_session_id,
            "canvas_mode": state.canvas_mode,
            "closed": state.board_closed,
            "board_seq": state.board_seq,
            "wakeups_used": state.wakeups_used,
            "elapsed_sec": elapsed_sec,
            "policy": state.board_policy,
            "pair_counts": state.pair_counts,
            "members": members,
            "messages": messages,
            "total_messages": state.board_messages.len(),
        })
    }

    pub fn init_board(
        &self,
        scope_id: &str,
        title: &str,
        parent_session_id: Option<&str>,
        policy: Option<SwarmBoardPolicy>,
        data_dir: Option<&Path>,
    ) -> Value {
        let mut guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(dir) = data_dir {
            Self::hydrate_board_from_disk_locked(&mut guard, scope_id, dir);
        }
        let state = guard
            .entry(scope_id.to_string())
            .or_insert_with(|| SwarmRunState::new(scope_id, "swarm_board", BotControlEnvelope::default()));
        state.canvas_mode = "swarm_board".to_string();
        state.board_closed = false;
        if state.board_started_ms <= 0 {
            state.board_started_ms = now_epoch_ms();
        }
        if !title.trim().is_empty() {
            state.board_title = title.trim().to_string();
        }
        if let Some(psid) = parent_session_id.map(str::trim).filter(|s| !s.is_empty()) {
            state.parent_session_id = Some(psid.to_string());
        }
        if let Some(pol) = policy {
            state.board_policy = pol.sanitized();
        }
        state.last_touched = Instant::now();
        if let Some(dir) = data_dir {
            Self::persist_board_state_locked(state, dir);
        }
        Self::serialize_board_view(state, 0, 200)
    }

    /// Removes an aborted board (e.g. when spawning members fails partway through) from
    /// memory and cleans up its on-disk files so no orphan empty board remains.
    pub fn abort_board(&self, scope_id: &str, data_dir: Option<&Path>) {
        let mut guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(scope_id);
        drop(guard);
        if let Some(dir) = data_dir {
            let _ = fs::remove_file(board_state_path(dir, scope_id));
            let _ = fs::remove_file(board_jsonl_path(dir, scope_id));
        }
    }

    pub fn register_board_member(
        &self,
        scope_id: &str,
        mut member: SwarmMemberRecord,
        data_dir: Option<&Path>,
    ) -> Result<SwarmMemberRecord, String> {
        let handle = normalize_member_handle(&member.member_name);
        if handle.is_empty() || handle == "coordinator" || handle == "human" || handle == "system" || handle == "all" {
            return Err(format!("非法蜂群成员名称：'{}'", member.member_name));
        }
        member.member_name = handle.clone();
        let now_iso = utc_now_iso();
        if member.created_at.is_empty() {
            member.created_at = now_iso.clone();
        }
        member.updated_at = now_iso;

        let mut guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(dir) = data_dir {
            Self::hydrate_board_from_disk_locked(&mut guard, scope_id, dir);
        }
        let state = guard
            .entry(scope_id.to_string())
            .or_insert_with(|| SwarmRunState::new(scope_id, "swarm_board", BotControlEnvelope::default()));
        if state.board_closed {
            return Err("蜂群留言板已关闭，无法添加新成员".to_string());
        }
        if !state.members.contains_key(&handle) && state.members.len() >= state.board_policy.max_members {
            return Err(format!(
                "蜂群成员数已达上限 ({}/{})",
                state.members.len(),
                state.board_policy.max_members
            ));
        }
        state.members.insert(handle, member.clone());
        state.last_touched = Instant::now();
        Self::record_event(
            state,
            "board_member_registered",
            json!({
                "member_name": member.member_name,
                "role": member.role,
                "group": member.group,
                "provider_id": member.provider_id,
                "supervision_mode": member.supervision_mode,
                "worktree_branch": member.worktree_branch,
            }),
        );
        if let Some(dir) = data_dir {
            Self::persist_board_state_locked(state, dir);
        }
        Ok(member)
    }

    pub fn update_member_state(
        &self,
        scope_id: &str,
        member_name: &str,
        new_state: &str,
        summary: Option<&str>,
        last_read_seq: Option<u64>,
        data_dir: Option<&Path>,
    ) -> Option<SwarmMemberRecord> {
        let handle = normalize_member_handle(member_name);
        let mut guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(dir) = data_dir {
            Self::hydrate_board_from_disk_locked(&mut guard, scope_id, dir);
        }
        let state = guard.get_mut(scope_id)?;
        let updated = {
            let rec = state.members.get_mut(&handle)?;
            // Do not overwrite terminal/isolated/paused control states with normal working/waiting transitions
            if matches!(
                rec.state.as_str(),
                "paused" | "quarantined" | "pruned" | "done"
            ) && matches!(new_state, "working" | "waiting")
            {
                return Some(rec.clone());
            }
            rec.state = new_state.to_string();
            if let Some(sum) = summary {
                rec.last_summary = sum.chars().take(400).collect();
            }
            if let Some(seq) = last_read_seq {
                rec.last_read_seq = rec.last_read_seq.max(seq);
            }
            rec.updated_at = utc_now_iso();
            rec.clone()
        };
        state.last_touched = Instant::now();
        if let Some(dir) = data_dir {
            Self::persist_board_state_locked(state, dir);
        }
        Some(updated)
    }

    pub fn current_board_seq(&self, scope_id: &str) -> u64 {
        let guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(scope_id).map(|s| s.board_seq).unwrap_or(0)
    }

    pub fn has_member_posted_since(&self, scope_id: &str, member_name: &str, since_seq: u64) -> bool {
        let handle = normalize_member_handle(member_name);
        let guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        let Some(state) = guard.get(scope_id) else {
            return false;
        };
        state
            .board_messages
            .iter()
            .any(|m| m.seq > since_seq && m.author == handle)
    }

    pub fn get_board_member(&self, scope_id: &str, member_name: &str) -> Option<SwarmMemberRecord> {
        let handle = normalize_member_handle(member_name);
        let guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(scope_id)?.members.get(&handle).cloned()
    }

    pub fn get_board_parent_session_id(&self, scope_id: &str) -> Option<String> {
        let guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(scope_id)?.parent_session_id.clone()
    }

    pub fn get_board_policy(&self, scope_id: &str) -> SwarmBoardPolicy {
        let guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .get(scope_id)
            .map(|s| s.board_policy.clone())
            .unwrap_or_default()
    }

    pub fn get_unread_messages_for_member(
        &self,
        scope_id: &str,
        member_name: &str,
        limit: usize,
    ) -> Vec<BoardMessage> {
        let handle = normalize_member_handle(member_name);
        let guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        let Some(state) = guard.get(scope_id) else {
            return Vec::new();
        };
        let last_seq = state
            .members
            .get(&handle)
            .map(|m| m.last_read_seq)
            .unwrap_or(0);
        let msgs: Vec<BoardMessage> = state
            .board_messages
            .iter()
            .filter(|m| m.seq > last_seq)
            .cloned()
            .collect();
        let cap = limit.clamp(1, 50);
        if msgs.len() > cap {
            msgs[msgs.len() - cap..].to_vec()
        } else {
            msgs
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn post_board_message(
        &self,
        scope_id: &str,
        author: &str,
        kind: &str,
        body: &str,
        explicit_mentions: &[String],
        artifacts: &[String],
        data_dir: Option<&Path>,
    ) -> Result<BoardPostResult, String> {
        let clean_body = body.trim();
        if clean_body.is_empty() {
            return Err("留言内容不能为空".to_string());
        }
        let author_norm = {
            let raw = normalize_member_handle(author);
            if raw.is_empty() {
                "coordinator".to_string()
            } else {
                raw
            }
        };
        let is_human = author_norm == "human";
        let is_coordinator = author_norm == "coordinator" || author_norm == "system";
        let clean_kind = match kind.trim().to_ascii_lowercase().as_str() {
            "brief" | "update" | "handoff" | "verdict" | "human" | "system" => {
                kind.trim().to_ascii_lowercase()
            }
            _ => {
                if is_human {
                    "human".to_string()
                } else {
                    "update".to_string()
                }
            }
        };

        let mut guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(dir) = data_dir {
            Self::hydrate_board_from_disk_locked(&mut guard, scope_id, dir);
        }
        let state = guard
            .entry(scope_id.to_string())
            .or_insert_with(|| SwarmRunState::new(scope_id, "swarm_board", BotControlEnvelope::default()));

        if state.board_closed && !is_human {
            return Err("蜂群留言板已关闭 (board_closed)，仅人工可重新开启或补充记录".to_string());
        }
        if let Some(sender) = state.members.get(&author_norm) {
            if matches!(sender.state.as_str(), "paused" | "quarantined" | "pruned") {
                return Err(format!(
                    "成员 @{} 当前处于 {} 状态，已阻断发言与唤醒",
                    author_norm, sender.state
                ));
            }
        }

        let valid_members: HashSet<String> = state.members.keys().cloned().collect();
        let mentions = parse_board_mentions(clean_body, explicit_mentions, &valid_members);

        state.board_seq = state.board_seq.saturating_add(1);
        let msg = BoardMessage {
            seq: state.board_seq,
            msg_id: format!("bm_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]),
            author: author_norm.clone(),
            kind: clean_kind,
            mentions: mentions.clone(),
            body: clean_body.to_string(),
            artifacts: artifacts.to_vec(),
            created_at: utc_now_iso(),
            extra: BTreeMap::new(),
        };
        state.board_messages.push(msg.clone());
        if state.board_messages.len() > 1000 {
            let drain = state.board_messages.len() - 1000;
            state.board_messages.drain(0..drain);
        }
        if let Some(sender_mut) = state.members.get_mut(&author_norm) {
            sender_mut.last_read_seq = sender_mut.last_read_seq.max(msg.seq);
            sender_mut.last_summary = clean_body.chars().take(240).collect();
            sender_mut.updated_at = msg.created_at.clone();
        }
        if let Some(dir) = data_dir {
            Self::append_board_jsonl(scope_id, &msg, dir);
        }

        // Expand target roster names (supporting @all)
        let mut raw_targets: Vec<String> = Vec::new();
        let mut target_seen: HashSet<String> = HashSet::new();
        let mut mentions_coordinator = false;
        for m in &mentions {
            if m == "coordinator" {
                mentions_coordinator = true;
                continue;
            }
            if m == "all" {
                let mut sorted: Vec<String> = state.members.keys().cloned().collect();
                sorted.sort();
                for name in sorted {
                    if name != author_norm && target_seen.insert(name.clone()) {
                        raw_targets.push(name);
                    }
                }
            } else if m != &author_norm && state.members.contains_key(m) && target_seen.insert(m.clone()) {
                raw_targets.push(m.clone());
            }
        }

        let elapsed_sec = if state.board_started_ms > 0 {
            ((now_epoch_ms() - state.board_started_ms).max(0) / 1000) as u64
        } else {
            0
        };
        let policy = state.board_policy.clone();

        let mut wake_targets: Vec<SwarmMemberRecord> = Vec::new();
        let mut blocked_mentions: Vec<Value> = Vec::new();
        let mut fuse_reasons: Vec<String> = Vec::new();

        for target_name in raw_targets {
            let Some(cur_member) = state.members.get(&target_name).cloned() else {
                continue;
            };

            if matches!(cur_member.state.as_str(), "quarantined" | "pruned" | "done") {
                blocked_mentions.push(json!({
                    "target": target_name,
                    "reason": format!("member_state:{}", cur_member.state),
                }));
                continue;
            }
            if !is_human && cur_member.state == "paused" {
                blocked_mentions.push(json!({
                    "target": target_name,
                    "reason": "member_state:paused",
                }));
                continue;
            }

            if !is_human {
                if !is_coordinator && !policy.allow_peer_mentions {
                    blocked_mentions.push(json!({
                        "target": target_name,
                        "reason": "allow_peer_mentions=false",
                    }));
                    continue;
                }
                if elapsed_sec > policy.wall_clock_sec {
                    blocked_mentions.push(json!({
                        "target": target_name,
                        "reason": "wall_clock_sec",
                    }));
                    fuse_reasons.push(format!(
                        "总耗时超出上限 ({}s > {}s)",
                        elapsed_sec, policy.wall_clock_sec
                    ));
                    continue;
                }
                if state.wakeups_used >= policy.max_wakeups_total {
                    blocked_mentions.push(json!({
                        "target": target_name,
                        "reason": "max_wakeups_total",
                    }));
                    fuse_reasons.push(format!(
                        "总唤醒次数达上限 ({}/{})",
                        state.wakeups_used, policy.max_wakeups_total
                    ));
                    continue;
                }
                if cur_member.wakeup_count >= policy.max_wakeups_per_member {
                    blocked_mentions.push(json!({
                        "target": target_name,
                        "reason": "max_wakeups_per_member",
                    }));
                    fuse_reasons.push(format!(
                        "@{} 个人唤醒达上限 ({}/{})",
                        target_name, cur_member.wakeup_count, policy.max_wakeups_per_member
                    ));
                    continue;
                }
                if !is_coordinator {
                    let pkey = unordered_pair_key(&author_norm, &target_name);
                    let cur_pair = state.pair_counts.get(&pkey).copied().unwrap_or(0);
                    if cur_pair >= policy.max_ping_pong_pair {
                        blocked_mentions.push(json!({
                            "target": target_name,
                            "reason": "max_ping_pong_pair",
                            "pair": pkey,
                        }));
                        fuse_reasons.push(format!(
                            "@{} 与 @{} 乒乓互唤达上限 ({}/{})",
                            author_norm, target_name, cur_pair, policy.max_ping_pong_pair
                        ));
                        continue;
                    }
                    state.pair_counts.insert(pkey, cur_pair + 1);
                }
            }

            state.wakeups_used = state.wakeups_used.saturating_add(1);
            if let Some(m_mut) = state.members.get_mut(&target_name) {
                m_mut.wakeup_count = m_mut.wakeup_count.saturating_add(1);
                m_mut.updated_at = utc_now_iso();
                wake_targets.push(m_mut.clone());
            }
        }

        let mut fuse_escalated = false;
        let mut escalation_message: Option<BoardMessage> = None;
        if !fuse_reasons.is_empty() {
            fuse_escalated = true;
            mentions_coordinator = true;
            fuse_reasons.dedup();
            state.board_seq = state.board_seq.saturating_add(1);
            let sys_msg = BoardMessage {
                seq: state.board_seq,
                msg_id: format!("bm_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]),
                author: "system".to_string(),
                kind: "system".to_string(),
                mentions: vec!["coordinator".to_string()],
                body: format!(
                    "蜂群熔断保护已触发（{}），已暂停对应自动唤醒并升级给 @coordinator / 人工裁决。",
                    fuse_reasons.join("；")
                ),
                artifacts: Vec::new(),
                created_at: utc_now_iso(),
                extra: BTreeMap::new(),
            };
            state.board_messages.push(sys_msg.clone());
            if let Some(dir) = data_dir {
                Self::append_board_jsonl(scope_id, &sys_msg, dir);
            }
            escalation_message = Some(sys_msg);
        }

        state.last_touched = Instant::now();
        let parent_sid = state.parent_session_id.clone();
        if let Some(dir) = data_dir {
            Self::persist_board_state_locked(state, dir);
        }

        Ok(BoardPostResult {
            message: msg,
            wake_targets,
            blocked_mentions,
            fuse_escalated,
            escalation_message,
            parent_session_id: parent_sid,
            mentions_coordinator,
        })
    }

    pub fn read_board(
        &self,
        scope_id: &str,
        since_seq: u64,
        limit: usize,
        reader: Option<&str>,
        data_dir: Option<&Path>,
    ) -> Value {
        let mut guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(dir) = data_dir {
            Self::hydrate_board_from_disk_locked(&mut guard, scope_id, dir);
        }
        let Some(state) = guard.get_mut(scope_id) else {
            return json!({
                "ok": true,
                "exists": false,
                "scope_id": scope_id,
                "title": "",
                "parent_session_id": Value::Null,
                "closed": false,
                "board_seq": 0,
                "wakeups_used": 0,
                "elapsed_sec": 0,
                "policy": SwarmBoardPolicy::default(),
                "pair_counts": {},
                "members": [],
                "messages": [],
                "total_messages": 0,
            });
        };
        if let Some(rname) = reader.map(normalize_member_handle).filter(|s| !s.is_empty()) {
            let max_seq = state.board_seq;
            if let Some(m) = state.members.get_mut(&rname) {
                m.last_read_seq = m.last_read_seq.max(max_seq);
            }
        }
        let mut view = Self::serialize_board_view(state, since_seq, limit);
        if let Some(obj) = view.as_object_mut() {
            obj.insert("exists".to_string(), json!(true));
        }
        view
    }

    pub fn control_board(
        &self,
        scope_id: &str,
        target_member: Option<&str>,
        action: &str,
        data_dir: Option<&Path>,
    ) -> Result<Value, String> {
        let clean_action = action.trim().to_ascii_lowercase();
        let mut guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(dir) = data_dir {
            Self::hydrate_board_from_disk_locked(&mut guard, scope_id, dir);
        }
        let Some(state) = guard.get_mut(scope_id) else {
            return Err(format!("未找到蜂群留言板：{}", scope_id));
        };
        let now_iso = utc_now_iso();
        let mut affected_sessions: Vec<String> = Vec::new();
        let mut affected_members: Vec<String> = Vec::new();

        match clean_action.as_str() {
            "close_board" => {
                state.board_closed = true;
                for m in state.members.values_mut() {
                    if !matches!(m.state.as_str(), "pruned" | "done") {
                        m.state = "done".to_string();
                        m.updated_at = now_iso.clone();
                        affected_members.push(m.member_name.clone());
                        if !m.sub_session_id.is_empty() {
                            affected_sessions.push(m.sub_session_id.clone());
                        }
                    }
                }
            }
            "reopen_board" => {
                state.board_closed = false;
                for m in state.members.values_mut() {
                    if m.state == "done" {
                        m.state = "waiting".to_string();
                        m.updated_at = now_iso.clone();
                        affected_members.push(m.member_name.clone());
                    }
                }
            }
            "pause" | "resume" | "quarantine" | "unquarantine" | "prune" => {
                let target_handle = target_member
                    .map(normalize_member_handle)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| format!("动作 '{}' 需要指定 target_member", clean_action))?;
                let Some(m) = state.members.get_mut(&target_handle) else {
                    return Err(format!("未找到成员 @{}", target_handle));
                };
                match clean_action.as_str() {
                    "pause" => {
                        m.state = "paused".to_string();
                        if !m.sub_session_id.is_empty() {
                            affected_sessions.push(m.sub_session_id.clone());
                        }
                    }
                    "resume" => {
                        if m.state == "paused" {
                            m.state = "waiting".to_string();
                        }
                    }
                    "quarantine" => {
                        m.state = "quarantined".to_string();
                        if !m.sub_session_id.is_empty() {
                            affected_sessions.push(m.sub_session_id.clone());
                        }
                    }
                    "unquarantine" => {
                        if m.state == "quarantined" {
                            m.state = "waiting".to_string();
                        }
                    }
                    "prune" => {
                        m.state = "pruned".to_string();
                        if !m.sub_session_id.is_empty() {
                            affected_sessions.push(m.sub_session_id.clone());
                        }
                    }
                    _ => {}
                }
                m.updated_at = now_iso.clone();
                affected_members.push(target_handle);
            }
            other => {
                return Err(format!("不支持的蜂群控制动作：{}", other));
            }
        }

        state.last_touched = Instant::now();
        Self::record_event(
            state,
            &format!("board_control:{}", clean_action),
            json!({
                "target_member": target_member,
                "affected_members": affected_members,
            }),
        );
        if let Some(dir) = data_dir {
            Self::persist_board_state_locked(state, dir);
        }
        Ok(json!({
            "ok": true,
            "scope_id": scope_id,
            "action": clean_action,
            "affected_members": affected_members,
            "affected_sessions": affected_sessions,
            "board": Self::serialize_board_view(state, 0, 200),
        }))
    }

    pub fn list_boards(&self, parent_session_id: Option<&str>, data_dir: Option<&Path>) -> Vec<Value> {
        let mut guard = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(dir) = data_dir {
            let bdir = board_dir(dir);
            if let Ok(entries) = fs::read_dir(bdir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if let Some(fname) = path.file_name().and_then(|s| s.to_str()) {
                        if fname.ends_with(".state.json") {
                            if let Ok(raw) = fs::read_to_string(&path) {
                                if let Ok(st) = serde_json::from_str::<SwarmRunState>(&raw) {
                                    let sid = st.run_id.clone();
                                    Self::hydrate_board_from_disk_locked(&mut guard, &sid, dir);
                                }
                            }
                        }
                    }
                }
            }
        }
        let filter_psid = parent_session_id.map(str::trim).filter(|s| !s.is_empty());
        let mut out: Vec<Value> = guard
            .values()
            .filter(|st| st.canvas_mode == "swarm_board" || !st.members.is_empty() || !st.board_messages.is_empty())
            .filter(|st| match filter_psid {
                Some(p) => st.parent_session_id.as_deref() == Some(p) || st.run_id == format!("board:{}", p),
                None => true,
            })
            .map(|st| {
                json!({
                    "scope_id": st.run_id,
                    "title": st.board_title,
                    "parent_session_id": st.parent_session_id,
                    "closed": st.board_closed,
                    "member_count": st.members.len(),
                    "message_count": st.board_messages.len(),
                    "wakeups_used": st.wakeups_used,
                    "max_wakeups_total": st.board_policy.max_wakeups_total,
                    "board_seq": st.board_seq,
                    "board_started_ms": st.board_started_ms,
                })
            })
            .collect();
        out.sort_by(|a, b| {
            let ta = a.get("board_started_ms").and_then(|v| v.as_i64()).unwrap_or(0);
            let tb = b.get("board_started_ms").and_then(|v| v.as_i64()).unwrap_or(0);
            tb.cmp(&ta)
        });
        out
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

    fn make_member(name: &str, role: &str, mode: &str, sub_sid: &str) -> SwarmMemberRecord {
        SwarmMemberRecord {
            member_name: name.to_string(),
            role: role.to_string(),
            group: None,
            provider_id: "mock-acp".to_string(),
            model: "mock-fast".to_string(),
            supervision_mode: mode.to_string(),
            permission_policy: if mode == "triage" {
                "auto_wf_read".to_string()
            } else {
                "auto_workspace_edit".to_string()
            },
            sub_session_id: sub_sid.to_string(),
            worktree_path: None,
            worktree_branch: None,
            assigned_task: String::new(),
            state: "waiting".to_string(),
            wakeup_count: 0,
            last_read_seq: 0,
            last_summary: String::new(),
            created_at: String::new(),
            updated_at: String::new(),
            extra: BTreeMap::new(),
        }
    }

    #[test]
    fn swarm_board_mentions_fuses_escalation_human_bypass_and_cold_hydration() {
        let dir = std::env::temp_dir().join(format!("ade_sb_unit_{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();

        // 1. @mention parsing: @all, @coordinator, valid members, backticks, email non-matches
        let valid: HashSet<String> = ["backend", "frontend", "verifier", "worker-1"]
            .into_iter()
            .map(String::from)
            .collect();
        let parsed = parse_board_mentions(
            "请 `@backend` 对齐接口，并联系 alice@frontend.com 或 foo.bar@verifier.org，然后 @worker-1 和 @coordinator 跟进，排除 @ghost",
            &["@all".to_string(), "invalid_one".to_string()],
            &valid,
        );
        assert_eq!(
            parsed,
            vec![
                "all".to_string(),
                "backend".to_string(),
                "worker-1".to_string(),
                "coordinator".to_string()
            ]
        );
        assert!(!parsed.contains(&"frontend".to_string()));
        assert!(!parsed.contains(&"verifier".to_string()));

        // 2. Init board, register members, enforce reserved names & max_members fuse
        let engine = SwarmEngine::new();
        let scope = "board:thr_test_1";
        let init_view = engine.init_board(
            scope,
            "Test Hetero Board",
            Some("thr_test_1"),
            Some(SwarmBoardPolicy {
                max_members: 3,
                max_wakeups_total: 10,
                max_wakeups_per_member: 4,
                max_ping_pong_pair: 2,
                wall_clock_sec: 300,
                auto_worktree_for_writers: true,
                allow_peer_mentions: true,
                extra: BTreeMap::new(),
            }),
            Some(&dir),
        );
        assert_eq!(init_view["ok"], json!(true));
        assert_eq!(init_view["parent_session_id"], json!("thr_test_1"));

        assert!(engine
            .register_board_member(scope, make_member("coordinator", "lead", "dev", "s0"), Some(&dir))
            .is_err());
        assert!(engine
            .register_board_member(scope, make_member("human", "user", "dev", "s0"), Some(&dir))
            .is_err());

        engine
            .register_board_member(scope, make_member("backend", "coder", "dev", "sub_b"), Some(&dir))
            .unwrap();
        engine
            .register_board_member(scope, make_member("frontend", "coder", "dev", "sub_f"), Some(&dir))
            .unwrap();
        engine
            .register_board_member(scope, make_member("verifier", "verifier", "triage", "sub_v"), Some(&dir))
            .unwrap();
        let over_cap = engine.register_board_member(
            scope,
            make_member("extra_coder", "coder", "dev", "sub_x"),
            Some(&dir),
        );
        assert!(over_cap.is_err(), "max_members=3 must reject 4th member");

        // 3. @all wakeup from coordinator wakes all 3 members (wakeup_count -> 1 each, wakeups_used -> 3)
        let r_all = engine
            .post_board_message(scope, "coordinator", "brief", "@all 开始联调", &[], &[], Some(&dir))
            .unwrap();
        assert_eq!(r_all.wake_targets.len(), 3);
        assert!(!r_all.fuse_escalated);

        // 4. Ping-pong fuse (max_ping_pong_pair = 2) between backend <-> verifier
        let pp1 = engine
            .post_board_message(scope, "backend", "handoff", "@verifier 请验收第一版", &[], &[], Some(&dir))
            .unwrap();
        assert_eq!(pp1.wake_targets.len(), 1);
        assert_eq!(pp1.wake_targets[0].member_name, "verifier");
        let pp2 = engine
            .post_board_message(scope, "verifier", "verdict", "@backend 发现空指针请修", &[], &[], Some(&dir))
            .unwrap();
        assert_eq!(pp2.wake_targets.len(), 1);
        assert_eq!(pp2.wake_targets[0].member_name, "backend");

        // 3rd exchange on same pair MUST trigger ping-pong fuse & escalate to @coordinator
        let pp3 = engine
            .post_board_message(scope, "backend", "handoff", "@verifier 已修请复验", &[], &[], Some(&dir))
            .unwrap();
        assert!(pp3.wake_targets.is_empty());
        assert!(pp3.fuse_escalated);
        assert!(pp3.mentions_coordinator);
        assert_eq!(pp3.blocked_mentions[0]["reason"], json!("max_ping_pong_pair"));
        let esc = pp3.escalation_message.expect("system escalation message expected");
        assert_eq!(esc.author, "system");
        assert!(esc.mentions.contains(&"coordinator".to_string()));

        // 5. Per-member wakeup cap fuse (max_wakeups_per_member = 4): frontend has 1, wake 3 more -> 4, then 5th blocked
        for i in 0..3 {
            let ok_w = engine
                .post_board_message(
                    scope,
                    "coordinator",
                    "update",
                    &format!("@frontend round {}", i),
                    &[],
                    &[],
                    Some(&dir),
                )
                .unwrap();
            assert_eq!(ok_w.wake_targets.len(), 1);
        }
        let member_cap_blk = engine
            .post_board_message(scope, "coordinator", "update", "@frontend 5th wakeup", &[], &[], Some(&dir))
            .unwrap();
        assert!(member_cap_blk.wake_targets.is_empty());
        assert!(member_cap_blk.fuse_escalated);
        assert_eq!(member_cap_blk.blocked_mentions[0]["reason"], json!("max_wakeups_per_member"));

        // 6. Total wakeup cap fuse (wakeups_used is now 3+1+1+3 = 8; max_wakeups_total = 10 -> 2 more allowed then blocked)
        let _ = engine
            .post_board_message(scope, "coordinator", "update", "@backend extra1", &[], &[], Some(&dir))
            .unwrap();
        let _ = engine
            .post_board_message(scope, "coordinator", "update", "@verifier extra2", &[], &[], Some(&dir))
            .unwrap();
        let total_cap_blk = engine
            .post_board_message(scope, "coordinator", "update", "@backend over total", &[], &[], Some(&dir))
            .unwrap();
        assert!(total_cap_blk.wake_targets.is_empty());
        assert!(total_cap_blk.fuse_escalated);
        assert_eq!(total_cap_blk.blocked_mentions[0]["reason"], json!("max_wakeups_total"));

        // 7. Human bypasses total cap, per-member cap, and ping-pong fuses!
        let human_override = engine
            .post_board_message(
                scope,
                "human",
                "human",
                "@frontend @backend 人工介入继续排查",
                &[],
                &[],
                Some(&dir),
            )
            .unwrap();
        assert_eq!(human_override.wake_targets.len(), 2);
        assert!(!human_override.fuse_escalated);

        // 8. Control plane: pause / quarantine / unquarantine / prune / close_board / reopen_board
        let paused = engine
            .control_board(scope, Some("backend"), "pause", Some(&dir))
            .unwrap();
        assert_eq!(paused["ok"], json!(true));
        assert!(paused["affected_sessions"].as_array().unwrap().contains(&json!("sub_b")));
        // update_member_state MUST NOT overwrite paused with waiting
        let still_paused = engine
            .update_member_state(scope, "backend", "waiting", Some("late turn"), None, Some(&dir))
            .unwrap();
        assert_eq!(still_paused.state, "paused");
        // Paused member cannot post
        assert!(engine
            .post_board_message(scope, "backend", "update", "should fail", &[], &[], Some(&dir))
            .is_err());
        // Human CAN still wake a paused member, while coordinator cannot
        let coord_to_paused = engine
            .post_board_message(scope, "coordinator", "update", "@backend ping", &[], &[], Some(&dir))
            .unwrap();
        assert!(coord_to_paused.wake_targets.is_empty());
        assert_eq!(coord_to_paused.blocked_mentions[0]["reason"], json!("member_state:paused"));
        let human_to_paused = engine
            .post_board_message(scope, "human", "human", "@backend human override", &[], &[], Some(&dir))
            .unwrap();
        assert_eq!(human_to_paused.wake_targets.len(), 1);

        // Quarantine blocks both posting and ANY wakeup (even from human) until unquarantine
        engine
            .control_board(scope, Some("frontend"), "quarantine", Some(&dir))
            .unwrap();
        assert!(engine
            .post_board_message(scope, "frontend", "update", "blocked", &[], &[], Some(&dir))
            .is_err());
        let human_to_q = engine
            .post_board_message(scope, "human", "human", "@frontend wake", &[], &[], Some(&dir))
            .unwrap();
        assert!(human_to_q.wake_targets.is_empty());
        assert_eq!(human_to_q.blocked_mentions[0]["reason"], json!("member_state:quarantined"));
        engine
            .control_board(scope, Some("frontend"), "unquarantine", Some(&dir))
            .unwrap();
        assert_eq!(
            engine.get_board_member(scope, "frontend").unwrap().state,
            "waiting"
        );

        // Close board blocks non-human posts, allows human record, and reopen restores waiting state
        engine
            .control_board(scope, None, "close_board", Some(&dir))
            .unwrap();
        assert!(engine
            .post_board_message(scope, "coordinator", "update", "closed", &[], &[], Some(&dir))
            .is_err());
        assert!(engine
            .post_board_message(scope, "human", "human", "结案记录", &[], &[], Some(&dir))
            .is_ok());
        engine
            .control_board(scope, None, "reopen_board", Some(&dir))
            .unwrap();
        engine
            .control_board(scope, Some("verifier"), "prune", Some(&dir))
            .unwrap();
        assert_eq!(
            engine.get_board_member(scope, "verifier").unwrap().state,
            "pruned"
        );

        // 9. allow_peer_mentions=false and wall_clock_sec fuses on a second board
        let scope2 = "board:thr_fuse_2";
        engine.init_board(
            scope2,
            "Peer & WallClock Fuse Board",
            Some("thr_fuse_2"),
            Some(SwarmBoardPolicy {
                max_members: 4,
                max_wakeups_total: 20,
                max_wakeups_per_member: 10,
                max_ping_pong_pair: 5,
                wall_clock_sec: 30,
                auto_worktree_for_writers: false,
                allow_peer_mentions: false,
                extra: BTreeMap::new(),
            }),
            Some(&dir),
        );
        engine
            .register_board_member(scope2, make_member("a", "coder", "dev", "s_a"), Some(&dir))
            .unwrap();
        engine
            .register_board_member(scope2, make_member("b", "coder", "dev", "s_b"), Some(&dir))
            .unwrap();
        let peer_blk = engine
            .post_board_message(scope2, "a", "handoff", "@b peer ping", &[], &[], Some(&dir))
            .unwrap();
        assert!(peer_blk.wake_targets.is_empty());
        assert_eq!(peer_blk.blocked_mentions[0]["reason"], json!("allow_peer_mentions=false"));

        // Simulate wall-clock expiry (> 30s)
        {
            let mut g = engine.runs.lock().unwrap();
            let st = g.get_mut(scope2).unwrap();
            st.board_policy.allow_peer_mentions = true;
            st.board_started_ms = now_epoch_ms() - 65_000;
        }
        let wc_blk = engine
            .post_board_message(scope2, "coordinator", "update", "@a timeout test", &[], &[], Some(&dir))
            .unwrap();
        assert!(wc_blk.wake_targets.is_empty());
        assert!(wc_blk.fuse_escalated);
        assert_eq!(wc_blk.blocked_mentions[0]["reason"], json!("wall_clock_sec"));
        // Human STILL bypasses wall_clock_sec!
        let wc_human = engine
            .post_board_message(scope2, "human", "human", "@a human still works", &[], &[], Some(&dir))
            .unwrap();
        assert_eq!(wc_human.wake_targets.len(), 1);

        // 10. Append an extra raw JSONL line on disk after state snapshot & verify cold hydration + list_boards
        let extra_seq = engine.current_board_seq(scope) + 1;
        let cold_msg = BoardMessage {
            seq: extra_seq,
            msg_id: "bm_cold_extra".to_string(),
            author: "human".to_string(),
            kind: "human".to_string(),
            mentions: vec!["coordinator".to_string()],
            body: "cold replay tail line".to_string(),
            artifacts: Vec::new(),
            created_at: utc_now_iso(),
            extra: BTreeMap::from([("x_cold_tag".to_string(), json!("ok"))]),
        };
        SwarmEngine::append_board_jsonl(scope, &cold_msg, &dir);

        let cold_engine = SwarmEngine::new();
        let listed_all = cold_engine.list_boards(None, Some(&dir));
        assert_eq!(listed_all.len(), 2);
        let listed_p1 = cold_engine.list_boards(Some("thr_test_1"), Some(&dir));
        assert_eq!(listed_p1.len(), 1);
        assert_eq!(listed_p1[0]["scope_id"], json!(scope));
        assert_eq!(listed_p1[0]["board_seq"].as_u64(), Some(extra_seq));

        let hydrated = cold_engine.read_board(scope, 0, 200, Some("backend"), Some(&dir));
        assert_eq!(hydrated["exists"], json!(true));
        assert_eq!(hydrated["board_seq"].as_u64(), Some(extra_seq));
        let msgs = hydrated["messages"].as_array().unwrap();
        let tail = msgs.last().unwrap();
        assert_eq!(tail["msg_id"], json!("bm_cold_extra"));
        assert_eq!(tail["x_cold_tag"], json!("ok"));

        let _ = fs::remove_dir_all(&dir);
    }
}
