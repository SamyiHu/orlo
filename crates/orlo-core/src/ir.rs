//! Declarative Graph IR v2.0 schema, template resolver, AST-restricted condition evaluator,
//! static validator, atomic patcher, legacy Python projection, and workflow scaffolder.
//!
//! 100% parity with `runtime/ir/{schema,resolver,validator,patcher,py_adapter}.py` and
//! `runtime/scaffold.py`. Zero Python required at runtime.

use crate::paths::norm_slash;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Debug, Clone)]
pub struct IrError {
    pub status_code: u16,
    pub code: &'static str,
    pub message: String,
}

impl IrError {
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self {
            status_code: 400,
            code: "bad_request",
            message: msg.into(),
        }
    }

    pub fn not_found(msg: impl Into<String>) -> Self {
        Self {
            status_code: 404,
            code: "not_found",
            message: msg.into(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PortType {
    FilePath,
    DirPath,
    String,
    Number,
    Boolean,
    Enum,
    Json,
    ArtifactRef,
    ReportRef,
    Any,
}

impl PortType {
    pub fn as_str(&self) -> &'static str {
        match self {
            PortType::FilePath => "file_path",
            PortType::DirPath => "dir_path",
            PortType::String => "string",
            PortType::Number => "number",
            PortType::Boolean => "boolean",
            PortType::Enum => "enum",
            PortType::Json => "json",
            PortType::ArtifactRef => "artifact_ref",
            PortType::ReportRef => "report_ref",
            PortType::Any => "any",
        }
    }

    pub fn from_str_lossy(raw: &str) -> Self {
        match raw.trim() {
            "file_path" => PortType::FilePath,
            "dir_path" => PortType::DirPath,
            "string" => PortType::String,
            "number" => PortType::Number,
            "boolean" => PortType::Boolean,
            "enum" => PortType::Enum,
            "json" => PortType::Json,
            "artifact_ref" => PortType::ArtifactRef,
            "report_ref" => PortType::ReportRef,
            _ => PortType::Any,
        }
    }
}

impl Default for PortType {
    fn default() -> Self {
        PortType::Any
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeKind {
    Input,
    Script,
    McpTool,
    AgentSkill,
    AgentRouter,
    Gate,
    Condition,
    Foreach,
    BotUnit,
}

impl NodeKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            NodeKind::Input => "input",
            NodeKind::Script => "script",
            NodeKind::McpTool => "mcp_tool",
            NodeKind::AgentSkill => "agent_skill",
            NodeKind::AgentRouter => "agent_router",
            NodeKind::Gate => "gate",
            NodeKind::Condition => "condition",
            NodeKind::Foreach => "foreach",
            NodeKind::BotUnit => "bot_unit",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EdgeKind {
    Control,
    Data,
    Rework,
    Handoff,
    Spawn,
}

impl EdgeKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            EdgeKind::Control => "control",
            EdgeKind::Data => "data",
            EdgeKind::Rework => "rework",
            EdgeKind::Handoff => "handoff",
            EdgeKind::Spawn => "spawn",
        }
    }
}

impl Default for EdgeKind {
    fn default() -> Self {
        EdgeKind::Control
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum RiskLevel {
    L0,
    L1,
    L2,
}

impl RiskLevel {
    pub fn as_str(&self) -> &'static str {
        match self {
            RiskLevel::L0 => "L0",
            RiskLevel::L1 => "L1",
            RiskLevel::L2 => "L2",
        }
    }
}

impl Default for RiskLevel {
    fn default() -> Self {
        RiskLevel::L0
    }
}

pub const CURRENT_GRAPH_SCHEMA_VERSION: &str = "2.0";

fn default_true() -> bool {
    true
}
fn default_schema_version() -> String {
    CURRENT_GRAPH_SCHEMA_VERSION.to_string()
}
fn default_version() -> String {
    "1.0.0".to_string()
}
fn default_source_format() -> String {
    "graph_json".to_string()
}
fn default_session_strategy() -> String {
    "isolated_per_node".to_string()
}
fn default_canvas_mode() -> String {
    "hybrid".to_string()
}
fn default_bot_type() -> String {
    "worker".to_string()
}
fn default_workspace_mode() -> String {
    "isolated".to_string()
}
fn default_deny_paths() -> Vec<String> {
    vec![
        "runs/".to_string(),
        "runtime.db".to_string(),
        "local.overrides.json".to_string(),
    ]
}
fn default_ui_bounds() -> HashMap<String, f64> {
    let mut m = HashMap::new();
    m.insert("x".to_string(), 40.0);
    m.insert("y".to_string(), 60.0);
    m.insert("width".to_string(), 380.0);
    m.insert("height".to_string(), 240.0);
    m
}
fn default_viewport() -> HashMap<String, f64> {
    let mut m = HashMap::new();
    m.insert("x".to_string(), 0.0);
    m.insert("y".to_string(), 0.0);
    m.insert("zoom".to_string(), 1.0);
    m
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BotGroupDef {
    pub id: String,
    pub name: String,
    #[serde(default = "default_bot_type")]
    pub bot_type: String,
    #[serde(default)]
    pub member_node_ids: Vec<String>,
    #[serde(default = "default_true")]
    pub allow_dynamic_members: bool,
    #[serde(default)]
    pub collapsed: bool,
    #[serde(default)]
    pub shared_tool_packs: Vec<String>,
    #[serde(default)]
    pub shared_context_namespace: String,
    #[serde(default)]
    pub group_policy: Map<String, Value>,
    #[serde(default = "default_ui_bounds")]
    pub ui_bounds: HashMap<String, f64>,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PortDef {
    pub key: String,
    #[serde(default)]
    pub label: String,
    #[serde(default, rename = "type")]
    pub port_type: PortType,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub default: Value,
    #[serde(default)]
    pub accept: Vec<String>,
    #[serde(default)]
    pub enum_options: Vec<String>,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorkspacePolicy {
    #[serde(default = "default_workspace_mode")]
    pub mode: String,
    #[serde(default)]
    pub workspace_dir_expr: String,
    #[serde(default)]
    pub readonly_paths: Vec<String>,
    #[serde(default)]
    pub writable_paths: Vec<String>,
    #[serde(default = "default_deny_paths")]
    pub deny_paths: Vec<String>,
}

impl Default for WorkspacePolicy {
    fn default() -> Self {
        Self {
            mode: default_workspace_mode(),
            workspace_dir_expr: String::new(),
            readonly_paths: Vec::new(),
            writable_paths: Vec::new(),
            deny_paths: default_deny_paths(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GraphNode {
    pub id: String,
    pub kind: NodeKind,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub risk: RiskLevel,
    #[serde(default)]
    pub inputs: Map<String, Value>,
    #[serde(default)]
    pub input_ports: Vec<PortDef>,
    #[serde(default)]
    pub outputs: Vec<PortDef>,
    #[serde(default)]
    pub config: Map<String, Value>,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GraphEdge {
    pub id: String,
    #[serde(alias = "from")]
    pub source: String,
    #[serde(alias = "to")]
    pub target: String,
    #[serde(default)]
    pub source_port: Option<String>,
    #[serde(default)]
    pub target_port: Option<String>,
    #[serde(default)]
    pub source_handle: Option<String>,
    #[serde(default)]
    pub target_handle: Option<String>,
    #[serde(default)]
    pub kind: EdgeKind,
    #[serde(default)]
    pub label: String,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GraphUI {
    #[serde(default)]
    pub positions: HashMap<String, HashMap<String, f64>>,
    #[serde(default = "default_viewport")]
    pub viewport: HashMap<String, f64>,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

impl Default for GraphUI {
    fn default() -> Self {
        Self {
            positions: HashMap::new(),
            viewport: default_viewport(),
            extra: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GraphIR {
    #[serde(default = "default_schema_version")]
    pub schema_version: String,
    pub id: String,
    pub name: String,
    #[serde(default = "default_version")]
    pub version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default = "default_true")]
    pub editable: bool,
    #[serde(default = "default_source_format")]
    pub source_format: String,
    #[serde(default = "default_session_strategy")]
    pub session_strategy: String,
    #[serde(default = "default_canvas_mode")]
    pub canvas_mode: String,
    #[serde(default)]
    pub default_tool_packs: Vec<String>,
    #[serde(default)]
    pub default_control_envelope: Map<String, Value>,
    #[serde(default)]
    pub groups: Vec<BotGroupDef>,
    #[serde(default)]
    pub workspace_policy: WorkspacePolicy,
    #[serde(default)]
    pub nodes: Vec<GraphNode>,
    #[serde(default)]
    pub edges: Vec<GraphEdge>,
    #[serde(default)]
    pub ui: GraphUI,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

/// Parses `"major.minor[.patch]"` into `(major, minor)` for non-destructive schema compatibility checks.
pub fn parse_schema_major_minor(raw: &str) -> (u32, u32) {
    let trimmed = raw.trim().trim_start_matches('v').trim_start_matches('V');
    let mut parts = trimmed.split('.');
    let major = parts
        .next()
        .and_then(|p| p.parse::<u32>().ok())
        .unwrap_or(2);
    let minor = parts
        .next()
        .and_then(|p| p.parse::<u32>().ok())
        .unwrap_or(0);
    (major, minor)
}

/// Migrates legacy (v1.x / minimal / alias-bearing) workflow JSON payloads into GraphIR v2.0
/// while preserving unknown forward-compatible extension fields and higher `2.x` minor versions.
pub fn migrate_graph_value(mut raw: Value) -> (Value, Vec<String>) {
    let mut notes = Vec::new();
    let Some(obj) = raw.as_object_mut() else {
        return (raw, notes);
    };

    // 1. Schema version normalization: upgrade legacy < 2.0, preserve >= 2.0 (including future 2.1+)
    let raw_sv = obj
        .get("schema_version")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    match raw_sv {
        None => {
            obj.insert(
                "schema_version".to_string(),
                json!(CURRENT_GRAPH_SCHEMA_VERSION),
            );
            notes.push(format!(
                "defaulted missing schema_version to {}",
                CURRENT_GRAPH_SCHEMA_VERSION
            ));
        }
        Some(sv) => {
            let (maj, _min) = parse_schema_major_minor(&sv);
            if maj < 2 {
                obj.entry("x_migrated_from_schema".to_string())
                    .or_insert_with(|| json!(sv));
                obj.insert(
                    "schema_version".to_string(),
                    json!(CURRENT_GRAPH_SCHEMA_VERSION),
                );
                notes.push(format!(
                    "migrated schema_version {} -> {}",
                    sv, CURRENT_GRAPH_SCHEMA_VERSION
                ));
            }
        }
    }

    // 2. Fallback name from id if omitted in older minimal exports
    let fallback_id = obj
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if obj
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().is_empty())
        .unwrap_or(true)
        && !fallback_id.is_empty()
    {
        obj.insert("name".to_string(), json!(fallback_id));
        notes.push("defaulted missing workflow name from id".to_string());
    }

    // 3. Legacy v1.x `steps` list -> `nodes` + sequential `edges` when `nodes` is missing/empty
    let nodes_empty = obj
        .get("nodes")
        .and_then(|v| v.as_array())
        .map(|a| a.is_empty())
        .unwrap_or(true);
    if nodes_empty {
        if let Some(steps) = obj.get("steps").and_then(|v| v.as_array()).cloned() {
            if !steps.is_empty() {
                let mut migrated_nodes = Vec::new();
                let mut migrated_edges = Vec::new();
                let mut prev_id: Option<String> = None;
                for (idx, step) in steps.iter().enumerate() {
                    let Some(sobj) = step.as_object() else {
                        continue;
                    };
                    let sid = sobj
                        .get("id")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.trim().is_empty())
                        .map(String::from)
                        .unwrap_or_else(|| format!("step_{}", idx + 1));
                    let sname = sobj
                        .get("name")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.trim().is_empty())
                        .map(String::from)
                        .unwrap_or_else(|| sid.clone());
                    let risk = sobj
                        .get("risk")
                        .and_then(|v| v.as_str())
                        .unwrap_or("L0")
                        .to_string();
                    let kind = sobj
                        .get("kind")
                        .and_then(|v| v.as_str())
                        .map(String::from)
                        .unwrap_or_else(|| {
                            if risk.eq_ignore_ascii_case("L2") {
                                "gate".to_string()
                            } else {
                                "script".to_string()
                            }
                        });
                    let mut cfg = sobj
                        .get("config")
                        .and_then(|v| v.as_object())
                        .cloned()
                        .unwrap_or_default();
                    if let Some(cmd) = sobj.get("command").and_then(|v| v.as_str()) {
                        cfg.entry("command".to_string()).or_insert_with(|| json!(cmd));
                    }
                    if let Some(op) = sobj.get("builtin_op").and_then(|v| v.as_str()) {
                        cfg.entry("builtin_op".to_string()).or_insert_with(|| json!(op));
                    }
                    migrated_nodes.push(json!({
                        "id": sid,
                        "kind": kind,
                        "name": sname,
                        "description": sobj.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                        "risk": risk,
                        "config": cfg,
                    }));
                    if let Some(ref prev) = prev_id {
                        migrated_edges.push(json!({
                            "id": format!("e_{}_{}", prev, sid),
                            "source": prev,
                            "target": sid,
                            "kind": "control",
                        }));
                    }
                    prev_id = Some(sid);
                }
                if !migrated_nodes.is_empty() {
                    obj.insert("nodes".to_string(), Value::Array(migrated_nodes));
                    if obj
                        .get("edges")
                        .and_then(|v| v.as_array())
                        .map(|a| a.is_empty())
                        .unwrap_or(true)
                    {
                        obj.insert("edges".to_string(), Value::Array(migrated_edges));
                    }
                    notes.push("projected legacy steps[] into GraphIR v2.0 nodes/edges".to_string());
                }
            }
        }
    }

    // 4. Normalize legacy node defaults (missing kind or name)
    if let Some(nodes) = obj.get_mut("nodes").and_then(|v| v.as_array_mut()) {
        for (idx, node) in nodes.iter_mut().enumerate() {
            let Some(nobj) = node.as_object_mut() else {
                continue;
            };
            let nid = nobj
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(String::from)
                .unwrap_or_else(|| format!("node_{}", idx + 1));
            if nobj.get("name").and_then(|v| v.as_str()).is_none() {
                nobj.insert("name".to_string(), json!(nid));
            }
            if nobj.get("kind").and_then(|v| v.as_str()).is_none() {
                let is_l2 = nobj
                    .get("risk")
                    .and_then(|v| v.as_str())
                    .map(|r| r.eq_ignore_ascii_case("L2"))
                    .unwrap_or(false);
                nobj.insert("kind".to_string(), json!(if is_l2 { "gate" } else { "script" }));
            }
        }
    }

    // 5. Normalize legacy edge aliases (`from`/`to`, `type` -> `kind`, auto-synthesize missing `id`)
    if let Some(edges) = obj.get_mut("edges").and_then(|v| v.as_array_mut()) {
        for (idx, edge) in edges.iter_mut().enumerate() {
            let Some(eobj) = edge.as_object_mut() else {
                continue;
            };
            if eobj.get("source").is_none() {
                if let Some(from) = eobj.remove("from") {
                    eobj.insert("source".to_string(), from);
                }
            }
            if eobj.get("target").is_none() {
                if let Some(to) = eobj.remove("to") {
                    eobj.insert("target".to_string(), to);
                }
            }
            if eobj.get("kind").is_none() {
                if let Some(ty) = eobj.remove("type") {
                    eobj.insert("kind".to_string(), ty);
                }
            }
            if eobj
                .get("id")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().is_empty())
                .unwrap_or(true)
            {
                let src = eobj.get("source").and_then(|v| v.as_str()).unwrap_or("s");
                let dst = eobj.get("target").and_then(|v| v.as_str()).unwrap_or("t");
                eobj.insert("id".to_string(), json!(format!("e_{}_{}_{}", src, dst, idx)));
            }
        }
    }

    (raw, notes)
}

/// Parses a workflow JSON `Value` through the version-compatibility migration pipeline.
pub fn parse_graph_value(raw: Value) -> Result<(GraphIR, Vec<String>), String> {
    let (migrated, notes) = migrate_graph_value(raw);
    let g: GraphIR = serde_json::from_value(migrated).map_err(|e| e.to_string())?;
    Ok((g, notes))
}

/// Parses a workflow JSON string through the version-compatibility migration pipeline.
pub fn parse_graph_str(text: &str) -> Result<(GraphIR, Vec<String>), String> {
    let raw: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    parse_graph_value(raw)
}

fn canonicalize_json(val: &Value) -> Value {
    match val {
        Value::Object(map) => {
            let mut sorted: BTreeMap<String, Value> = BTreeMap::new();
            for (k, v) in map {
                sorted.insert(k.clone(), canonicalize_json(v));
            }
            let mut out = Map::new();
            for (k, v) in sorted {
                out.insert(k, v);
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(canonicalize_json).collect()),
        other => other.clone(),
    }
}

impl GraphIR {
    pub fn node_map(&self) -> HashMap<String, &GraphNode> {
        self.nodes.iter().map(|n| (n.id.clone(), n)).collect()
    }

    pub fn input_node(&self) -> Option<&GraphNode> {
        self.nodes.iter().find(|n| n.kind == NodeKind::Input)
    }

    pub fn default_params(&self) -> Map<String, Value> {
        let mut out = Map::new();
        let Some(in_node) = self.input_node() else {
            return out;
        };
        if let Some(fields) = in_node.config.get("fields").and_then(|v| v.as_array()) {
            for f in fields {
                if let Some(fobj) = f.as_object() {
                    if let Some(key) = fobj
                        .get("key")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        if let Some(def_val) = fobj.get("default") {
                            out.insert(key.to_string(), def_val.clone());
                        }
                    }
                }
            }
        }
        for p in &in_node.outputs {
            if !out.contains_key(&p.key) && !p.default.is_null() {
                out.insert(p.key.clone(), p.default.clone());
            }
        }
        out
    }

    pub fn params_schema(&self) -> Value {
        let Some(in_node) = self.input_node() else {
            return json!({ "type": "object", "properties": {} });
        };
        let mut props = Map::new();
        let mut required: Vec<Value> = Vec::new();
        if let Some(fields) = in_node.config.get("fields").and_then(|v| v.as_array()) {
            for f in fields {
                let Some(fobj) = f.as_object() else {
                    continue;
                };
                let Some(key) = fobj
                    .get("key")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let ftype = fobj
                    .get("type")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("string");
                let json_type = match ftype {
                    "number" => "number",
                    "boolean" => "boolean",
                    "json" => "object",
                    _ => "string",
                };
                let label = fobj
                    .get("label")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(key);
                let mut entry = Map::new();
                entry.insert("type".to_string(), json!(json_type));
                entry.insert("title".to_string(), json!(label));
                entry.insert("x_port_type".to_string(), json!(ftype));
                if let Some(desc) = fobj
                    .get("description")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    entry.insert("description".to_string(), json!(desc));
                }
                if let Some(acc) = fobj
                    .get("accept")
                    .and_then(|v| v.as_array())
                    .filter(|a| !a.is_empty())
                {
                    entry.insert("x_accept".to_string(), Value::Array(acc.clone()));
                }
                if let Some(en) = fobj
                    .get("enum_options")
                    .and_then(|v| v.as_array())
                    .filter(|a| !a.is_empty())
                {
                    entry.insert("enum".to_string(), Value::Array(en.clone()));
                }
                props.insert(key.to_string(), Value::Object(entry));
                if fobj
                    .get("required")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                {
                    required.push(json!(key));
                }
            }
        }
        json!({
            "type": "object",
            "properties": props,
            "required": required,
        })
    }

    /// Stable SHA-256 hash (first 16 hex chars) of execution semantics ONLY (excludes `ui`).
    pub fn content_hash(&self) -> String {
        let mut semantic = serde_json::to_value(self).unwrap_or_else(|_| json!({}));
        if let Some(obj) = semantic.as_object_mut() {
            obj.remove("ui");
        }
        let canon = canonicalize_json(&semantic);
        let text = serde_json::to_string(&canon).unwrap_or_default();
        let mut hasher = Sha256::new();
        hasher.update(text.as_bytes());
        let digest = hasher.finalize();
        let mut hex = String::with_capacity(16);
        for b in digest.iter().take(8) {
            hex.push_str(&format!("{:02x}", b));
        }
        hex
    }

    /// Computes upstream DAG dependencies (excluding rework back-edges), stages, and serial/parallel mode.
    pub fn compute_dag(
        &self,
    ) -> (
        HashMap<String, Vec<String>>,
        HashMap<String, usize>,
        HashMap<String, String>,
    ) {
        let node_ids: Vec<String> = self.nodes.iter().map(|n| n.id.clone()).collect();
        let id_set: HashSet<String> = node_ids.iter().cloned().collect();
        let mut deps_map: HashMap<String, Vec<String>> =
            node_ids.iter().map(|id| (id.clone(), Vec::new())).collect();

        for e in &self.edges {
            if e.kind == EdgeKind::Rework {
                continue;
            }
            if id_set.contains(&e.source) && id_set.contains(&e.target) && e.source != e.target {
                let deps = deps_map.entry(e.target.clone()).or_default();
                if !deps.contains(&e.source) {
                    deps.push(e.source.clone());
                }
            }
        }

        fn calc_stage(
            nid: &str,
            deps_map: &HashMap<String, Vec<String>>,
            stage_map: &mut HashMap<String, usize>,
            visiting: &mut HashSet<String>,
        ) -> usize {
            if let Some(&st) = stage_map.get(nid) {
                return st;
            }
            if visiting.contains(nid) {
                return 0;
            }
            visiting.insert(nid.to_string());
            let deps = deps_map.get(nid).cloned().unwrap_or_default();
            let st = if deps.is_empty() {
                0
            } else {
                1 + deps
                    .iter()
                    .map(|d| calc_stage(d, deps_map, stage_map, visiting))
                    .max()
                    .unwrap_or(0)
            };
            visiting.remove(nid);
            stage_map.insert(nid.to_string(), st);
            st
        }

        let mut stage_map: HashMap<String, usize> = HashMap::new();
        let mut visiting: HashSet<String> = HashSet::new();
        for nid in &node_ids {
            calc_stage(nid, &deps_map, &mut stage_map, &mut visiting);
        }

        let mut counts: HashMap<usize, usize> = HashMap::new();
        for &st in stage_map.values() {
            *counts.entry(st).or_insert(0) += 1;
        }
        let mut mode_map: HashMap<String, String> = HashMap::new();
        for nid in &node_ids {
            let st = stage_map.get(nid).copied().unwrap_or(0);
            let mode = if counts.get(&st).copied().unwrap_or(0) > 1 {
                "parallel"
            } else {
                "serial"
            };
            mode_map.insert(nid.clone(), mode.to_string());
        }
        (deps_map, stage_map, mode_map)
    }

    pub fn to_workflow_metadata(&self) -> Value {
        let (deps_map, stage_map, mode_map) = self.compute_dag();
        let mut tools_used: Vec<String> = Vec::new();
        let mut has_ai_nodes = false;

        for n in &self.nodes {
            if n.kind == NodeKind::McpTool {
                if let Some(tid) = n
                    .config
                    .get("tool_id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    if !tools_used.contains(&tid.to_string()) {
                        tools_used.push(tid.to_string());
                    }
                }
            }
            let is_ai_node = matches!(n.kind, NodeKind::AgentSkill | NodeKind::AgentRouter)
                || (n.kind == NodeKind::Foreach
                    && n.config
                        .get("worker_kind")
                        .and_then(|v| v.as_str())
                        .unwrap_or("agent_skill")
                        == "agent_skill")
                || (n.kind == NodeKind::BotUnit
                    && n.config
                        .get("provider_id")
                        .and_then(|v| v.as_str())
                        .map(|s| !s.is_empty())
                        .unwrap_or(false));
            if is_ai_node {
                has_ai_nodes = true;
                let pid = n
                    .config
                    .get("provider_id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("acp");
                if !tools_used.contains(&pid.to_string()) {
                    tools_used.push(pid.to_string());
                }
            }
            if n.config
                .get("self_heal")
                .and_then(|v| v.get("enabled"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
                || n.config
                    .get("ai_prereview")
                    .and_then(|v| v.get("enabled"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
            {
                has_ai_nodes = true;
            }
        }

        let has_parallel = mode_map.values().any(|m| m == "parallel");
        let stage_count = stage_map.values().copied().max().map(|m| m + 1).unwrap_or(0);
        let steps: Vec<Value> = self
            .nodes
            .iter()
            .map(|n| {
                let node_tools: Vec<String> = if n.kind == NodeKind::McpTool {
                    n.config
                        .get("tool_id")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(|s| vec![s.to_string()])
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };
                json!({
                    "id": n.id,
                    "name": n.name,
                    "kind": n.kind.as_str(),
                    "risk": n.risk.as_str(),
                    "description": n.description,
                    "depends_on": deps_map.get(&n.id).cloned().unwrap_or_default(),
                    "stage": stage_map.get(&n.id).copied().unwrap_or(0),
                    "execution_mode": mode_map.get(&n.id).cloned().unwrap_or_else(|| "serial".to_string()),
                    "tools_used": node_tools,
                })
            })
            .collect();

        json!({
            "id": self.id,
            "name": self.name,
            "description": self.description,
            "version": self.version,
            "tags": self.tags,
            "source_format": self.source_format,
            "session_strategy": self.session_strategy,
            "editable": self.editable,
            "has_ai_nodes": has_ai_nodes,
            "content_hash": self.content_hash(),
            "tools_used": tools_used,
            "has_parallel": has_parallel,
            "stage_count": stage_count,
            "default_params": self.default_params(),
            "params_schema": self.params_schema(),
            "steps": steps,
        })
    }
}

// =========================================================================
// Resolver & AST-restricted Condition Evaluator (zero eval)
// =========================================================================

fn expr_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\{\{\s*([^{}]+?)\s*\}\}").expect("expr regex"))
}

fn full_expr_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^\s*\{\{\s*([^{}]+?)\s*\}\}\s*$").expect("full expr regex"))
}

pub fn lookup_path(path: &str, scope: &Value) -> Value {
    let mut cur = scope;
    for part in path.split('.').map(str::trim).filter(|s| !s.is_empty()) {
        match cur {
            Value::Object(map) => match map.get(part) {
                Some(v) => cur = v,
                None => return Value::Null,
            },
            Value::Array(arr) => match part.parse::<usize>() {
                Ok(idx) => match arr.get(idx) {
                    Some(v) => cur = v,
                    None => return Value::Null,
                },
                Err(_) => return Value::Null,
            },
            _ => return Value::Null,
        }
    }
    cur.clone()
}

pub fn resolve_value(value: &Value, scope: &Value) -> Value {
    match value {
        Value::String(s) => {
            if let Some(caps) = full_expr_re().captures(s) {
                return lookup_path(&caps[1], scope);
            }
            let replaced = expr_re().replace_all(s, |caps: &regex::Captures<'_>| {
                let resolved = lookup_path(&caps[1], scope);
                match resolved {
                    Value::Null => String::new(),
                    Value::String(rs) => rs,
                    Value::Object(_) | Value::Array(_) => {
                        serde_json::to_string(&resolved).unwrap_or_default()
                    }
                    other => other.to_string(),
                }
            });
            Value::String(replaced.into_owned())
        }
        Value::Array(arr) => Value::Array(arr.iter().map(|i| resolve_value(i, scope)).collect()),
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                out.insert(k.clone(), resolve_value(v, scope));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

pub fn extract_template_paths(value: &Value) -> Vec<String> {
    let mut paths = Vec::new();
    match value {
        Value::String(s) => {
            for caps in expr_re().captures_iter(s) {
                paths.push(caps[1].trim().to_string());
            }
        }
        Value::Array(arr) => {
            for item in arr {
                paths.extend(extract_template_paths(item));
            }
        }
        Value::Object(map) => {
            for v in map.values() {
                paths.extend(extract_template_paths(v));
            }
        }
        _ => {}
    }
    paths
}

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    LParen,
    RParen,
    LBracket,
    RBracket,
    Comma,
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    Minus,
    In,
    Not,
    And,
    Or,
    Bool(bool),
    Null,
    Num(f64),
    Str(String),
    Ident(String),
    Eof,
}

fn tokenize_cond(src: &str) -> Result<Vec<Tok>, String> {
    let chars: Vec<char> = src.chars().collect();
    let mut i = 0;
    let mut out = Vec::new();

    while i < chars.len() {
        let ch = chars[i];
        if ch.is_whitespace() {
            i += 1;
            continue;
        }
        match ch {
            '(' => {
                out.push(Tok::LParen);
                i += 1;
            }
            ')' => {
                out.push(Tok::RParen);
                i += 1;
            }
            '[' => {
                out.push(Tok::LBracket);
                i += 1;
            }
            ']' => {
                out.push(Tok::RBracket);
                i += 1;
            }
            ',' => {
                out.push(Tok::Comma);
                i += 1;
            }
            '-' => {
                out.push(Tok::Minus);
                i += 1;
            }
            '=' => {
                if i + 1 < chars.len() && chars[i + 1] == '=' {
                    out.push(Tok::Eq);
                    i += 2;
                } else {
                    return Err("Unexpected '=' in condition (use '==')".to_string());
                }
            }
            '!' => {
                if i + 1 < chars.len() && chars[i + 1] == '=' {
                    out.push(Tok::Ne);
                    i += 2;
                } else {
                    return Err("Unexpected '!' in condition (use 'not' or '!=')".to_string());
                }
            }
            '<' => {
                if i + 1 < chars.len() && chars[i + 1] == '=' {
                    out.push(Tok::Le);
                    i += 2;
                } else {
                    out.push(Tok::Lt);
                    i += 1;
                }
            }
            '>' => {
                if i + 1 < chars.len() && chars[i + 1] == '=' {
                    out.push(Tok::Ge);
                    i += 2;
                } else {
                    out.push(Tok::Gt);
                    i += 1;
                }
            }
            '\'' | '"' => {
                let quote = ch;
                i += 1;
                let mut s = String::new();
                let mut closed = false;
                while i < chars.len() {
                    let c = chars[i];
                    if c == '\\' && i + 1 < chars.len() {
                        let nxt = chars[i + 1];
                        match nxt {
                            'n' => s.push('\n'),
                            't' => s.push('\t'),
                            'r' => s.push('\r'),
                            '\\' => s.push('\\'),
                            '\'' => s.push('\''),
                            '"' => s.push('"'),
                            other => {
                                s.push('\\');
                                s.push(other);
                            }
                        }
                        i += 2;
                        continue;
                    }
                    if c == quote {
                        i += 1;
                        closed = true;
                        break;
                    }
                    s.push(c);
                    i += 1;
                }
                if !closed {
                    return Err("Unterminated string literal in condition".to_string());
                }
                out.push(Tok::Str(s));
            }
            c if c.is_ascii_digit() => {
                let start = i;
                let mut has_dot = false;
                while i < chars.len() && (chars[i].is_ascii_digit() || (chars[i] == '.' && !has_dot))
                {
                    if chars[i] == '.' {
                        has_dot = true;
                    }
                    i += 1;
                }
                let num_str: String = chars[start..i].iter().collect();
                let val = num_str
                    .parse::<f64>()
                    .map_err(|_| format!("Invalid number literal: {}", num_str))?;
                out.push(Tok::Num(val));
            }
            c if c.is_ascii_alphabetic() || c == '_' => {
                let start = i;
                while i < chars.len()
                    && (chars[i].is_ascii_alphanumeric() || chars[i] == '_' || chars[i] == '.')
                {
                    i += 1;
                }
                let word: String = chars[start..i].iter().collect();
                if word.ends_with('.') || word.contains("..") {
                    return Err(format!("Invalid identifier in condition: {}", word));
                }
                match word.as_str() {
                    "and" => out.push(Tok::And),
                    "or" => out.push(Tok::Or),
                    "not" => out.push(Tok::Not),
                    "in" => out.push(Tok::In),
                    "True" | "true" => out.push(Tok::Bool(true)),
                    "False" | "false" => out.push(Tok::Bool(false)),
                    "None" | "null" => out.push(Tok::Null),
                    _ => out.push(Tok::Ident(word)),
                }
            }
            other => {
                return Err(format!("Disallowed character in condition: {:?}", other));
            }
        }
    }
    out.push(Tok::Eof);
    Ok(out)
}

fn val_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(m) => !m.is_empty(),
    }
}

fn val_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(na), Value::Number(nb)) => na.as_f64() == nb.as_f64(),
        _ => a == b,
    }
}

fn val_in(needle: &Value, haystack: &Value) -> bool {
    match haystack {
        Value::Null => false,
        Value::Array(arr) => arr.iter().any(|x| val_eq(needle, x)),
        Value::String(hs) => needle
            .as_str()
            .map(|ns| hs.contains(ns))
            .unwrap_or(false),
        Value::Object(map) => needle
            .as_str()
            .map(|ns| map.contains_key(ns))
            .unwrap_or(false),
        _ => false,
    }
}

fn val_cmp_num_or_str<FNum, FStr>(a: &Value, b: &Value, f_num: FNum, f_str: FStr) -> bool
where
    FNum: FnOnce(f64, f64) -> bool,
    FStr: FnOnce(&str, &str) -> bool,
{
    if a.is_null() || b.is_null() {
        return false;
    }
    if let (Some(na), Some(nb)) = (a.as_f64(), b.as_f64()) {
        return f_num(na, nb);
    }
    if let (Some(sa), Some(sb)) = (a.as_str(), b.as_str()) {
        return f_str(sa, sb);
    }
    false
}

struct CondParser<'a> {
    toks: Vec<Tok>,
    pos: usize,
    vars_map: &'a HashMap<String, Value>,
    scope: &'a Value,
}

impl<'a> CondParser<'a> {
    fn peek(&self) -> &Tok {
        self.toks.get(self.pos).unwrap_or(&Tok::Eof)
    }

    fn bump(&mut self) -> Tok {
        let t = self.peek().clone();
        if self.pos < self.toks.len() {
            self.pos += 1;
        }
        t
    }

    fn parse_or(&mut self) -> Result<Value, String> {
        let mut val = self.parse_and()?;
        while *self.peek() == Tok::Or {
            self.bump();
            let rhs = self.parse_and()?;
            val = Value::Bool(val_truthy(&val) || val_truthy(&rhs));
        }
        Ok(val)
    }

    fn parse_and(&mut self) -> Result<Value, String> {
        let mut val = self.parse_not()?;
        while *self.peek() == Tok::And {
            self.bump();
            let rhs = self.parse_not()?;
            val = Value::Bool(val_truthy(&val) && val_truthy(&rhs));
        }
        Ok(val)
    }

    fn parse_not(&mut self) -> Result<Value, String> {
        if *self.peek() == Tok::Not {
            self.bump();
            let v = self.parse_not()?;
            return Ok(Value::Bool(!val_truthy(&v)));
        }
        self.parse_cmp()
    }

    fn parse_cmp(&mut self) -> Result<Value, String> {
        let mut left = self.parse_unary()?;
        let mut matched = false;
        let mut all_ok = true;
        loop {
            let op_code = match self.peek() {
                Tok::Eq => {
                    self.bump();
                    "=="
                }
                Tok::Ne => {
                    self.bump();
                    "!="
                }
                Tok::Lt => {
                    self.bump();
                    "<"
                }
                Tok::Le => {
                    self.bump();
                    "<="
                }
                Tok::Gt => {
                    self.bump();
                    ">"
                }
                Tok::Ge => {
                    self.bump();
                    ">="
                }
                Tok::In => {
                    self.bump();
                    "in"
                }
                Tok::Not => {
                    if self.toks.get(self.pos + 1) == Some(&Tok::In) {
                        self.bump();
                        self.bump();
                        "not in"
                    } else {
                        break;
                    }
                }
                _ => break,
            };
            matched = true;
            let right = self.parse_unary()?;
            if all_ok {
                all_ok = match op_code {
                    "==" => val_eq(&left, &right),
                    "!=" => !val_eq(&left, &right),
                    "in" => val_in(&left, &right),
                    "not in" => !val_in(&left, &right),
                    ">" => val_cmp_num_or_str(&left, &right, |a, b| a > b, |a, b| a > b),
                    ">=" => val_cmp_num_or_str(&left, &right, |a, b| a >= b, |a, b| a >= b),
                    "<" => val_cmp_num_or_str(&left, &right, |a, b| a < b, |a, b| a < b),
                    "<=" => val_cmp_num_or_str(&left, &right, |a, b| a <= b, |a, b| a <= b),
                    _ => false,
                };
            }
            left = right;
        }
        if matched {
            Ok(Value::Bool(all_ok))
        } else {
            Ok(left)
        }
    }

    fn parse_unary(&mut self) -> Result<Value, String> {
        if *self.peek() == Tok::Minus {
            self.bump();
            let v = self.parse_unary()?;
            if let Some(n) = v.as_f64() {
                return Ok(json!(-n));
            }
            return Err("Unary '-' requires a numeric operand".to_string());
        }
        self.parse_primary()
    }

    fn parse_primary(&mut self) -> Result<Value, String> {
        match self.bump() {
            Tok::Bool(b) => Ok(Value::Bool(b)),
            Tok::Null => Ok(Value::Null),
            Tok::Num(n) => Ok(json!(n)),
            Tok::Str(s) => Ok(Value::String(s)),
            Tok::Ident(name) => {
                // Reject function calls like foo() or subscripts like foo[0]
                if matches!(self.peek(), Tok::LParen | Tok::LBracket) {
                    return Err(format!(
                        "Disallowed call or subscript on '{}' in condition",
                        name
                    ));
                }
                if let Some(v) = self.vars_map.get(&name) {
                    return Ok(v.clone());
                }
                if name.contains('.') {
                    return Ok(lookup_path(&name, self.scope));
                }
                if let Some(obj) = self.scope.as_object() {
                    if let Some(v) = obj.get(&name) {
                        return Ok(v.clone());
                    }
                }
                Ok(Value::Null)
            }
            Tok::LParen => {
                if *self.peek() == Tok::RParen {
                    self.bump();
                    return Ok(Value::Array(Vec::new()));
                }
                let first = self.parse_or()?;
                if *self.peek() == Tok::Comma {
                    let mut items = vec![first];
                    while *self.peek() == Tok::Comma {
                        self.bump();
                        if *self.peek() == Tok::RParen {
                            break;
                        }
                        items.push(self.parse_or()?);
                    }
                    if *self.peek() != Tok::RParen {
                        return Err("Expected ')' to close tuple in condition".to_string());
                    }
                    self.bump();
                    Ok(Value::Array(items))
                } else {
                    if *self.peek() != Tok::RParen {
                        return Err("Expected ')' in condition".to_string());
                    }
                    self.bump();
                    Ok(first)
                }
            }
            Tok::LBracket => {
                let mut items = Vec::new();
                if *self.peek() != Tok::RBracket {
                    loop {
                        items.push(self.parse_or()?);
                        if *self.peek() == Tok::Comma {
                            self.bump();
                            if *self.peek() == Tok::RBracket {
                                break;
                            }
                        } else {
                            break;
                        }
                    }
                }
                if *self.peek() != Tok::RBracket {
                    return Err("Expected ']' to close list in condition".to_string());
                }
                self.bump();
                Ok(Value::Array(items))
            }
            other => Err(format!("Unexpected token in condition: {:?}", other)),
        }
    }
}

/// Safely evaluates deterministic boolean expressions without `eval`.
pub fn evaluate_condition(expr: &str, scope: &Value) -> Result<bool, String> {
    let raw = expr.trim();
    if raw.is_empty() {
        return Ok(false);
    }
    let mut vars_map: HashMap<String, Value> = HashMap::new();
    let prepared = expr_re().replace_all(raw, |caps: &regex::Captures<'_>| {
        let var_name = format!("__v{}", vars_map.len());
        vars_map.insert(var_name.clone(), lookup_path(&caps[1], scope));
        var_name
    });
    let toks = tokenize_cond(&prepared)?;
    let mut parser = CondParser {
        toks,
        pos: 0,
        vars_map: &vars_map,
        scope,
    };
    let val = parser.parse_or()?;
    if *parser.peek() != Tok::Eof {
        return Err(format!("Unexpected trailing token: {:?}", parser.peek()));
    }
    Ok(val_truthy(&val))
}

// =========================================================================
// Static Validator
// =========================================================================

fn node_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z][a-zA-Z0-9_-]{0,63}$").expect("node_id regex"))
}

fn types_compatible(src: PortType, dst: PortType) -> bool {
    if dst == PortType::Any || src == PortType::Any {
        return true;
    }
    match dst {
        PortType::Any => true,
        PortType::String => matches!(
            src,
            PortType::String | PortType::FilePath | PortType::DirPath | PortType::Enum | PortType::Any
        ),
        PortType::FilePath => matches!(
            src,
            PortType::FilePath | PortType::String | PortType::ArtifactRef | PortType::ReportRef | PortType::Any
        ),
        PortType::DirPath => matches!(src, PortType::DirPath | PortType::String | PortType::Any),
        PortType::Number => matches!(src, PortType::Number | PortType::Any),
        PortType::Boolean => matches!(src, PortType::Boolean | PortType::Any),
        PortType::Enum => matches!(src, PortType::Enum | PortType::String | PortType::Any),
        PortType::Json => matches!(src, PortType::Json | PortType::Any),
        PortType::ArtifactRef | PortType::ReportRef => matches!(
            src,
            PortType::ArtifactRef | PortType::ReportRef | PortType::FilePath | PortType::String | PortType::Any
        ),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ValidationIssue {
    pub severity: String,
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edge_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ValidationResult {
    pub valid: bool,
    pub issues: Vec<ValidationIssue>,
}

fn issue(
    severity: &str,
    code: &str,
    message: String,
    node_id: Option<&str>,
    edge_id: Option<&str>,
    port_key: Option<&str>,
) -> ValidationIssue {
    ValidationIssue {
        severity: severity.to_string(),
        code: code.to_string(),
        message,
        node_id: node_id.map(String::from),
        edge_id: edge_id.map(String::from),
        port_key: port_key.map(String::from),
    }
}

pub fn validate_graph(
    graph: &GraphIR,
    root_dir: Option<&Path>,
    available_skills: Option<&HashSet<String>>,
    available_tools: Option<&HashSet<String>>,
    available_providers: Option<&HashSet<String>>,
) -> ValidationResult {
    let mut issues = Vec::new();
    let (sv_major, sv_minor) = parse_schema_major_minor(&graph.schema_version);
    let (cur_major, cur_minor) = parse_schema_major_minor(CURRENT_GRAPH_SCHEMA_VERSION);
    if sv_major > cur_major {
        issues.push(issue(
            "warning",
            "UNSUPPORTED_SCHEMA_MAJOR",
            format!(
                "该工作流由更高主版本 Schema (v{}) 创建，当前引擎支持 v{}；保存时将保留未知扩展字段，但建议升级 Orlo 后再编辑结构。",
                graph.schema_version, CURRENT_GRAPH_SCHEMA_VERSION
            ),
            None,
            None,
            None,
        ));
    } else if sv_major == cur_major && sv_minor > cur_minor {
        issues.push(issue(
            "warning",
            "NEWER_SCHEMA_MINOR",
            format!(
                "该工作流采用较新次版本 Schema (v{}，当前内置 v{})，未知扩展字段将在加载与保存时自动无损保留。",
                graph.schema_version, CURRENT_GRAPH_SCHEMA_VERSION
            ),
            None,
            None,
            None,
        ));
    }
    if graph.id.is_empty() || !node_id_re().is_match(&graph.id) {
        issues.push(issue(
            "error",
            "INVALID_GRAPH_ID",
            format!("工作流 ID 无效：{}", graph.id),
            None,
            None,
            None,
        ));
    }
    let wp_mode = graph.workspace_policy.mode.trim();
    if !wp_mode.is_empty() && wp_mode != "isolated" && wp_mode != "external_bound" {
        issues.push(issue(
            "warning",
            "UNKNOWN_WORKSPACE_POLICY_MODE",
            format!(
                "未知的 workspace_policy.mode：'{}'（仅支持 'isolated' 或 'external_bound'）",
                wp_mode
            ),
            None,
            None,
            None,
        ));
    }
    if wp_mode == "external_bound"
        && graph.workspace_policy.workspace_dir_expr.trim().is_empty()
        && graph.workspace_policy.readonly_paths.is_empty()
        && graph.workspace_policy.writable_paths.is_empty()
    {
        issues.push(issue(
            "warning",
            "EMPTY_EXTERNAL_WORKSPACE_POLICY",
            "workspace_policy.mode 为 external_bound，但未声明 workspace_dir_expr / readonly_paths / writable_paths".to_string(),
            None,
            None,
            None,
        ));
    }

    if graph.nodes.is_empty() {
        issues.push(issue(
            "error",
            "EMPTY_GRAPH",
            "工作流至少需要一个节点".to_string(),
            None,
            None,
            None,
        ));
        return ValidationResult {
            valid: false,
            issues,
        };
    }

    let mut nodes_by_id: HashMap<&str, &GraphNode> = HashMap::new();
    for n in &graph.nodes {
        if !node_id_re().is_match(&n.id) {
            issues.push(issue(
                "error",
                "INVALID_NODE_ID",
                format!("节点 ID 非法：{}", n.id),
                Some(&n.id),
                None,
                None,
            ));
        }
        if nodes_by_id.contains_key(n.id.as_str()) {
            issues.push(issue(
                "error",
                "DUPLICATE_NODE_ID",
                format!("重复节点 ID：{}", n.id),
                Some(&n.id),
                None,
                None,
            ));
        }
        nodes_by_id.insert(n.id.as_str(), n);
    }

    let mut adj: HashMap<&str, Vec<&str>> = nodes_by_id.keys().map(|&k| (k, Vec::new())).collect();
    let mut incoming_data_ports: HashSet<(&str, &str)> = HashSet::new();

    for e in &graph.edges {
        if !nodes_by_id.contains_key(e.source.as_str())
            || !nodes_by_id.contains_key(e.target.as_str())
        {
            issues.push(issue(
                "error",
                "DANGLING_EDGE",
                format!("连线 {} 引用了不存在的节点 ({} -> {})", e.id, e.source, e.target),
                None,
                Some(&e.id),
                None,
            ));
            continue;
        }
        if e.source == e.target {
            issues.push(issue(
                "error",
                "SELF_LOOP",
                format!("节点 {} 不能直接连向自身", e.source),
                Some(&e.source),
                Some(&e.id),
                None,
            ));
            continue;
        }
        if e.kind == EdgeKind::Rework {
            let src_node = nodes_by_id[e.source.as_str()];
            if !matches!(
                src_node.kind,
                NodeKind::Gate | NodeKind::Condition | NodeKind::AgentRouter
            ) {
                issues.push(issue(
                    "error",
                    "INVALID_REWORK_SOURCE",
                    "仅 Gate、Condition 或 AI 路由节点允许发出打回循环边 (rework)".to_string(),
                    Some(&e.source),
                    Some(&e.id),
                    None,
                ));
            }
            let max_rw = src_node
                .config
                .get("max_reworks")
                .and_then(|v| v.as_i64())
                .unwrap_or(3);
            if !(1..=20).contains(&max_rw) {
                issues.push(issue(
                    "error",
                    "UNBOUNDED_REWORK",
                    "打回循环必须设置合理的 max_reworks 上限 (1..20)".to_string(),
                    Some(&e.source),
                    Some(&e.id),
                    None,
                ));
            }
        } else {
            adj.entry(e.source.as_str())
                .or_default()
                .push(e.target.as_str());
        }

        if e.kind == EdgeKind::Data {
            if let (Some(sp), Some(tp)) = (&e.source_port, &e.target_port) {
                if !sp.is_empty() && !tp.is_empty() {
                    incoming_data_ports.insert((e.target.as_str(), tp.as_str()));
                    let src_node = nodes_by_id[e.source.as_str()];
                    let dst_node = nodes_by_id[e.target.as_str()];
                    let src_port = src_node.outputs.iter().find(|p| p.key == *sp);
                    let dst_port = dst_node.input_ports.iter().find(|p| p.key == *tp);
                    if let (Some(sp_def), Some(dp_def)) = (src_port, dst_port) {
                        if !types_compatible(sp_def.port_type, dp_def.port_type) {
                            issues.push(issue(
                                "error",
                                "PORT_TYPE_MISMATCH",
                                format!(
                                    "端口类型不匹配：{}.{} ({}) -> {}.{} ({})",
                                    e.source,
                                    sp,
                                    sp_def.port_type.as_str(),
                                    e.target,
                                    tp,
                                    dp_def.port_type.as_str()
                                ),
                                Some(&e.target),
                                Some(&e.id),
                                Some(tp),
                            ));
                        }
                    }
                }
            }
        }
    }

    // 3-color DFS cycle detection on non-rework edges
    let mut color: HashMap<&str, u8> = nodes_by_id.keys().map(|&k| (k, 0u8)).collect();
    fn dfs<'a>(
        u: &'a str,
        adj: &HashMap<&'a str, Vec<&'a str>>,
        color: &mut HashMap<&'a str, u8>,
        issues: &mut Vec<ValidationIssue>,
    ) {
        color.insert(u, 1);
        if let Some(nbrs) = adj.get(u) {
            for &v in nbrs {
                match color.get(v).copied().unwrap_or(0) {
                    1 => issues.push(issue(
                        "error",
                        "CYCLE_DETECTED",
                        format!("检测到非法的控制/数据环路（涉及节点 {} -> {}）；如需打回请使用 rework 边", u, v),
                        Some(v),
                        None,
                        None,
                    )),
                    0 => dfs(v, adj, color, issues),
                    _ => {}
                }
            }
        }
        color.insert(u, 2);
    }
    let ordered_nids: Vec<&str> = graph.nodes.iter().map(|n| n.id.as_str()).collect();
    for nid in ordered_nids {
        if color.get(nid).copied().unwrap_or(0) == 0 {
            dfs(nid, &adj, &mut color, &mut issues);
        }
    }

    // Per-node checks
    for n in &graph.nodes {
        for port in &n.input_ports {
            let bound_in_inputs = n
                .inputs
                .get(&port.key)
                .map(|v| !v.is_null() && v.as_str() != Some(""))
                .unwrap_or(false);
            let bound_edge = incoming_data_ports.contains(&(n.id.as_str(), port.key.as_str()));
            let has_default = !port.default.is_null();
            if port.required && !(bound_in_inputs || bound_edge || has_default) {
                issues.push(issue(
                    "error",
                    "MISSING_REQUIRED_INPUT",
                    format!("节点「{}」的必填输入端口 `{}` 未绑定上游数据也无默认值", n.name, port.key),
                    Some(&n.id),
                    None,
                    Some(&port.key),
                ));
            }
        }

        let probe_tree = json!({ "inputs": n.inputs, "config": n.config });
        for ref_path in extract_template_paths(&probe_tree) {
            let parts: Vec<&str> = ref_path.split('.').collect();
            if parts.first() == Some(&"nodes") && parts.len() >= 2 {
                let ref_nid = parts[1];
                if !nodes_by_id.contains_key(ref_nid) {
                    issues.push(issue(
                        "error",
                        "UNKNOWN_NODE_REF",
                        format!("模板变量 `{{{{{}}}}}` 引用了不存在的节点 `{}`", ref_path, ref_nid),
                        Some(&n.id),
                        None,
                        None,
                    ));
                } else if ref_nid == n.id {
                    issues.push(issue(
                        "error",
                        "SELF_REF",
                        format!("模板变量 `{{{{{}}}}}` 不能引用自身输出", ref_path),
                        Some(&n.id),
                        None,
                        None,
                    ));
                }
            }
        }

        let is_dynamic_provider_ref = |raw: &str| -> bool {
            let clean = raw.trim();
            matches!(clean, "role" | "auto") || (clean.contains("{{") && clean.contains("}}"))
        };

        match n.kind {
            NodeKind::AgentSkill => {
                let pid = n.config.get("provider_id").and_then(|v| v.as_str()).unwrap_or("");
                if let Some(provs) = available_providers {
                    if !pid.is_empty() && !is_dynamic_provider_ref(pid) && !provs.contains(pid) {
                        issues.push(issue(
                            "warning",
                            "UNKNOWN_PROVIDER",
                            format!("ACP Provider `{}` 未在 registry/harnesses.json 注册", pid),
                            Some(&n.id),
                            None,
                            None,
                        ));
                    }
                }
                if let Some(sk_arr) = n.config.get("skills").and_then(|v| v.as_array()) {
                    if let Some(sks) = available_skills {
                        for sk in sk_arr {
                            if let Some(sk_name) = sk.as_str() {
                                if !sks.contains(sk_name) {
                                    issues.push(issue(
                                        "warning",
                                        "SKILL_NOT_FOUND",
                                        format!("引用的 Skill `{}` 未在本机 Skill 目录中发现", sk_name),
                                        Some(&n.id),
                                        None,
                                        None,
                                    ));
                                }
                            }
                        }
                    }
                }
                let has_prompt = n
                    .config
                    .get("prompt_template")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.is_empty())
                    .unwrap_or(false);
                let has_skills = n
                    .config
                    .get("skills")
                    .and_then(|v| v.as_array())
                    .map(|a| !a.is_empty())
                    .unwrap_or(false);
                if !has_prompt && !has_skills {
                    issues.push(issue(
                        "error",
                        "EMPTY_AGENT_TASK",
                        format!("AI/Skill 节点「{}」必须配置 prompt_template 或挂载至少一个 Skill", n.name),
                        Some(&n.id),
                        None,
                        None,
                    ));
                }
            }
            NodeKind::AgentRouter => {
                let pid = n.config.get("provider_id").and_then(|v| v.as_str()).unwrap_or("");
                if let Some(provs) = available_providers {
                    if !pid.is_empty() && !is_dynamic_provider_ref(pid) && !provs.contains(pid) {
                        issues.push(issue(
                            "warning",
                            "UNKNOWN_PROVIDER",
                            format!("ACP Provider `{}` 未在 registry/harnesses.json 注册", pid),
                            Some(&n.id),
                            None,
                            None,
                        ));
                    }
                }
                let has_routes = n
                    .config
                    .get("routes")
                    .and_then(|v| v.as_array())
                    .map(|a| !a.is_empty())
                    .unwrap_or(false);
                let has_default = n
                    .config
                    .get("default_handle")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.is_empty())
                    .unwrap_or(false);
                if !has_routes && !has_default {
                    issues.push(issue(
                        "error",
                        "EMPTY_ROUTER_ROUTES",
                        format!("AI 路由节点「{}」至少需要配置 1 条语义路由分支 (routes)", n.name),
                        Some(&n.id),
                        None,
                        None,
                    ));
                }
            }
            NodeKind::Foreach => {
                let has_items_expr = n
                    .config
                    .get("items_expr")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.is_empty())
                    .unwrap_or(false);
                let has_items = n
                    .config
                    .get("items")
                    .and_then(|v| v.as_array())
                    .map(|a| !a.is_empty())
                    .unwrap_or(false);
                if !has_items_expr && !has_items {
                    issues.push(issue(
                        "error",
                        "MISSING_FOREACH_ITEMS",
                        format!("并行扇出节点「{}」必须配置 items_expr 或 items 列表", n.name),
                        Some(&n.id),
                        None,
                        None,
                    ));
                }
                let mc = n
                    .config
                    .get("max_concurrency")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(3);
                if !(1..=12).contains(&mc) {
                    issues.push(issue(
                        "error",
                        "INVALID_CONCURRENCY",
                        format!("并行扇出并发上限 max_concurrency 应在 1..12 之间（当前 {}）", mc),
                        Some(&n.id),
                        None,
                        None,
                    ));
                }
                if n.config
                    .get("worker_kind")
                    .and_then(|v| v.as_str())
                    .unwrap_or("agent_skill")
                    == "agent_skill"
                {
                    if let Some(provs) = available_providers {
                        let pid = n.config.get("provider_id").and_then(|v| v.as_str()).unwrap_or("");
                        if !pid.is_empty() && !is_dynamic_provider_ref(pid) && !provs.contains(pid) {
                            issues.push(issue(
                                "warning",
                                "UNKNOWN_PROVIDER",
                                format!("并行 Worker ACP Provider `{}` 未注册", pid),
                                Some(&n.id),
                                None,
                                None,
                            ));
                        }
                        if let Some(pool) = n.config.get("provider_pool").and_then(|v| v.as_array())
                        {
                            for pp in pool {
                                if let Some(ps) = pp.as_str() {
                                    if !is_dynamic_provider_ref(ps) && !provs.contains(ps) {
                                        issues.push(issue(
                                            "warning",
                                            "UNKNOWN_PROVIDER",
                                            format!("并行池中的 ACP Provider `{}` 未注册", ps),
                                            Some(&n.id),
                                            None,
                                            None,
                                        ));
                                    }
                                }
                            }
                        }
                    }
                }
            }
            NodeKind::McpTool => {
                let tid = n.config.get("tool_id").and_then(|v| v.as_str()).unwrap_or("");
                if tid.is_empty() {
                    issues.push(issue(
                        "error",
                        "MISSING_TOOL_ID",
                        format!("MCP/工具节点「{}」未指定 tool_id", n.name),
                        Some(&n.id),
                        None,
                        None,
                    ));
                } else if let Some(tools) = available_tools {
                    if !tools.contains(tid) {
                        issues.push(issue(
                            "warning",
                            "UNKNOWN_TOOL_ID",
                            format!("工具 `{}` 未在 registry/tools.json 注册", tid),
                            Some(&n.id),
                            None,
                            None,
                        ));
                    }
                }
            }
            NodeKind::Script => {
                let has_exec = [
                    "python_script",
                    "command",
                    "callable_ref",
                    "inline_python",
                    "builtin_op",
                ]
                .iter()
                .any(|k| {
                    n.config
                        .get(*k)
                        .and_then(|v| v.as_str())
                        .map(|s| !s.is_empty())
                        .unwrap_or(false)
                });
                if !has_exec {
                    issues.push(issue(
                        "error",
                        "EMPTY_SCRIPT_NODE",
                        format!(
                            "脚本节点「{}」未配置 builtin_op / python_script / command / inline_python",
                            n.name
                        ),
                        Some(&n.id),
                        None,
                        None,
                    ));
                }
                if let (Some(rd), Some(sp)) = (
                    root_dir,
                    n.config
                        .get("python_script")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty() && !s.contains("{{")),
                ) {
                    let p = PathBuf::from(sp);
                    let resolved = if p.is_absolute() { p } else { rd.join(p) };
                    if !resolved.is_file() {
                        issues.push(issue(
                            "warning",
                            "SCRIPT_FILE_MISSING",
                            format!("本地脚本文件不存在：{}", sp),
                            Some(&n.id),
                            None,
                            None,
                        ));
                    }
                }
                if let Some(sh) = n.config.get("self_heal").and_then(|v| v.as_object()) {
                    if sh.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false) {
                        let mr = sh.get("max_rounds").and_then(|v| v.as_i64()).unwrap_or(2);
                        if !(1..=5).contains(&mr) {
                            issues.push(issue(
                                "error",
                                "INVALID_SELF_HEAL_ROUNDS",
                                format!("AI 自愈最大轮次 max_rounds 应在 1..5 之间（当前 {}）", mr),
                                Some(&n.id),
                                None,
                                None,
                            ));
                        }
                    }
                }
            }
            NodeKind::BotUnit => {
                let max_depth = n
                    .config
                    .get("max_depth")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(3);
                if !(0..=16).contains(&max_depth) {
                    issues.push(issue(
                        "error",
                        "INVALID_BOT_MAX_DEPTH",
                        format!("Bot 节点「{}」的 max_depth 应在 0..16 之间（当前 {}）", n.name, max_depth),
                        Some(&n.id),
                        None,
                        None,
                    ));
                }
                let max_fanout = n
                    .config
                    .get("max_fanout")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(5);
                if !(0..=64).contains(&max_fanout) {
                    issues.push(issue(
                        "error",
                        "INVALID_BOT_MAX_FANOUT",
                        format!("Bot 节点「{}」的 max_fanout 应在 0..64 之间（当前 {}）", n.name, max_fanout),
                        Some(&n.id),
                        None,
                        None,
                    ));
                }
                let mode = n
                    .config
                    .get("inheritance_mode")
                    .and_then(|v| v.as_str())
                    .unwrap_or("narrow_only");
                if !matches!(mode, "narrow_only" | "inherit_all" | "explicit_overlay") {
                    issues.push(issue(
                        "warning",
                        "UNKNOWN_INHERITANCE_MODE",
                        format!("Bot 节点「{}」的工具继承模式 `{}` 无效，将回退为 narrow_only", n.name, mode),
                        Some(&n.id),
                        None,
                        None,
                    ));
                }
            }
            _ => {}
        }
    }

    let mut seen_groups = HashSet::new();
    for g in &graph.groups {
        if !seen_groups.insert(g.id.clone()) {
            issues.push(issue(
                "error",
                "DUPLICATE_GROUP_ID",
                format!("重复的 Bot 分组 ID：{}", g.id),
                None,
                None,
                None,
            ));
        }
        for mid in &g.member_node_ids {
            if !nodes_by_id.contains_key(mid.as_str()) {
                issues.push(issue(
                    "warning",
                    "UNKNOWN_GROUP_MEMBER",
                    format!("分组「{}」引用了不存在的节点 `{}`", g.name, mid),
                    Some(mid),
                    None,
                    None,
                ));
            }
        }
    }

    let valid = !issues.iter().any(|i| i.severity == "error");
    ValidationResult { valid, issues }
}

// =========================================================================
// Atomic Patcher & Auto-Layout
// =========================================================================

pub fn auto_layout_graph(graph: &mut GraphIR) {
    let (_, stage_map, _) = graph.compute_dag();
    let mut cols: BTreeMap<usize, Vec<String>> = BTreeMap::new();
    for n in &graph.nodes {
        let col = stage_map.get(&n.id).copied().unwrap_or(0);
        cols.entry(col).or_default().push(n.id.clone());
    }
    let mut positions = HashMap::new();
    for (col, arr) in cols {
        let total_h = (arr.len().saturating_sub(1)) as f64 * 200.0;
        for (idx, nid) in arr.into_iter().enumerate() {
            let mut xy = HashMap::new();
            xy.insert("x".to_string(), ((50.0 + col as f64 * 320.0) * 10.0).round() / 10.0);
            xy.insert(
                "y".to_string(),
                ((200.0 - total_h / 2.0 + idx as f64 * 200.0) * 10.0).round() / 10.0,
            );
            positions.insert(nid, xy);
        }
    }
    graph.ui.positions = positions;
}

pub fn apply_graph_patch(base_graph: &GraphIR, payload: &Value) -> Result<(GraphIR, Value), String> {
    let Some(obj) = payload.as_object() else {
        return Err("Graph patch payload must be a JSON object".to_string());
    };

    if let Some(rep_val) = obj.get("replace_graph").filter(|v| v.is_object()) {
        let mut raw = rep_val.clone();
        if let Some(rm) = raw.as_object_mut() {
            rm.entry("id".to_string())
                .or_insert_with(|| json!(base_graph.id));
            rm.entry("schema_version".to_string())
                .or_insert_with(|| json!("2.0"));
            rm.insert("source_format".to_string(), json!("graph_json"));
            rm.insert("editable".to_string(), json!(true));
        }
        let mut replaced: GraphIR = serde_json::from_value(raw)
            .map_err(|e| format!("Invalid replace_graph payload: {}", e))?;
        if replaced.ui.positions.is_empty() {
            auto_layout_graph(&mut replaced);
        }
        let base_ids: HashSet<&str> = base_graph.nodes.iter().map(|n| n.id.as_str()).collect();
        let rep_ids: HashSet<&str> = replaced.nodes.iter().map(|n| n.id.as_str()).collect();
        let added_nodes: Vec<String> = replaced
            .nodes
            .iter()
            .filter(|n| !base_ids.contains(n.id.as_str()))
            .map(|n| n.id.clone())
            .collect();
        let updated_nodes: Vec<String> = replaced
            .nodes
            .iter()
            .filter(|n| base_ids.contains(n.id.as_str()))
            .map(|n| n.id.clone())
            .collect();
        let deleted_nodes: Vec<String> = base_graph
            .nodes
            .iter()
            .filter(|n| !rep_ids.contains(n.id.as_str()))
            .map(|n| n.id.clone())
            .collect();
        let added_edges: Vec<String> = replaced.edges.iter().map(|e| e.id.clone()).collect();
        let nc = replaced.nodes.len();
        let ec = replaced.edges.len();
        return Ok((
            replaced,
            json!({
                "replaced": true,
                "added_nodes": added_nodes,
                "updated_nodes": updated_nodes,
                "deleted_nodes": deleted_nodes,
                "added_edges": added_edges,
                "deleted_edges": [],
                "node_count": nc,
                "edge_count": ec,
                "summary_text": format!("重构整张工作流：{} 个节点、{} 条连线", nc, ec),
            }),
        ));
    }

    let ops = obj
        .get("ops")
        .and_then(|v| v.as_array())
        .filter(|a| !a.is_empty())
        .ok_or_else(|| {
            "Graph patch must provide either `replace_graph` or a non-empty `ops` list".to_string()
        })?;

    let mut next_graph = base_graph.clone();
    let mut added_nodes: Vec<String> = Vec::new();
    let mut updated_nodes: Vec<String> = Vec::new();
    let mut deleted_nodes: Vec<String> = Vec::new();
    let mut added_edges: Vec<String> = Vec::new();
    let mut deleted_edges: Vec<String> = Vec::new();
    let mut need_layout = false;

    for raw_op in ops {
        let Some(op_obj) = raw_op.as_object() else {
            continue;
        };
        let op = op_obj
            .get("op")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        match op.as_str() {
            "add_node" => {
                let Some(node_val) = op_obj.get("node").filter(|v| v.is_object()) else {
                    continue;
                };
                let node: GraphNode = serde_json::from_value(node_val.clone())
                    .map_err(|e| format!("Invalid add_node payload: {}", e))?;
                let nid = node.id.clone();
                if let Some(pos) = next_graph.nodes.iter().position(|n| n.id == nid) {
                    next_graph.nodes[pos] = node;
                    updated_nodes.push(nid.clone());
                } else {
                    next_graph.nodes.push(node);
                    added_nodes.push(nid.clone());
                }
                if let Some(p) = op_obj.get("position").and_then(|v| v.as_object()) {
                    if let (Some(x), Some(y)) = (
                        p.get("x").and_then(|v| v.as_f64()),
                        p.get("y").and_then(|v| v.as_f64()),
                    ) {
                        let mut xy = HashMap::new();
                        xy.insert("x".to_string(), x);
                        xy.insert("y".to_string(), y);
                        next_graph.ui.positions.insert(nid, xy);
                    } else {
                        need_layout = true;
                    }
                } else {
                    need_layout = true;
                }
            }
            "update_node" => {
                let nid = op_obj
                    .get("node_id")
                    .or_else(|| op_obj.get("id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let Some(patch) = op_obj.get("patch").and_then(|v| v.as_object()) else {
                    continue;
                };
                if nid.is_empty() {
                    continue;
                }
                if let Some(existing) = next_graph.nodes.iter_mut().find(|n| n.id == nid) {
                    let mut merged = serde_json::to_value(&*existing).unwrap_or_else(|_| json!({}));
                    if let Some(mm) = merged.as_object_mut() {
                        for (k, v) in patch {
                            if (k == "config" || k == "inputs") && v.is_object() {
                                if let Some(cur) = mm.get_mut(k).and_then(|x| x.as_object_mut()) {
                                    for (ck, cv) in v.as_object().expect("obj") {
                                        cur.insert(ck.clone(), cv.clone());
                                    }
                                    continue;
                                }
                            }
                            mm.insert(k.clone(), v.clone());
                        }
                    }
                    let updated: GraphNode = serde_json::from_value(merged)
                        .map_err(|e| format!("Invalid update_node result for {}: {}", nid, e))?;
                    *existing = updated;
                    updated_nodes.push(nid.to_string());
                }
            }
            "delete_node" => {
                let nid = op_obj
                    .get("node_id")
                    .or_else(|| op_obj.get("id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if nid.is_empty() {
                    continue;
                }
                let before = next_graph.nodes.len();
                next_graph.nodes.retain(|n| n.id != nid);
                if next_graph.nodes.len() < before {
                    deleted_nodes.push(nid.to_string());
                }
                next_graph
                    .edges
                    .retain(|e| e.source != nid && e.target != nid);
                next_graph.ui.positions.remove(nid);
            }
            "add_edge" => {
                let Some(edge_raw) = op_obj.get("edge").and_then(|v| v.as_object()) else {
                    continue;
                };
                let mut er = edge_raw.clone();
                if er
                    .get("id")
                    .and_then(|v| v.as_str())
                    .map(|s| s.is_empty())
                    .unwrap_or(true)
                {
                    let src = er.get("source").and_then(|v| v.as_str()).unwrap_or("a");
                    let dst = er.get("target").and_then(|v| v.as_str()).unwrap_or("b");
                    let short = &uuid::Uuid::new_v4().simple().to_string()[..4];
                    er.insert("id".to_string(), json!(format!("e_{}_{}_{}", src, dst, short)));
                }
                let edge: GraphEdge = serde_json::from_value(Value::Object(er))
                    .map_err(|e| format!("Invalid add_edge payload: {}", e))?;
                let eid = edge.id.clone();
                next_graph.edges.retain(|e| e.id != eid);
                next_graph.edges.push(edge);
                added_edges.push(eid);
            }
            "update_edge" => {
                let eid = op_obj
                    .get("edge_id")
                    .or_else(|| op_obj.get("id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let Some(patch) = op_obj.get("patch").and_then(|v| v.as_object()) else {
                    continue;
                };
                if let Some(existing) = next_graph.edges.iter_mut().find(|e| e.id == eid) {
                    let mut merged = serde_json::to_value(&*existing).unwrap_or_else(|_| json!({}));
                    if let Some(mm) = merged.as_object_mut() {
                        for (k, v) in patch {
                            mm.insert(k.clone(), v.clone());
                        }
                    }
                    let updated: GraphEdge = serde_json::from_value(merged)
                        .map_err(|e| format!("Invalid update_edge result: {}", e))?;
                    *existing = updated;
                }
            }
            "delete_edge" => {
                let eid = op_obj
                    .get("edge_id")
                    .or_else(|| op_obj.get("id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if eid.is_empty() {
                    continue;
                }
                let before = next_graph.edges.len();
                next_graph.edges.retain(|e| e.id != eid);
                if next_graph.edges.len() < before {
                    deleted_edges.push(eid.to_string());
                }
            }
            "update_meta" => {
                if let Some(patch) = op_obj.get("patch").and_then(|v| v.as_object()) {
                    if let Some(v) = patch.get("name").and_then(|x| x.as_str()) {
                        next_graph.name = v.to_string();
                    }
                    if let Some(v) = patch.get("description").and_then(|x| x.as_str()) {
                        next_graph.description = v.to_string();
                    }
                    if let Some(v) = patch.get("version").and_then(|x| x.as_str()) {
                        next_graph.version = v.to_string();
                    }
                    if let Some(v) = patch.get("tags").and_then(|x| x.as_array()) {
                        next_graph.tags = v
                            .iter()
                            .filter_map(|t| t.as_str().map(String::from))
                            .collect();
                    }
                    if let Some(v) = patch.get("session_strategy").and_then(|x| x.as_str()) {
                        next_graph.session_strategy = v.to_string();
                    }
                    if let Some(wp) = patch.get("workspace_policy").and_then(|x| x.as_object()) {
                        let mut merged = serde_json::to_value(&next_graph.workspace_policy)
                            .unwrap_or_else(|_| json!({}));
                        if let Some(mm) = merged.as_object_mut() {
                            for (k, v) in wp {
                                mm.insert(k.clone(), v.clone());
                            }
                        }
                        if let Ok(parsed) = serde_json::from_value(merged) {
                            next_graph.workspace_policy = parsed;
                        }
                    }
                }
            }
            "auto_layout" => {
                need_layout = true;
            }
            _ => {}
        }
    }

    if need_layout
        || obj
            .get("auto_layout")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
    {
        auto_layout_graph(&mut next_graph);
    }

    let mut parts: Vec<String> = Vec::new();
    if !added_nodes.is_empty() {
        parts.push(format!("+{} 节点", added_nodes.len()));
    }
    if !updated_nodes.is_empty() {
        parts.push(format!("~{} 修改", updated_nodes.len()));
    }
    if !deleted_nodes.is_empty() {
        parts.push(format!("-{} 删除", deleted_nodes.len()));
    }
    if !added_edges.is_empty() {
        parts.push(format!("+{} 连线", added_edges.len()));
    }
    if !deleted_edges.is_empty() {
        parts.push(format!("-{} 删线", deleted_edges.len()));
    }

    let summary = json!({
        "replaced": false,
        "added_nodes": added_nodes,
        "updated_nodes": updated_nodes,
        "deleted_nodes": deleted_nodes,
        "added_edges": added_edges,
        "deleted_edges": deleted_edges,
        "node_count": next_graph.nodes.len(),
        "edge_count": next_graph.edges.len(),
        "summary_text": if parts.is_empty() { "画布元信息更新".to_string() } else { parts.join(" · ") },
    });
    Ok((next_graph, summary))
}

// =========================================================================
// Persistence, Legacy Python Projection, Discovery & Scaffold
// =========================================================================

fn extract_py_str_field(text: &str, field: &str) -> Option<String> {
    let pat = format!(r#"(?m)^\s*{}\s*=\s*["']([^"'\n]+)["']"#, regex::escape(field));
    Regex::new(&pat)
        .ok()
        .and_then(|re| re.captures(text).map(|c| c[1].to_string()))
}

fn project_python_workflow_to_graph(wf_id: &str, path: &Path) -> GraphIR {
    let text = fs::read_to_string(path).unwrap_or_default();
    let name = extract_py_str_field(&text, "name").unwrap_or_else(|| wf_id.to_string());
    let description = extract_py_str_field(&text, "description")
        .unwrap_or_else(|| "Python 历史工作流（只读投影，可在 Batch 8 迁移或用 Studio 重构）".to_string());
    let version = extract_py_str_field(&text, "version").unwrap_or_else(|| "1.0".to_string());

    let step_re = Regex::new(
        r#"(?s)StepDef\s*\(\s*.*?id\s*=\s*["']([^"']+)["']\s*,.*?name\s*=\s*["']([^"']+)["']"#,
    )
    .ok();
    let mut nodes: Vec<GraphNode> = Vec::new();
    let mut edges: Vec<GraphEdge> = Vec::new();
    let mut positions: HashMap<String, HashMap<String, f64>> = HashMap::new();

    if let Some(re) = step_re {
        let mut prev: Option<String> = None;
        for (idx, caps) in re.captures_iter(&text).enumerate() {
            let sid = caps[1].to_string();
            let sname = caps[2].to_string();
            let is_l2 = text
                .get(caps.get(0).map(|m| m.start()).unwrap_or(0)..)
                .and_then(|s| s.get(..320.min(s.len())))
                .map(|s| s.contains("RiskLevel.L2"))
                .unwrap_or(false);
            let mut cfg = Map::new();
            cfg.insert("python_legacy".to_string(), json!(true));
            nodes.push(GraphNode {
                id: sid.clone(),
                kind: if is_l2 {
                    NodeKind::Gate
                } else {
                    NodeKind::Script
                },
                name: sname,
                description: String::new(),
                risk: if is_l2 { RiskLevel::L2 } else { RiskLevel::L0 },
                inputs: Map::new(),
                input_ports: Vec::new(),
                outputs: Vec::new(),
                config: cfg,
                extra: BTreeMap::new(),
            });
            let mut xy = HashMap::new();
            xy.insert("x".to_string(), 60.0 + idx as f64 * 280.0);
            xy.insert("y".to_string(), 140.0);
            positions.insert(sid.clone(), xy);
            if let Some(ref p) = prev {
                edges.push(GraphEdge {
                    id: format!("e_{}_{}", p, sid),
                    source: p.clone(),
                    target: sid.clone(),
                    source_port: None,
                    target_port: None,
                    source_handle: None,
                    target_handle: None,
                    kind: EdgeKind::Control,
                    label: String::new(),
                    extra: BTreeMap::new(),
                });
            }
            prev = Some(sid);
        }
    }

    // Validator-safe synthetic input node (never `__input__`)
    if nodes.is_empty() {
        let mut cfg = Map::new();
        cfg.insert("python_legacy".to_string(), json!(true));
        nodes.push(GraphNode {
            id: "workflow_input".to_string(),
            kind: NodeKind::Input,
            name: "输入参数".to_string(),
            description: "Python 工作流参数入口".to_string(),
            risk: RiskLevel::L0,
            inputs: Map::new(),
            input_ports: Vec::new(),
            outputs: Vec::new(),
            config: Map::new(),
            extra: BTreeMap::new(),
        });
        nodes.push(GraphNode {
            id: "legacy_python_body".to_string(),
            kind: NodeKind::Script,
            name: name.clone(),
            description: description.clone(),
            risk: RiskLevel::L0,
            inputs: Map::new(),
            input_ports: Vec::new(),
            outputs: Vec::new(),
            config: cfg,
            extra: BTreeMap::new(),
        });
        edges.push(GraphEdge {
            id: "e_in_legacy".to_string(),
            source: "workflow_input".to_string(),
            target: "legacy_python_body".to_string(),
            source_port: None,
            target_port: None,
            source_handle: None,
            target_handle: None,
            kind: EdgeKind::Control,
            label: String::new(),
            extra: BTreeMap::new(),
        });
        let mut p1 = HashMap::new();
        p1.insert("x".to_string(), 40.0);
        p1.insert("y".to_string(), 140.0);
        let mut p2 = HashMap::new();
        p2.insert("x".to_string(), 320.0);
        p2.insert("y".to_string(), 140.0);
        positions.insert("workflow_input".to_string(), p1);
        positions.insert("legacy_python_body".to_string(), p2);
    }

    GraphIR {
        schema_version: CURRENT_GRAPH_SCHEMA_VERSION.to_string(),
        id: wf_id.to_string(),
        name,
        version,
        description,
        tags: vec!["python-legacy".to_string()],
        editable: false,
        source_format: "python".to_string(),
        session_strategy: "isolated_per_node".to_string(),
        canvas_mode: "hybrid".to_string(),
        default_tool_packs: Vec::new(),
        default_control_envelope: Map::new(),
        groups: Vec::new(),
        workspace_policy: WorkspacePolicy::default(),
        nodes,
        edges,
        ui: GraphUI {
            positions,
            viewport: default_viewport(),
            extra: BTreeMap::new(),
        },
        extra: BTreeMap::new(),
    }
}

pub fn discover_graphs_and_workflows(data_dir: &Path) -> (Vec<GraphIR>, HashMap<String, String>) {
    let wf_dir = data_dir.join("workflows");
    let mut graphs: Vec<GraphIR> = Vec::new();
    let mut load_errors: HashMap<String, String> = HashMap::new();
    let mut seen: HashSet<String> = HashSet::new();

    let Ok(entries) = fs::read_dir(&wf_dir) else {
        return (graphs, load_errors);
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();

    // 1. Native declarative `*.graph.json` take precedence
    for p in &paths {
        let fname = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
        if !fname.ends_with(".graph.json") || !p.is_file() {
            continue;
        }
        let stem = fname.trim_end_matches(".graph.json");
        match fs::read_to_string(p)
            .map_err(|e| e.to_string())
            .and_then(|txt| parse_graph_str(&txt))
        {
            Ok((mut g, _notes)) => {
                g.source_format = "graph_json".to_string();
                g.editable = true;
                seen.insert(g.id.clone());
                graphs.push(g);
            }
            Err(e) => {
                load_errors.insert(stem.to_string(), e);
            }
        }
    }

    // 2. Read-only projections for legacy `workflows/*.py`
    for p in &paths {
        let fname = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
        if !fname.ends_with(".py") || fname.starts_with('_') || !p.is_file() {
            continue;
        }
        let wf_id = fname.trim_end_matches(".py");
        if seen.contains(wf_id) {
            continue;
        }
        seen.insert(wf_id.to_string());
        graphs.push(project_python_workflow_to_graph(wf_id, p));
    }

    graphs.sort_by(|a, b| a.id.cmp(&b.id));
    (graphs, load_errors)
}

pub fn list_graphs_json(data_dir: &Path) -> Vec<Value> {
    let (graphs, _) = discover_graphs_and_workflows(data_dir);
    graphs
        .into_iter()
        .filter_map(|g| serde_json::to_value(g).ok())
        .collect()
}

pub fn list_workflows_metadata(data_dir: &Path) -> Vec<Value> {
    let (graphs, _) = discover_graphs_and_workflows(data_dir);
    graphs.into_iter().map(|g| g.to_workflow_metadata()).collect()
}

pub fn validate_graph_for_dir(data_dir: &Path, graph: &GraphIR) -> ValidationResult {
    let skills: HashSet<String> = crate::skills::discover_skills(data_dir)
        .into_iter()
        .filter_map(|s| s.get("name").and_then(|v| v.as_str()).map(String::from))
        .collect();
    let tools: HashSet<String> = crate::mcp::load_tools_merged(data_dir).keys().cloned().collect();
    let providers: HashSet<String> = crate::acp::load_providers(data_dir)
        .into_iter()
        .map(|p| p.provider_id)
        .collect();
    validate_graph(
        graph,
        Some(data_dir),
        Some(&skills),
        Some(&tools),
        Some(&providers),
    )
}

pub fn validate_graph_payload(data_dir: &Path, payload: &Value) -> Value {
    match parse_graph_value(payload.clone()) {
        Ok((g, _notes)) => serde_json::to_value(validate_graph_for_dir(data_dir, &g))
            .unwrap_or_else(|_| json!({ "valid": false, "issues": [] })),
        Err(err) => json!({
            "valid": false,
            "issues": [
                {
                    "severity": "error",
                    "code": "SCHEMA_ERROR",
                    "message": err.to_string(),
                }
            ]
        }),
    }
}

pub fn get_graph_with_validation(data_dir: &Path, workflow_id: &str) -> Result<Value, IrError> {
    let (graphs, _) = discover_graphs_and_workflows(data_dir);
    let g = graphs
        .into_iter()
        .find(|g| g.id == workflow_id)
        .ok_or_else(|| IrError::not_found(format!("Workflow graph not found: {}", workflow_id)))?;
    let val = validate_graph_for_dir(data_dir, &g);
    Ok(json!({
        "graph": g,
        "validation": val,
    }))
}

pub fn save_graph(data_dir: &Path, payload: &Value, force_id: Option<&str>) -> Result<Value, IrError> {
    let mut data = payload.clone();
    if let Some(fid) = force_id {
        if let Some(obj) = data.as_object_mut() {
            obj.insert("id".to_string(), json!(fid));
        }
    }
    let (mut g, migration_notes) = parse_graph_value(data)
        .map_err(|e| IrError::bad_request(format!("Invalid GraphIR schema: {}", e)))?;
    if !node_id_re().is_match(&g.id) {
        return Err(IrError::bad_request(format!("工作流 ID 无效：{}", g.id)));
    }
    let wf_dir = data_dir.join("workflows");
    let _ = fs::create_dir_all(&wf_dir);
    let graph_path = wf_dir.join(format!("{}.graph.json", g.id));
    let py_path = wf_dir.join(format!("{}.py", g.id));
    if py_path.is_file() && !graph_path.is_file() && force_id.is_none() {
        return Err(IrError::bad_request(format!(
            "工作流 ID `{}` 与现有 Python 工作流冲突",
            g.id
        )));
    }
    // Preserve a one-time pre-migration backup under `runs/migration_backups/` whenever
    // an on-disk legacy workflow (< 2.0 or missing schema_version) is upgraded on save.
    let mut backup_rel_path: Option<String> = None;
    if graph_path.is_file() {
        if let Ok(existing_raw) = fs::read_to_string(&graph_path) {
            let needs_backup = serde_json::from_str::<Value>(&existing_raw)
                .ok()
                .map(|v| {
                    let old_sv = v
                        .get("schema_version")
                        .and_then(|s| s.as_str())
                        .map(str::trim)
                        .unwrap_or("");
                    old_sv.is_empty() || parse_schema_major_minor(old_sv).0 < 2
                })
                .unwrap_or(false);
            if needs_backup {
                let bak_dir = data_dir.join("runs").join("migration_backups");
                let _ = fs::create_dir_all(&bak_dir);
                let bak_name = format!("{}.pre_v2.graph.json.bak", g.id);
                let bak_path = bak_dir.join(&bak_name);
                if !bak_path.exists() && fs::write(&bak_path, &existing_raw).is_ok() {
                    backup_rel_path = Some(format!("runs/migration_backups/{}", bak_name));
                }
            }
        }
    }
    g.source_format = "graph_json".to_string();
    g.editable = true;
    let val = validate_graph_for_dir(data_dir, &g);
    let text = serde_json::to_string_pretty(&g)
        .map_err(|e| IrError::bad_request(format!("Serialize failed: {}", e)))?;
    fs::write(&graph_path, format!("{}\n", text))
        .map_err(|e| IrError::bad_request(format!("Failed to write graph file: {}", e)))?;
    let meta = g.to_workflow_metadata();
    Ok(json!({
        "ok": true,
        "graph": g,
        "validation": val,
        "workflow": meta,
        "migration_notes": migration_notes,
        "backup_path": backup_rel_path,
    }))
}

pub fn delete_graph(data_dir: &Path, workflow_id: &str) -> Result<bool, IrError> {
    if !node_id_re().is_match(workflow_id) {
        return Err(IrError::bad_request(format!("工作流 ID 无效：{}", workflow_id)));
    }
    let target = data_dir
        .join("workflows")
        .join(format!("{}.graph.json", workflow_id));
    if !target.is_file() {
        return Ok(false);
    }
    fs::remove_file(&target)
        .map_err(|e| IrError::bad_request(format!("Failed to delete graph: {}", e)))?;
    Ok(true)
}

fn workflow_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z][a-z0-9_]{1,48}$").expect("workflow_id regex"))
}

pub fn validate_workflow_id(workflow_id: &str) -> Result<String, IrError> {
    let wid = workflow_id.trim();
    if !workflow_id_re().is_match(wid) {
        return Err(IrError::bad_request(
            "工作流 ID 须以小写字母开头，仅含小写字母/数字/下划线（2~49 位），例如: my_ft_check",
        ));
    }
    Ok(wid.to_string())
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreateWorkflowInput {
    pub workflow_id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub steps: Vec<Value>,
    #[serde(default)]
    pub tools_used: Vec<String>,
    #[serde(default)]
    pub overwrite: bool,
}

/// Pure-Rust declarative workflow scaffolder: creates `workflows/<wid>.graph.json`.
pub fn scaffold_workflow(data_dir: &Path, req: CreateWorkflowInput) -> Result<Value, IrError> {
    let wid = validate_workflow_id(&req.workflow_id)?;
    let wf_dir = data_dir.join("workflows");
    fs::create_dir_all(&wf_dir)
        .map_err(|e| IrError::bad_request(format!("Cannot create workflows dir: {}", e)))?;
    let target = wf_dir.join(format!("{}.graph.json", wid));
    let py_target = wf_dir.join(format!("{}.py", wid));
    if (target.is_file() || py_target.is_file()) && !req.overwrite {
        return Err(IrError::bad_request(format!(
            "工作流文件已存在: workflows/{}.graph.json",
            wid
        )));
    }

    let clean_name = if req.name.trim().is_empty() {
        wid.clone()
    } else {
        req.name.trim().to_string()
    };
    let clean_desc = if req.description.trim().is_empty() {
        format!("自定义工作流：{}（零 AI 可运行骨架）", clean_name)
    } else {
        req.description.trim().to_string()
    };
    let selected_tools: Vec<String> = req
        .tools_used
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    let raw_steps: Vec<Value> = if req.steps.is_empty() {
        vec![
            json!({ "id": "prepare_inputs", "name": "准备与校验输入", "risk": "L0", "parallel_with_prev": false }),
            json!({ "id": "run_core_task", "name": "执行核心检查", "risk": "L1", "parallel_with_prev": false }),
            json!({ "id": "export_summary", "name": "汇总输出报告", "risk": "L1", "parallel_with_prev": false }),
        ]
    } else {
        req.steps
    };

    let clean_re = Regex::new(r"[^a-z0-9_]+").expect("step id re");
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut prev_stage_ids: Vec<String> = Vec::new();
    let mut current_stage_ids: Vec<String> = Vec::new();
    let mut nodes: Vec<GraphNode> = Vec::new();
    let mut edges: Vec<GraphEdge> = Vec::new();

    // Input node
    let mut input_cfg = Map::new();
    input_cfg.insert(
        "fields".to_string(),
        json!([
            {
                "key": "note",
                "label": "运行备注 / 输入路径",
                "type": "string",
                "required": false,
                "default": "默认参数示例",
                "description": "可按实际业务在 Studio 画布中扩展更多参数"
            }
        ]),
    );
    nodes.push(GraphNode {
        id: "input_setup".to_string(),
        kind: NodeKind::Input,
        name: "输入参数".to_string(),
        description: "工作流运行输入参数".to_string(),
        risk: RiskLevel::L0,
        inputs: Map::new(),
        input_ports: Vec::new(),
        outputs: vec![PortDef {
            key: "note".to_string(),
            label: "运行备注 / 输入路径".to_string(),
            port_type: PortType::String,
            required: false,
            default: json!("默认参数示例"),
            accept: Vec::new(),
            enum_options: Vec::new(),
            description: String::new(),
        }],
        config: input_cfg,
        extra: BTreeMap::new(),
    });
    current_stage_ids.push("input_setup".to_string());

    for (idx, item) in raw_steps.iter().enumerate() {
        let raw_sid = item
            .get("id")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("step_{}", idx + 1));
        let mut sid = clean_re
            .replace_all(&raw_sid, "_")
            .trim_matches('_')
            .to_string();
        if sid.is_empty() {
            sid = format!("step_{}", idx + 1);
        }
        if !sid.chars().next().map(|c| c.is_ascii_alphabetic()).unwrap_or(false) {
            sid = format!("s_{}", sid);
        }
        while seen_ids.contains(&sid) || sid == "input_setup" {
            sid = format!("{}_{}", sid, idx + 1);
        }
        seen_ids.insert(sid.clone());

        let sname = item
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("步骤 {}", idx + 1));
        let risk = match item
            .get("risk")
            .and_then(|v| v.as_str())
            .unwrap_or("L0")
            .to_ascii_uppercase()
            .as_str()
        {
            "L2" => RiskLevel::L2,
            "L1" => RiskLevel::L1,
            _ => RiskLevel::L0,
        };
        let par_prev = item
            .get("parallel_with_prev")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            && idx > 0;
        if !par_prev {
            prev_stage_ids = current_stage_ids.clone();
            current_stage_ids = vec![sid.clone()];
        } else {
            current_stage_ids.push(sid.clone());
        }

        let mut cfg = Map::new();
        let kind = if risk == RiskLevel::L2 {
            cfg.insert("gate_level".to_string(), json!("L2_hard"));
            cfg.insert(
                "reason".to_string(),
                json!(format!("步骤「{}」为 L2 高危操作，请人工确认后继续。", sname)),
            );
            cfg.insert("allow_rework".to_string(), json!(true));
            cfg.insert("max_reworks".to_string(), json!(5));
            cfg.insert("editable_fields".to_string(), json!(["note"]));
            NodeKind::Gate
        } else if idx == 1.min(raw_steps.len().saturating_sub(1)) && !selected_tools.is_empty() {
            cfg.insert("tool_id".to_string(), json!(selected_tools[0]));
            cfg.insert("action".to_string(), json!("custom.run"));
            NodeKind::McpTool
        } else {
            cfg.insert(
                "command".to_string(),
                json!(format!("echo {}", sname.replace('"', ""))),
            );
            NodeKind::Script
        };

        nodes.push(GraphNode {
            id: sid.clone(),
            kind,
            name: sname.clone(),
            description: sname,
            risk,
            inputs: Map::new(),
            input_ports: Vec::new(),
            outputs: vec![PortDef {
                key: "summary".to_string(),
                label: "步骤摘要".to_string(),
                port_type: PortType::String,
                required: false,
                default: Value::Null,
                accept: Vec::new(),
                enum_options: Vec::new(),
                description: String::new(),
            }],
            config: cfg,
            extra: BTreeMap::new(),
        });

        for dep in &prev_stage_ids {
            edges.push(GraphEdge {
                id: format!("e_{}_{}", dep, sid),
                source: dep.clone(),
                target: sid.clone(),
                source_port: None,
                target_port: None,
                source_handle: None,
                target_handle: None,
                kind: EdgeKind::Control,
                label: String::new(),
                extra: BTreeMap::new(),
            });
        }
    }

    let mut graph = GraphIR {
        schema_version: CURRENT_GRAPH_SCHEMA_VERSION.to_string(),
        id: wid.clone(),
        name: clean_name.clone(),
        version: "1.0.0".to_string(),
        description: clean_desc.clone(),
        tags: vec!["custom".to_string()],
        editable: true,
        source_format: "graph_json".to_string(),
        session_strategy: "isolated_per_node".to_string(),
        canvas_mode: "hybrid".to_string(),
        default_tool_packs: Vec::new(),
        default_control_envelope: Map::new(),
        groups: Vec::new(),
        workspace_policy: WorkspacePolicy::default(),
        nodes,
        edges,
        ui: GraphUI::default(),
        extra: BTreeMap::new(),
    };
    auto_layout_graph(&mut graph);

    let text = serde_json::to_string_pretty(&graph)
        .map_err(|e| IrError::bad_request(format!("Serialize failed: {}", e)))?;
    fs::write(&target, format!("{}\n", text))
        .map_err(|e| IrError::bad_request(format!("Write failed: {}", e)))?;

    let rel_path = format!("workflows/{}.graph.json", wid);
    let tools_txt = if selected_tools.is_empty() {
        "按需选用已启用 MCP 插件 / 本地脚本".to_string()
    } else {
        selected_tools.join("、")
    };
    let ai_prompt = format!(
        "请按照仓库根目录 `AGENTS.md` 的规范，完善已生成的 `{}`：\n\
         - 工作流 ID：`{}`\n\
         - 名称：{}\n\
         - 目标与逻辑：{}\n\
         - 涉及插件/工具：{}\n\
         - 要求：\n\
           1. 脱离 AI 可通过 `wf run {}` 确定性运行；\n\
           2. 合理使用 DAG `edges` 表达串/并行步骤；\n\
           3. 高危/正式发布步骤标 `L2` 并保留人工确认门 (`gate`)。",
        rel_path,
        wid,
        clean_name,
        clean_desc,
        tools_txt,
        wid
    );

    let wf_meta = graph.to_workflow_metadata();
    let _ = norm_slash(&target);
    Ok(json!({
        "ok": true,
        "workflow_id": wid,
        "file_path": rel_path,
        "ai_prompt": ai_prompt,
        "workflow": wf_meta,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_hash_ignores_ui_coordinates() {
        let mut g1 = GraphIR {
            schema_version: "2.0".into(),
            id: "demo_hash".into(),
            name: "Demo".into(),
            version: "1.0.0".into(),
            description: "".into(),
            tags: vec![],
            editable: true,
            source_format: "graph_json".into(),
            session_strategy: "isolated_per_node".into(),
            canvas_mode: "hybrid".into(),
            default_tool_packs: vec![],
            default_control_envelope: Map::new(),
            groups: vec![],
            workspace_policy: WorkspacePolicy::default(),
            nodes: vec![GraphNode {
                id: "n1".into(),
                kind: NodeKind::Input,
                name: "In".into(),
                description: "".into(),
                risk: RiskLevel::L0,
                inputs: Map::new(),
                input_ports: vec![],
                outputs: vec![],
                config: Map::new(),
                extra: BTreeMap::new(),
            }],
            edges: vec![],
            ui: GraphUI::default(),
            extra: BTreeMap::new(),
        };
        let h1 = g1.content_hash();
        assert_eq!(h1.len(), 16);
        let mut pos = HashMap::new();
        pos.insert("x".into(), 999.0);
        pos.insert("y".into(), 420.0);
        g1.ui.positions.insert("n1".into(), pos);
        assert_eq!(h1, g1.content_hash());
        g1.name = "Changed".into();
        assert_ne!(h1, g1.content_hash());
    }

    #[test]
    fn condition_evaluator_handles_templates_and_blocks_calls() {
        let scope = json!({
            "input": { "include_trim": true, "mode": "fast" },
            "nodes": { "diff": { "outputs": { "count": 3, "tags": ["a", "b"] } } }
        });
        assert!(evaluate_condition("{{nodes.diff.outputs.count}} > 0 and input.include_trim == true", &scope).unwrap());
        assert!(!evaluate_condition("{{nodes.diff.outputs.count}} > 10", &scope).unwrap());
        assert!(evaluate_condition("'a' in {{nodes.diff.outputs.tags}}", &scope).unwrap());
        assert!(evaluate_condition("1 < {{nodes.diff.outputs.count}} <= 3", &scope).unwrap());
        assert!(evaluate_condition("{{nodes.diff.outputs.missing}} == null", &scope).unwrap());
        assert!(evaluate_condition("not false and input.mode != 'slow'", &scope).unwrap());
        assert!(evaluate_condition("__import__('os').system('echo x')", &scope).is_err());
    }

    #[test]
    fn validator_patcher_and_scaffold_work() {
        let dir = std::env::temp_dir().join(format!("ade_ir_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("workflows")).unwrap();

        assert!(scaffold_workflow(
            &dir,
            CreateWorkflowInput {
                workflow_id: "../evil".into(),
                name: "Bad".into(),
                description: "".into(),
                steps: vec![],
                tools_used: vec![],
                overwrite: false,
            }
        )
        .is_err());

        let created = scaffold_workflow(
            &dir,
            CreateWorkflowInput {
                workflow_id: "my_par_wf".into(),
                name: "Parallel WF".into(),
                description: "test".into(),
                steps: vec![
                    json!({ "id": "a", "name": "Step A", "risk": "L0" }),
                    json!({ "id": "b", "name": "Step B", "risk": "L0", "parallel_with_prev": true }),
                    json!({ "id": "c", "name": "Approve", "risk": "L2" }),
                ],
                tools_used: vec![],
                overwrite: false,
            },
        )
        .unwrap();
        assert_eq!(created["ok"], true);
        assert_eq!(created["workflow"]["has_parallel"], true);

        let loaded = get_graph_with_validation(&dir, "my_par_wf").unwrap();
        assert_eq!(loaded["validation"]["valid"], true);
        let base: GraphIR = serde_json::from_value(loaded["graph"].clone()).unwrap();

        let (patched, diff) = apply_graph_patch(
            &base,
            &json!({
                "ops": [
                    {
                        "op": "add_node",
                        "node": {
                            "id": "ai_chk",
                            "kind": "agent_skill",
                            "name": "AI Check",
                            "config": { "provider_id": "mock-acp", "prompt_template": "hi" }
                        }
                    },
                    { "op": "auto_layout" }
                ]
            }),
        )
        .unwrap();
        assert_eq!(diff["added_nodes"][0], "ai_chk");
        assert!(validate_graph(&patched, None, None, None, None).valid);

        let prov_set: HashSet<String> = ["mock-acp".to_string()].into_iter().collect();
        let (templated, _) = apply_graph_patch(
            &patched,
            &json!({
                "ops": [
                    {
                        "op": "update_node",
                        "node_id": "ai_chk",
                        "patch": { "config": { "provider_id": "{{params.ai_provider}}", "prompt_template": "hi" } }
                    }
                ]
            }),
        )
        .unwrap();
        let v_tpl = validate_graph(&templated, None, Some(&prov_set), None, None);
        assert!(
            v_tpl.issues.iter().all(|i| i.code != "UNKNOWN_PROVIDER"),
            "template provider_id must not trigger UNKNOWN_PROVIDER: {:?}",
            v_tpl.issues
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
