//! Cross-harness configuration & skill synchronizer (pure Rust, zero Python).
//!
//! Parity with `runtime/sync.py`, updated so managed MCP servers launch pure-Rust `wf mcp`.

use crate::paths::{norm_slash, user_home_dir};
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

fn unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn expand_str(value: &str, root_str: &str, home_str: &str, orlo_bin: &str) -> String {
    value
        .replace("${ORLO_ROOT}", root_str)
        .replace("${WORKFLOW_ROOT}", root_str)
        .replace("${USER_HOME}", home_str)
        .replace("${ORLO_BIN}", orlo_bin)
        .replace("${WF_BIN}", orlo_bin)
}

fn expand_value(val: &Value, root_str: &str, home_str: &str, wf_bin: &str) -> Value {
    match val {
        Value::String(s) => Value::String(expand_str(s, root_str, home_str, wf_bin)),
        Value::Array(arr) => Value::Array(
            arr.iter()
                .map(|x| expand_value(x, root_str, home_str, wf_bin))
                .collect(),
        ),
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                out.insert(k.clone(), expand_value(v, root_str, home_str, wf_bin));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn load_merged_registry(data_dir: &Path) -> (Value, Value) {
    let reg_dir = data_dir.join("registry");
    let mut tools_cfg: Value = fs::read_to_string(reg_dir.join("tools.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({ "tools": {} }));
    let mut harnesses_cfg: Value = fs::read_to_string(reg_dir.join("harnesses.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({ "harnesses": {} }));

    if let Ok(raw) = fs::read_to_string(reg_dir.join("local.overrides.json")) {
        if let Ok(ov) = serde_json::from_str::<Value>(&raw) {
            if let Some(tmap) = ov.get("tools").and_then(|v| v.as_object()) {
                if !tools_cfg.get("tools").map(|v| v.is_object()).unwrap_or(false) {
                    tools_cfg["tools"] = json!({});
                }
                let dst = tools_cfg["tools"].as_object_mut().expect("tools obj");
                for (tid, patch) in tmap {
                    let entry = dst.entry(tid.clone()).or_insert_with(|| json!({}));
                    if let (Some(em), Some(pm)) = (entry.as_object_mut(), patch.as_object()) {
                        for (k, v) in pm {
                            em.insert(k.clone(), v.clone());
                        }
                    }
                }
            }
            if let Some(hmap) = ov.get("harnesses").and_then(|v| v.as_object()) {
                if !harnesses_cfg
                    .get("harnesses")
                    .map(|v| v.is_object())
                    .unwrap_or(false)
                {
                    harnesses_cfg["harnesses"] = json!({});
                }
                let dst = harnesses_cfg["harnesses"]
                    .as_object_mut()
                    .expect("harnesses obj");
                for (hid, patch) in hmap {
                    let entry = dst.entry(hid.clone()).or_insert_with(|| json!({}));
                    if let (Some(em), Some(pm)) = (entry.as_object_mut(), patch.as_object()) {
                        for (k, v) in pm {
                            em.insert(k.clone(), v.clone());
                        }
                    }
                }
            }
        }
    }
    (tools_cfg, harnesses_cfg)
}

fn build_mcp_entries(
    tools_cfg: &Value,
    root_str: &str,
    home_str: &str,
    wf_bin: &str,
) -> Map<String, Value> {
    let mut entries = Map::new();
    if let Some(tools) = tools_cfg.get("tools").and_then(|v| v.as_object()) {
        for (name, cfg) in tools {
            if !cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true) {
                continue;
            }
            if let Some(mcp_def) = cfg.get("mcp").filter(|v| !v.is_null()) {
                entries.insert(name.clone(), expand_value(mcp_def, root_str, home_str, wf_bin));
            }
        }
    }
    entries
}

fn sync_mcp_json(
    target_path: &Path,
    root_key: &str,
    managed_servers: &Map<String, Value>,
    dry_run: bool,
) -> Value {
    let mut existing: Value = if target_path.is_file() {
        fs::read_to_string(target_path)
            .ok()
            .and_then(|t| {
                let s = t.trim();
                if s.is_empty() {
                    None
                } else {
                    serde_json::from_str(s).ok()
                }
            })
            .unwrap_or_else(|| json!({}))
    } else {
        json!({})
    };
    if !existing.is_object() {
        existing = json!({});
    }
    let root_obj = existing.as_object_mut().expect("object");
    let bucket = root_obj
        .entry(root_key.to_string())
        .or_insert_with(|| json!({}));
    if !bucket.is_object() {
        *bucket = json!({});
    }
    let bmap = bucket.as_object_mut().expect("bucket obj");

    let mut changed = Vec::new();
    for (name, srv_cfg) in managed_servers {
        if bmap.get(name) != Some(srv_cfg) {
            bmap.insert(name.clone(), srv_cfg.clone());
            changed.push(name.clone());
        }
    }

    let mut action = "unchanged";
    let mut backup_path: Option<String> = None;
    if !changed.is_empty() || !target_path.is_file() {
        action = if dry_run { "would_write" } else { "written" };
        if !dry_run {
            if let Some(parent) = target_path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if target_path.is_file() {
                let bak = target_path.with_file_name(format!(
                    "{}.bak.{}",
                    target_path
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("mcp.json"),
                    unix_secs()
                ));
                if fs::copy(target_path, &bak).is_ok() {
                    backup_path = Some(norm_slash(&bak));
                }
            }
            let txt = serde_json::to_string_pretty(&existing).unwrap_or_default() + "\n";
            let _ = fs::write(target_path, txt);
        }
    }

    let mut managed_keys: Vec<String> = managed_servers.keys().cloned().collect();
    managed_keys.sort();
    json!({
        "target_file": norm_slash(target_path),
        "action": action,
        "managed_servers": managed_keys,
        "changed_servers": changed,
        "backup": backup_path,
    })
}

fn sync_cordis_patch_yml(target_path: &Path, root_str: &str, wf_bin: &str, dry_run: bool) -> Value {
    let start_marker = "# >>> orlo-runtime managed >>>";
    let end_marker = "# <<< orlo-runtime managed <<<";
    let managed_block = format!(
        "{start_marker}\n\
- id: mcp-orlo-runtime\n\
  name: '@deepseek-ai/dsh-mcp-client'\n\
  config:\n\
    serverName: orlo-runtime\n\
    transport: stdio\n\
    command: '{wf_bin}'\n\
    args: ['mcp']\n\
    env: {{ORLO_ROOT: '{root_str}'}}\n\
{end_marker}\n"
    );

    let existing = fs::read_to_string(target_path).unwrap_or_default();
    let updated =
        if let (Some(lo), Some(hi_raw)) = (existing.find(start_marker), existing.find(end_marker)) {
            let mut hi = hi_raw + end_marker.len();
            if existing.as_bytes().get(hi) == Some(&b'\n') {
                hi += 1;
            }
            format!("{}{}{}", &existing[..lo], managed_block, &existing[hi..])
        } else if existing.contains("mcp-orlo-runtime") {
            return json!({
                "target_file": norm_slash(target_path),
                "action": "already_configured_manually",
                "backup": Value::Null,
            });
        } else {
            let sep = if !existing.is_empty() && !existing.ends_with('\n') {
                "\n"
            } else {
                ""
            };
            format!("{}{}{}", existing, sep, managed_block)
        };

    if updated == existing {
        return json!({
            "target_file": norm_slash(target_path),
            "action": "unchanged",
            "backup": Value::Null,
        });
    }

    let mut backup_path: Option<String> = None;
    if !dry_run {
        if let Some(parent) = target_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if target_path.is_file() {
            let bak = target_path.with_file_name(format!(
                "{}.bak.{}",
                target_path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("cordis.patch.yml"),
                unix_secs()
            ));
            if fs::copy(target_path, &bak).is_ok() {
                backup_path = Some(norm_slash(&bak));
            }
        }
        let _ = fs::write(target_path, updated);
    }

    json!({
        "target_file": norm_slash(target_path),
        "action": if dry_run { "would_write" } else { "written" },
        "backup": backup_path,
    })
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), std::io::Error> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let sp = entry.path();
        let dp = dst.join(entry.file_name());
        if sp.is_dir() {
            copy_dir_recursive(&sp, &dp)?;
        } else {
            fs::copy(&sp, &dp)?;
        }
    }
    Ok(())
}

fn sync_skills_dir(source_dir: &Path, dest_dir: &Path, dry_run: bool) -> Value {
    if !source_dir.is_dir() {
        return json!({
            "target_dir": norm_slash(dest_dir),
            "action": "skipped_no_source",
            "skills": [],
        });
    }
    let mut synced = Vec::new();
    if let Ok(rd) = fs::read_dir(source_dir) {
        let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
        entries.sort();
        for skill_dir in entries {
            if !skill_dir.is_dir() || !skill_dir.join("SKILL.md").is_file() {
                continue;
            }
            let Some(name) = skill_dir.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            synced.push(name.to_string());
            if !dry_run {
                let dst = dest_dir.join(name);
                if dst.exists() {
                    let _ = fs::remove_dir_all(&dst);
                }
                let _ = copy_dir_recursive(&skill_dir, &dst);
            }
        }
    }
    json!({
        "target_dir": norm_slash(dest_dir),
        "action": if dry_run { "would_sync" } else { "synced" },
        "skills": synced,
    })
}

pub fn sync_harnesses(data_dir: &Path, target: &str, dry_run: bool) -> Value {
    let root_canon = fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    let root_str = norm_slash(&root_canon);
    let home_str = norm_slash(Path::new(&user_home_dir()));
    let wf_bin = std::env::current_exe()
        .ok()
        .filter(|p| {
            p.file_stem()
                .and_then(|s| s.to_str())
                .map(|s| s.eq_ignore_ascii_case("orlo") || s.eq_ignore_ascii_case("wf"))
                .unwrap_or(false)
        })
        .map(|p| norm_slash(&p))
        .unwrap_or_else(|| "orlo".to_string());

    let (tools_cfg, harnesses_cfg) = load_merged_registry(&root_canon);
    let managed = build_mcp_entries(&tools_cfg, &root_str, &home_str, &wf_bin);
    let source_skills = root_canon.join("knowledge").join("skills");
    let ws_skills = sync_skills_dir(
        &source_skills,
        &root_canon.join(".agents").join("skills"),
        dry_run,
    );

    let mut h_results = Map::new();
    let all_harnesses = harnesses_cfg
        .get("harnesses")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let selected: Vec<String> = if target.trim().is_empty() || target == "all" {
        all_harnesses.keys().cloned().collect()
    } else {
        vec![target.trim().to_string()]
    };

    for hid in selected {
        let Some(raw_hcfg) = all_harnesses.get(&hid) else {
            h_results.insert(
                hid.clone(),
                json!({ "status": "error", "detail": format!("Unknown harness target: {}", hid) }),
            );
            continue;
        };
        let hcfg = expand_value(raw_hcfg, &root_str, &home_str, &wf_bin);
        if !hcfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true) {
            h_results.insert(
                hid,
                json!({
                    "status": "skipped_disabled",
                    "note": hcfg.get("note").and_then(|v| v.as_str()).unwrap_or("Disabled in harnesses.json"),
                }),
            );
            continue;
        }

        let mut report = json!({ "status": "ok" });
        if let Some(mp) = hcfg
            .get("mcp_config_path")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            let root_key = hcfg
                .get("mcp_root_key")
                .and_then(|v| v.as_str())
                .unwrap_or("mcpServers");
            report["mcp"] = sync_mcp_json(Path::new(mp), root_key, &managed, dry_run);
        }
        if let Some(cp) = hcfg
            .get("cordis_patch_path")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            report["cordis_patch"] =
                sync_cordis_patch_yml(Path::new(cp), &root_str, &wf_bin, dry_run);
        }
        if let Some(sd) = hcfg
            .get("skills_dir")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            report["skills"] = sync_skills_dir(&source_skills, Path::new(sd), dry_run);
        }
        h_results.insert(hid, report);
    }

    json!({
        "dry_run": dry_run,
        "workflow_root": root_str,
        "wf_bin": wf_bin,
        "workspace_skills": ws_skills,
        "harnesses": h_results,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_harnesses_dry_run_and_write_with_backup() {
        let dir = std::env::temp_dir().join(format!("ade_sync_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::create_dir_all(dir.join("knowledge/skills/demo-skill")).unwrap();
        fs::write(
            dir.join("knowledge/skills/demo-skill/SKILL.md"),
            "# Demo Skill\n",
        )
        .unwrap();

        let mcp_cfg = dir.join("out_mcp.json");
        fs::write(&mcp_cfg, r#"{"mcpServers":{"existing":{"command":"x"}}}"#).unwrap();
        let cordis = dir.join("cordis.patch.yml");
        fs::write(&cordis, "- id: other\n").unwrap();

        fs::write(
            dir.join("registry/tools.json"),
            json!({
                "tools": {
                    "orlo-runtime": {
                        "enabled": true,
                        "mcp": { "command": "orlo", "args": ["mcp"], "env": { "ORLO_ROOT": "${ORLO_ROOT}" } }
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("registry/harnesses.json"),
            json!({
                "harnesses": {
                    "agy": { "enabled": true, "mcp_config_path": norm_slash(&mcp_cfg), "mcp_root_key": "mcpServers" },
                    "dsh": { "enabled": true, "cordis_patch_path": norm_slash(&cordis) }
                }
            })
            .to_string(),
        )
        .unwrap();

        let dry = sync_harnesses(&dir, "all", true);
        assert_eq!(dry["harnesses"]["agy"]["mcp"]["action"], "would_write");
        assert_eq!(dry["harnesses"]["dsh"]["cordis_patch"]["action"], "would_write");
        assert!(!fs::read_to_string(&cordis)
            .unwrap()
            .contains("mcp-orlo-runtime"));

        let applied = sync_harnesses(&dir, "all", false);
        assert_eq!(applied["harnesses"]["agy"]["mcp"]["action"], "written");
        assert!(applied["harnesses"]["agy"]["mcp"]["backup"]
            .as_str()
            .is_some());
        assert_eq!(applied["harnesses"]["dsh"]["cordis_patch"]["action"], "written");
        assert!(applied["harnesses"]["dsh"]["cordis_patch"]["backup"]
            .as_str()
            .is_some());

        let yml = fs::read_to_string(&cordis).unwrap();
        assert!(yml.contains("args: ['mcp']"));
        assert!(!yml.contains("runtime.mcp_server"));
        assert!(dir.join(".agents/skills/demo-skill/SKILL.md").is_file());

        let _ = fs::remove_dir_all(&dir);
    }
}
