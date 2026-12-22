//! After-Run self-evolution manager: turns AI troubleshooting traces into human-reviewed
//! playbook/rule updates confined strictly inside `knowledge/`.
//!
//! Parity with `runtime/evolution.py`:
//! - Strict canonical `Path::starts_with` containment (rejects `../knowledge_evil/...`)
//! - Hard human-only gate (`actor != "human"` is always rejected)
//! - Supports `playbook_rule`, `retire_rule`, and `playbook_note`

use crate::settings::utc_now_iso;
use crate::store::{self, ProposalRecord};
use serde_json::{json, Value};
use std::fs;
use std::path::{Component, Path, PathBuf};

pub struct EvolutionManager {
    data_dir: PathBuf,
}

impl EvolutionManager {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
        }
    }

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

    /// Resolves `target_file` relative to `data_dir` and enforces strict directory containment
    /// inside `<data_dir>/knowledge` via `Path::starts_with` (never raw string prefix matching).
    pub fn resolve_target(&self, target_file: &str) -> Result<PathBuf, String> {
        let trimmed = target_file.trim();
        if trimmed.is_empty() {
            return Err("target_file must not be empty".to_string());
        }
        let raw_path = Path::new(trimmed);
        if raw_path.is_absolute() {
            return Err(format!(
                "Evolution proposals may only use paths inside knowledge/, got absolute path: {}",
                target_file
            ));
        }

        let root_canon = fs::canonicalize(&self.data_dir)
            .unwrap_or_else(|_| Self::normalize_lexical(&self.data_dir));
        let knowledge_dir = root_canon.join("knowledge");
        let knowledge_canon = fs::canonicalize(&knowledge_dir)
            .unwrap_or_else(|_| Self::normalize_lexical(&knowledge_dir));

        let joined = root_canon.join(trimmed);
        let candidate = if joined.exists() {
            fs::canonicalize(&joined).unwrap_or_else(|_| Self::normalize_lexical(&joined))
        } else {
            // Canonicalize deepest existing ancestor to defeat symlink escapes while allowing new files
            let mut ancestor = joined.clone();
            let mut tail: Vec<std::ffi::OsString> = Vec::new();
            while !ancestor.exists() {
                if let Some(name) = ancestor.file_name() {
                    tail.push(name.to_os_string());
                } else {
                    break;
                }
                if !ancestor.pop() {
                    break;
                }
            }
            let base = if ancestor.exists() {
                fs::canonicalize(&ancestor).unwrap_or_else(|_| Self::normalize_lexical(&ancestor))
            } else {
                Self::normalize_lexical(&root_canon)
            };
            let mut resolved = base;
            for seg in tail.into_iter().rev() {
                if seg == ".." {
                    resolved.pop();
                } else if seg != "." {
                    resolved.push(seg);
                }
            }
            Self::normalize_lexical(&resolved)
        };

        if !candidate.starts_with(&knowledge_canon) || candidate == knowledge_canon {
            return Err(format!(
                "Evolution proposals may only modify files inside knowledge/, got: {}",
                target_file
            ));
        }
        Ok(candidate)
    }

    pub fn create_proposal(
        &self,
        kind: &str,
        title: &str,
        rationale: &str,
        target_file: &str,
        payload: Value,
        run_id: Option<&str>,
    ) -> Result<ProposalRecord, String> {
        if !matches!(
            kind,
            "playbook_rule" | "playbook_note" | "retire_rule" | "harness_upgrade"
        ) {
            return Err(format!("Unsupported proposal kind: {}", kind));
        }
        self.resolve_target(target_file)?;

        let proposal = ProposalRecord {
            proposal_id: format!("evo_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]),
            run_id: run_id.map(String::from),
            kind: kind.to_string(),
            title: title.to_string(),
            rationale: rationale.to_string(),
            target_file: target_file.replace('\\', "/"),
            payload,
            status: "PENDING".to_string(),
            created_at: utc_now_iso(),
            reviewed_at: None,
            review_note: String::new(),
        };
        store::save_proposal(&self.data_dir, &proposal)?;
        Ok(proposal)
    }

    pub fn list_proposals(&self, status: Option<&str>) -> Result<Vec<ProposalRecord>, String> {
        store::list_proposals_typed(&self.data_dir, status)
    }

    pub fn review_proposal(
        &self,
        proposal_id: &str,
        accept: bool,
        note: &str,
        actor: &str,
    ) -> Result<ProposalRecord, String> {
        if actor != "human" {
            return Err(
                "PERMISSION_DENIED: Evolution proposals can only be accepted or rejected by a human."
                    .to_string(),
            );
        }
        let mut proposal = store::get_proposal(&self.data_dir, proposal_id)?
            .ok_or_else(|| format!("NOT_FOUND: Proposal not found: {}", proposal_id))?;
        if proposal.status != "PENDING" {
            return Err(format!(
                "Proposal {} is already {}",
                proposal_id, proposal.status
            ));
        }

        if accept {
            self.apply_proposal(&proposal)?;
            proposal.status = "ACCEPTED".to_string();
        } else {
            proposal.status = "REJECTED".to_string();
        }
        proposal.reviewed_at = Some(utc_now_iso());
        proposal.review_note = note.to_string();
        store::save_proposal(&self.data_dir, &proposal)?;
        Ok(proposal)
    }

    fn apply_proposal(&self, proposal: &ProposalRecord) -> Result<(), String> {
        let target = self.resolve_target(&proposal.target_file)?;
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("create knowledge dir failed: {}", e))?;
        }

        match proposal.kind.as_str() {
            "playbook_rule" => {
                let mut data: Value = if target.is_file() {
                    let raw = fs::read_to_string(&target)
                        .map_err(|e| format!("read rules file failed: {}", e))?;
                    serde_json::from_str(&raw).unwrap_or_else(|_| json!({ "rules": [] }))
                } else {
                    json!({ "rules": [] })
                };
                if !data.is_object() {
                    data = json!({ "rules": [] });
                }
                if !data.get("rules").map(|v| v.is_array()).unwrap_or(false) {
                    data["rules"] = json!([]);
                }
                let mut rule = proposal
                    .payload
                    .as_object()
                    .cloned()
                    .unwrap_or_default();
                if !rule.contains_key("id") || rule["id"].as_str().unwrap_or("").is_empty() {
                    let rid = format!(
                        "RULE_{}",
                        uuid::Uuid::new_v4().simple().to_string()[..6].to_ascii_uppercase()
                    );
                    rule.insert("id".to_string(), json!(rid));
                }
                rule.entry("source_proposal".to_string())
                    .or_insert_with(|| json!(proposal.proposal_id));
                rule.entry("added_at".to_string())
                    .or_insert_with(|| json!(utc_now_iso()));
                rule.entry("active".to_string())
                    .or_insert_with(|| json!(true));
                let rule_id = rule["id"].as_str().unwrap_or("").to_string();
                let rule_val = Value::Object(rule);

                let rules = data["rules"].as_array_mut().expect("rules array");
                if let Some(pos) = rules
                    .iter()
                    .position(|r| r.get("id").and_then(|v| v.as_str()) == Some(rule_id.as_str()))
                {
                    rules[pos] = rule_val;
                } else {
                    rules.push(rule_val);
                }
                let out = serde_json::to_string_pretty(&data).unwrap_or_default() + "\n";
                fs::write(&target, out).map_err(|e| format!("write rules file failed: {}", e))?;
            }
            "retire_rule" => {
                if !target.is_file() {
                    return Err(format!(
                        "Target rules file not found: {}",
                        proposal.target_file
                    ));
                }
                let raw = fs::read_to_string(&target)
                    .map_err(|e| format!("read rules file failed: {}", e))?;
                let mut data: Value = serde_json::from_str(&raw)
                    .map_err(|e| format!("parse rules file failed: {}", e))?;
                let rule_id = proposal
                    .payload
                    .get("rule_id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "retire_rule payload requires 'rule_id'".to_string())?;
                let mut found = false;
                if let Some(rules) = data.get_mut("rules").and_then(|v| v.as_array_mut()) {
                    for existing in rules.iter_mut() {
                        if existing.get("id").and_then(|v| v.as_str()) == Some(rule_id) {
                            existing["active"] = json!(false);
                            existing["retired_at"] = json!(utc_now_iso());
                            existing["retired_reason"] = json!(proposal.rationale);
                            found = true;
                            break;
                        }
                    }
                }
                if !found {
                    return Err(format!(
                        "NOT_FOUND: Rule '{}' not found in {}",
                        rule_id, proposal.target_file
                    ));
                }
                let out = serde_json::to_string_pretty(&data).unwrap_or_default() + "\n";
                fs::write(&target, out).map_err(|e| format!("write rules file failed: {}", e))?;
            }
            "playbook_note" => {
                let entry_id = proposal
                    .payload
                    .get("id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| {
                        format!(
                            "NOTE_{}",
                            uuid::Uuid::new_v4().simple().to_string()[..6].to_ascii_uppercase()
                        )
                    });
                let body = proposal
                    .payload
                    .get("markdown")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(proposal.rationale.trim());
                let block = format!(
                    "\n\n### [{}] {}\n- Added: {} (from `{}` / `{}`)\n- Rationale: {}\n\n{}\n",
                    entry_id,
                    proposal.title,
                    utc_now_iso(),
                    proposal.run_id.as_deref().unwrap_or("manual"),
                    proposal.proposal_id,
                    proposal.rationale,
                    body
                );
                let existing = fs::read_to_string(&target).unwrap_or_else(|_| "# Playbook\n".to_string());
                let updated = format!("{}{}", existing.trim_end(), block);
                fs::write(&target, updated)
                    .map_err(|e| format!("write playbook note failed: {}", e))?;
            }
            "harness_upgrade" => {
                crate::harness_evo::validate_and_apply_approved_upgrade(&self.data_dir, proposal)?;
            }
            other => return Err(format!("Unsupported proposal kind: {}", other)),
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evolution_blocks_same_prefix_traversal_and_non_human_review() {
        let dir = std::env::temp_dir().join(format!("ade_evo_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("knowledge")).unwrap();
        fs::create_dir_all(dir.join("knowledge_evil")).unwrap();
        let evo = EvolutionManager::new(&dir);

        // Same-prefix sibling directory escape MUST be rejected!
        assert!(evo
            .create_proposal(
                "playbook_rule",
                "Bad",
                "Escape",
                "knowledge/../knowledge_evil/pwn.json",
                json!({ "id": "R1" }),
                None,
            )
            .is_err());
        assert!(evo
            .create_proposal(
                "playbook_rule",
                "Bad2",
                "Escape2",
                "../knowledge_evil/pwn.json",
                json!({ "id": "R2" }),
                None,
            )
            .is_err());

        // Valid rule proposal
        let p = evo
            .create_proposal(
                "playbook_rule",
                "Add R_TEST",
                "Catch timeout",
                "knowledge/rules.json",
                json!({ "id": "R_TEST", "contains": "TIMEOUT" }),
                Some("run_1"),
            )
            .unwrap();

        // AI/non-human actor blocked
        let denied = evo.review_proposal(&p.proposal_id, true, "auto", "ai");
        assert!(denied.is_err());
        assert!(denied.unwrap_err().contains("PERMISSION_DENIED"));

        // Human accept writes rule
        let acc = evo
            .review_proposal(&p.proposal_id, true, "approved", "human")
            .unwrap();
        assert_eq!(acc.status, "ACCEPTED");
        let rules_json: Value =
            serde_json::from_str(&fs::read_to_string(dir.join("knowledge/rules.json")).unwrap())
                .unwrap();
        assert_eq!(rules_json["rules"][0]["id"].as_str(), Some("R_TEST"));
        assert_eq!(rules_json["rules"][0]["active"].as_bool(), Some(true));

        // Retire rule
        let pr = evo
            .create_proposal(
                "retire_rule",
                "Retire R_TEST",
                "Superseded",
                "knowledge/rules.json",
                json!({ "rule_id": "R_TEST" }),
                None,
            )
            .unwrap();
        let acc_ret = evo
            .review_proposal(&pr.proposal_id, true, "ok", "human")
            .unwrap();
        assert_eq!(acc_ret.status, "ACCEPTED");
        let rules_json2: Value =
            serde_json::from_str(&fs::read_to_string(dir.join("knowledge/rules.json")).unwrap())
                .unwrap();
        assert_eq!(rules_json2["rules"][0]["active"].as_bool(), Some(false));

        // Playbook note
        let pn = evo
            .create_proposal(
                "playbook_note",
                "SPI Note",
                "Clock drift",
                "knowledge/playbook.md",
                json!({ "id": "N1", "markdown": "Check prescaler." }),
                Some("run_1"),
            )
            .unwrap();
        let _ = evo
            .review_proposal(&pn.proposal_id, true, "ok", "human")
            .unwrap();
        let md = fs::read_to_string(dir.join("knowledge/playbook.md")).unwrap();
        assert!(md.contains("[N1] SPI Note"));
        assert!(md.contains("Check prescaler."));

        let _ = fs::remove_dir_all(&dir);
    }
}
