//! Encapsulated ToolPack registry and 4-level deterministic inheritance resolver.
//!
//! 100% parity with `runtime/tool_packs.py` and `runtime/routes/tool_packs.py`.

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

#[derive(Debug, Clone)]
pub struct ToolPackError {
    pub status_code: u16,
    pub code: &'static str,
    pub message: String,
}

impl ToolPackError {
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

fn pack_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$").expect("valid pack id regex"))
}

fn risk_val(risk: &str) -> i32 {
    match risk.trim().to_ascii_uppercase().as_str() {
        "L2" => 2,
        "L1" => 1,
        _ => 0,
    }
}

fn is_valid_risk(risk: &str) -> bool {
    matches!(risk.trim().to_ascii_uppercase().as_str(), "L0" | "L1" | "L2")
}

fn risk_label(val: i32) -> &'static str {
    match val {
        2 => "L2",
        1 => "L1",
        _ => "L0",
    }
}

fn default_version() -> String {
    "1.0.0".to_string()
}
fn default_risk() -> String {
    "L0".to_string()
}
fn default_rate_limit() -> i64 {
    60
}
fn default_true() -> bool {
    true
}
fn default_mode() -> String {
    "narrow_only".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct McpToolRef {
    pub server_id: String,
    #[serde(default)]
    pub tool_names: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolPack {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_version")]
    pub version: String,
    #[serde(default = "default_risk")]
    pub risk: String,
    #[serde(default)]
    pub mcp_tools: Vec<McpToolRef>,
    #[serde(default)]
    pub skills: Vec<String>,
    #[serde(default)]
    pub workflows: Vec<String>,
    #[serde(default)]
    pub pinned_params: Map<String, Value>,
    #[serde(default = "default_rate_limit")]
    pub rate_limit_per_min: i64,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EffectiveToolSet {
    #[serde(default = "default_mode")]
    pub inheritance_mode: String,
    #[serde(default)]
    pub pack_ids: Vec<String>,
    #[serde(default)]
    pub mcp_tools: Vec<McpToolRef>,
    #[serde(default)]
    pub skills: Vec<String>,
    #[serde(default)]
    pub workflows: Vec<String>,
    #[serde(default)]
    pub pinned_params: Map<String, Value>,
    #[serde(default)]
    pub denied_tools: Vec<String>,
    #[serde(default)]
    pub blocked_escalations: Vec<String>,
    #[serde(default = "default_risk")]
    pub max_risk: String,
    #[serde(default)]
    pub rate_limit_per_min: Option<i64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ResolveToolPacksInput {
    #[serde(default)]
    pub canvas_pack_ids: Vec<String>,
    #[serde(default)]
    pub group_pack_ids: Vec<String>,
    #[serde(default)]
    pub bot_pack_ids: Vec<String>,
    #[serde(default)]
    pub add_pack_ids: Vec<String>,
    #[serde(default)]
    pub deny_tools: Vec<String>,
    #[serde(default = "default_mode")]
    pub inheritance_mode: String,
}

pub fn default_packs() -> Vec<ToolPack> {
    vec![
        ToolPack {
            id: "pack_readonly_scout".to_string(),
            name: "侦察只读工具包".to_string(),
            description: "默认给 scout 类 Bot 的只读工具集合".to_string(),
            version: "1.0.0".to_string(),
            risk: "L0".to_string(),
            mcp_tools: vec![McpToolRef {
                server_id: "orlo-runtime".to_string(),
                tool_names: vec!["list_workflows".to_string(), "get_run_status".to_string()],
            }],
            skills: vec![],
            workflows: vec![],
            pinned_params: Map::new(),
            rate_limit_per_min: 120,
            enabled: true,
        },
        ToolPack {
            id: "pack_worker_core".to_string(),
            name: "执行核心工具包".to_string(),
            description: "适合 worker 类 Bot 继承的编排与读写工具包".to_string(),
            version: "1.0.0".to_string(),
            risk: "L1".to_string(),
            mcp_tools: vec![McpToolRef {
                server_id: "orlo-runtime".to_string(),
                tool_names: vec![],
            }],
            skills: vec![],
            workflows: vec![],
            pinned_params: Map::new(),
            rate_limit_per_min: 60,
            enabled: true,
        },
    ]
}

fn tool_packs_path(data_dir: &Path) -> std::path::PathBuf {
    data_dir.join("registry").join("tool_packs.json")
}

pub fn list_packs(data_dir: &Path) -> Vec<ToolPack> {
    let fp = tool_packs_path(data_dir);
    let Ok(text) = fs::read_to_string(&fp) else {
        return default_packs();
    };
    let Ok(raw) = serde_json::from_str::<Value>(&text) else {
        return default_packs();
    };
    let items = if let Some(arr) = raw.get("packs").and_then(|v| v.as_array()) {
        arr
    } else if let Some(arr) = raw.as_array() {
        arr
    } else {
        return default_packs();
    };
    let mut out = Vec::new();
    for entry in items {
        if let Ok(pack) = serde_json::from_value::<ToolPack>(entry.clone()) {
            out.push(pack);
        }
    }
    out
}

fn save_all(data_dir: &Path, packs: &[ToolPack]) -> Result<(), ToolPackError> {
    let fp = tool_packs_path(data_dir);
    if let Some(parent) = fp.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| ToolPackError::bad_request(format!("Cannot create registry dir: {}", e)))?;
    }
    let payload = json!({ "packs": packs });
    let text = serde_json::to_string_pretty(&payload)
        .map_err(|e| ToolPackError::bad_request(e.to_string()))?;
    fs::write(&fp, text)
        .map_err(|e| ToolPackError::bad_request(format!("Failed to write tool_packs.json: {}", e)))?;
    Ok(())
}

pub fn upsert_pack(data_dir: &Path, mut pack: ToolPack) -> Result<ToolPack, ToolPackError> {
    if !pack_id_re().is_match(&pack.id) {
        return Err(ToolPackError::bad_request(format!(
            "工具包 ID 非法：{}",
            pack.id
        )));
    }
    if !is_valid_risk(&pack.risk) {
        return Err(ToolPackError::bad_request(format!(
            "非法风险级别：{}（仅支持 L0/L1/L2）",
            pack.risk
        )));
    }
    pack.risk = pack.risk.trim().to_ascii_uppercase();
    let mut packs = list_packs(data_dir);
    if let Some(slot) = packs.iter_mut().find(|p| p.id == pack.id) {
        *slot = pack.clone();
    } else {
        packs.push(pack.clone());
    }
    save_all(data_dir, &packs)?;
    Ok(pack)
}

pub fn update_pack(
    data_dir: &Path,
    pack_id: &str,
    patch: &Value,
) -> Result<ToolPack, ToolPackError> {
    let Some(patch_obj) = patch.as_object() else {
        return Err(ToolPackError::bad_request("patch payload must be a JSON object"));
    };
    let mut packs = list_packs(data_dir);
    let idx = packs
        .iter()
        .position(|p| p.id == pack_id)
        .ok_or_else(|| ToolPackError::not_found(format!("未找到工具包：{}", pack_id)))?;
    let mut merged = serde_json::to_value(&packs[idx])
        .map_err(|e| ToolPackError::bad_request(e.to_string()))?;
    if let Some(m_obj) = merged.as_object_mut() {
        for (k, v) in patch_obj {
            if k == "id" {
                continue;
            }
            m_obj.insert(k.clone(), v.clone());
        }
    }
    let mut updated: ToolPack = serde_json::from_value(merged)
        .map_err(|e| ToolPackError::bad_request(format!("工具包字段非法：{}", e)))?;
    if !is_valid_risk(&updated.risk) {
        return Err(ToolPackError::bad_request(format!(
            "非法风险级别：{}（仅支持 L0/L1/L2）",
            updated.risk
        )));
    }
    updated.risk = updated.risk.trim().to_ascii_uppercase();
    packs[idx] = updated.clone();
    save_all(data_dir, &packs)?;
    Ok(updated)
}

pub fn delete_pack(data_dir: &Path, pack_id: &str) -> Result<bool, ToolPackError> {
    let packs = list_packs(data_dir);
    let before = packs.len();
    let next: Vec<ToolPack> = packs.into_iter().filter(|p| p.id != pack_id).collect();
    if next.len() == before {
        return Ok(false);
    }
    save_all(data_dir, &next)?;
    Ok(true)
}

fn push_unique(target: &mut Vec<String>, item: String) {
    if !target.contains(&item) {
        target.push(item);
    }
}

fn merge_mcp_refs(refs: Vec<McpToolRef>) -> Vec<McpToolRef> {
    let mut order: Vec<String> = Vec::new();
    let mut by_server: HashMap<String, Option<Vec<String>>> = HashMap::new();
    for r in refs {
        let sid = r.server_id.trim().to_string();
        if sid.is_empty() {
            continue;
        }
        let names: Vec<String> = r
            .tool_names
            .into_iter()
            .map(|n| n.trim().to_string())
            .filter(|n| !n.is_empty())
            .collect();
        if let Some(slot) = by_server.get_mut(&sid) {
            if slot.is_none() || names.is_empty() {
                *slot = None;
            } else if let Some(existing) = slot.as_mut() {
                for n in names {
                    push_unique(existing, n);
                }
            }
        } else {
            order.push(sid.clone());
            if names.is_empty() {
                by_server.insert(sid, None);
            } else {
                let mut uniq = Vec::new();
                for n in names {
                    push_unique(&mut uniq, n);
                }
                by_server.insert(sid, Some(uniq));
            }
        }
    }
    order
        .into_iter()
        .map(|sid| {
            let names = by_server.remove(&sid).flatten().unwrap_or_default();
            McpToolRef {
                server_id: sid,
                tool_names: names,
            }
        })
        .collect()
}

pub fn resolve_effective_tools(
    data_dir: &Path,
    input: &ResolveToolPacksInput,
    parent_effective: Option<&EffectiveToolSet>,
) -> EffectiveToolSet {
    let pack_map: HashMap<String, ToolPack> = list_packs(data_dir)
        .into_iter()
        .filter(|p| p.enabled)
        .map(|p| (p.id.clone(), p))
        .collect();

    let mode = match input.inheritance_mode.as_str() {
        "inherit_all" | "explicit_overlay" | "narrow_only" => input.inheritance_mode.as_str(),
        _ => "narrow_only",
    };

    let mut base_pack_ids: Vec<String> = Vec::new();
    if let Some(parent) = parent_effective {
        for pid in &parent.pack_ids {
            base_pack_ids.push(pid.clone());
        }
    }
    for pid in input.canvas_pack_ids.iter().chain(input.group_pack_ids.iter()) {
        push_unique(&mut base_pack_ids, pid.clone());
    }

    let mut base_max_risk = 0i32;
    if let Some(parent) = parent_effective {
        base_max_risk = base_max_risk.max(risk_val(&parent.max_risk));
    }
    for pid in &base_pack_ids {
        if let Some(pack) = pack_map.get(pid) {
            base_max_risk = base_max_risk.max(risk_val(&pack.risk));
        }
    }

    let mut blocked_escalations: Vec<String> = Vec::new();
    let mut effective_pack_ids: Vec<String> = Vec::new();

    match mode {
        "inherit_all" => {
            for pid in base_pack_ids.iter().chain(input.bot_pack_ids.iter()) {
                push_unique(&mut effective_pack_ids, pid.clone());
            }
        }
        "explicit_overlay" => {
            for pid in base_pack_ids
                .iter()
                .chain(input.bot_pack_ids.iter())
                .chain(input.add_pack_ids.iter())
            {
                push_unique(&mut effective_pack_ids, pid.clone());
            }
        }
        _ => {
            if !input.bot_pack_ids.is_empty() {
                let base_set: HashSet<&str> = base_pack_ids.iter().map(|s| s.as_str()).collect();
                for pid in &input.bot_pack_ids {
                    if base_set.contains(pid.as_str()) {
                        push_unique(&mut effective_pack_ids, pid.clone());
                    } else if pack_map
                        .get(pid)
                        .map(|p| risk_val(&p.risk) > base_max_risk)
                        .unwrap_or(false)
                    {
                        push_unique(&mut blocked_escalations, pid.clone());
                    } else if base_set.is_empty() {
                        push_unique(&mut effective_pack_ids, pid.clone());
                    } else {
                        push_unique(&mut blocked_escalations, pid.clone());
                    }
                }
            } else {
                for pid in &base_pack_ids {
                    push_unique(&mut effective_pack_ids, pid.clone());
                }
            }
            for pid in &input.add_pack_ids {
                if !effective_pack_ids.contains(pid) {
                    push_unique(&mut blocked_escalations, pid.clone());
                }
            }
        }
    }

    let mut denied: HashSet<String> = input
        .deny_tools
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if let Some(parent) = parent_effective {
        for d in &parent.denied_tools {
            denied.insert(d.clone());
        }
    }

    let mut mcp_refs: Vec<McpToolRef> = Vec::new();
    let mut skills: Vec<String> = Vec::new();
    let mut workflows: Vec<String> = Vec::new();
    let mut pinned_params = Map::new();
    let mut max_risk_num = 0i32;
    let mut min_rate_limit: Option<i64> = parent_effective.and_then(|p| p.rate_limit_per_min);

    for pid in &effective_pack_ids {
        let Some(pack) = pack_map.get(pid) else {
            continue;
        };
        max_risk_num = max_risk_num.max(risk_val(&pack.risk));
        if pack.rate_limit_per_min > 0 {
            min_rate_limit = Some(match min_rate_limit {
                Some(cur) => cur.min(pack.rate_limit_per_min),
                None => pack.rate_limit_per_min,
            });
        }
        mcp_refs.extend(pack.mcp_tools.clone());
        for s in &pack.skills {
            if !denied.contains(s) {
                push_unique(&mut skills, s.clone());
            }
        }
        for w in &pack.workflows {
            if !denied.contains(w) {
                push_unique(&mut workflows, w.clone());
            }
        }
        for (k, v) in &pack.pinned_params {
            if mode == "narrow_only" && pinned_params.contains_key(k) {
                continue;
            }
            pinned_params.insert(k.clone(), v.clone());
        }
    }

    let mut merged_mcp: Vec<McpToolRef> = Vec::new();
    for r in merge_mcp_refs(mcp_refs) {
        if denied.contains(&r.server_id) {
            continue;
        }
        let filtered_names: Vec<String> = r
            .tool_names
            .into_iter()
            .filter(|n| {
                !denied.contains(n) && !denied.contains(&format!("{}.{}", r.server_id, n))
            })
            .collect();
        merged_mcp.push(McpToolRef {
            server_id: r.server_id,
            tool_names: filtered_names,
        });
    }

    let mut denied_sorted: Vec<String> = denied.into_iter().collect();
    denied_sorted.sort();

    EffectiveToolSet {
        inheritance_mode: mode.to_string(),
        pack_ids: effective_pack_ids,
        mcp_tools: merged_mcp,
        skills,
        workflows,
        pinned_params,
        denied_tools: denied_sorted,
        blocked_escalations,
        max_risk: risk_label(max_risk_num).to_string(),
        rate_limit_per_min: min_rate_limit,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn narrow_only_blocks_escalation_preserves_pinned_and_filters_denied() {
        let dir = std::env::temp_dir().join(format!("ade_tp_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();

        let defaults = list_packs(&dir);
        assert_eq!(defaults.len(), 2);

        // Invalid ID rejected
        assert_eq!(
            upsert_pack(
                &dir,
                ToolPack {
                    id: "../bad".to_string(),
                    name: "Bad".to_string(),
                    description: String::new(),
                    version: "1.0.0".to_string(),
                    risk: "L0".to_string(),
                    mcp_tools: vec![],
                    skills: vec![],
                    workflows: vec![],
                    pinned_params: Map::new(),
                    rate_limit_per_min: 10,
                    enabled: true,
                }
            )
            .unwrap_err()
            .status_code,
            400
        );

        let mut p1_params = Map::new();
        p1_params.insert("mode".to_string(), json!("safe"));
        upsert_pack(
            &dir,
            ToolPack {
                id: "pack_parent_a".to_string(),
                name: "Parent A".to_string(),
                description: String::new(),
                version: "1.0.0".to_string(),
                risk: "L0".to_string(),
                mcp_tools: vec![McpToolRef {
                    server_id: "srv".to_string(),
                    tool_names: vec!["read_a".to_string(), "read_b".to_string()],
                }],
                skills: vec!["s1".to_string()],
                workflows: vec![],
                pinned_params: p1_params,
                rate_limit_per_min: 60,
                enabled: true,
            },
        )
        .unwrap();

        let mut p2_params = Map::new();
        p2_params.insert("mode".to_string(), json!("override_attempt"));
        upsert_pack(
            &dir,
            ToolPack {
                id: "pack_parent_b".to_string(),
                name: "Parent B".to_string(),
                description: String::new(),
                version: "1.0.0".to_string(),
                risk: "L0".to_string(),
                mcp_tools: vec![],
                skills: vec![],
                workflows: vec![],
                pinned_params: p2_params,
                rate_limit_per_min: 60,
                enabled: true,
            },
        )
        .unwrap();

        let eff = resolve_effective_tools(
            &dir,
            &ResolveToolPacksInput {
                canvas_pack_ids: vec!["pack_parent_a".to_string(), "pack_parent_b".to_string()],
                bot_pack_ids: vec!["pack_parent_a".to_string(), "pack_worker_core".to_string()],
                add_pack_ids: vec!["pack_readonly_scout".to_string()],
                deny_tools: vec!["srv.read_b".to_string()],
                inheritance_mode: "narrow_only".to_string(),
                ..Default::default()
            },
            None,
        );
        assert_eq!(eff.pack_ids, vec!["pack_parent_a"]);
        assert!(eff.blocked_escalations.contains(&"pack_worker_core".to_string()));
        assert!(eff.blocked_escalations.contains(&"pack_readonly_scout".to_string()));
        assert_eq!(eff.max_risk, "L0");
        assert_eq!(eff.mcp_tools[0].tool_names, vec!["read_a"]);

        // Inherited pinned_params preserved in narrow_only
        let eff_pin = resolve_effective_tools(
            &dir,
            &ResolveToolPacksInput {
                canvas_pack_ids: vec!["pack_parent_a".to_string(), "pack_parent_b".to_string()],
                inheritance_mode: "narrow_only".to_string(),
                ..Default::default()
            },
            None,
        );
        assert_eq!(eff_pin.pinned_params["mode"], "safe");

        let _ = fs::remove_dir_all(&dir);
    }
}
