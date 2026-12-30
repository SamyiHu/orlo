//! Workspace policy resolution and read/write path confinement for GraphIR runs.
//!
//! Enforces defense-in-depth between:
//! 1. **Graph declaration** (`GraphIR.workspace_policy`: `mode`, `workspace_dir_expr`,
//!    `readonly_paths`, `writable_paths`, `deny_paths`);
//! 2. **Host trust boundary** (registered projects in `registry/projects.json` +
//!    `registry/local.overrides.json`, explicit `readonly_roots` / `writable_roots`,
//!    env `ORLO_ALLOWED_READONLY_ROOTS`, or CLI `--allow-read`);
//! 3. **Hard system deny list** (`runtime.db*`, `local.overrides.json`,
//!    `custom_providers.json`, `.env*`, plus policy `deny_paths`).
//!
//! External projects can be audited in-place **read-only** without copying files into
//! `data_dir` or creating NTFS junctions, while writes stay confined to `runs/<run_id>/`
//! unless explicitly authorized on both graph and host sides.

use crate::git;
use crate::ir::{resolve_value, WorkspacePolicy};
use crate::paths::{norm_slash, user_home_dir};
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Component, Path, PathBuf};

/// System-sensitive basenames that are NEVER readable or writable via workflow path ops,
/// even if a graph omits them from `deny_paths` or points inside `data_dir` / `run_dir`.
const HARD_DENY_BASENAMES: &[&str] = &[
    "runtime.db",
    "runtime.db-wal",
    "runtime.db-shm",
    "local.overrides.json",
    "custom_providers.json",
];

pub fn normalize_lexical(path: &Path) -> PathBuf {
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

/// Canonicalizes `path` when it exists; otherwise canonicalizes its deepest existing ancestor
/// and lexically appends the remaining tail so `..` and symlink/junction escapes are defeated
/// even for not-yet-created target paths.
pub fn canonicalize_best_effort(path: &Path) -> PathBuf {
    if path.exists() {
        return fs::canonicalize(path).unwrap_or_else(|_| normalize_lexical(path));
    }
    let mut ancestor = path.to_path_buf();
    let mut tail = Vec::new();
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
    let mut out = if ancestor.exists() {
        fs::canonicalize(&ancestor).unwrap_or_else(|_| normalize_lexical(&ancestor))
    } else {
        normalize_lexical(path)
    };
    if ancestor.exists() {
        for seg in tail.into_iter().rev() {
            if seg == ".." {
                out.pop();
            } else if seg != "." {
                out.push(seg);
            }
        }
    }
    normalize_lexical(&out)
}

fn normalized_components(path: &Path) -> Vec<String> {
    let s = norm_slash(path);
    s.split('/')
        .filter(|seg| !seg.is_empty())
        .map(|seg| {
            if cfg!(windows) {
                seg.to_ascii_lowercase()
            } else {
                seg.to_string()
            }
        })
        .collect()
}

/// Component-wise prefix check (`child` is equal to or inside `parent`), immune to
/// Windows `\\?\` prefixes and drive/path casing differences, and never fooled by
/// sibling prefixes like `/foo/bar2` vs `/foo/bar`.
pub fn path_has_prefix(child: &Path, parent: &Path) -> bool {
    let c = normalized_components(child);
    let p = normalized_components(parent);
    if p.is_empty() || c.len() < p.len() {
        return false;
    }
    c[..p.len()] == p[..]
}

fn same_canonical_path(a: &Path, b: &Path) -> bool {
    normalized_components(a) == normalized_components(b)
}

/// Strict confinement helper (single root): used for `runs/` artifacts, uploads, and deletion.
pub fn resolve_confined_under(base_dir: &Path, raw_rel_or_abs: &str) -> Result<PathBuf, String> {
    let trimmed = raw_rel_or_abs.trim();
    if trimmed.is_empty() {
        return Err("path must not be empty".to_string());
    }
    let base_canon = canonicalize_best_effort(base_dir);
    let p = Path::new(trimmed);
    let candidate_raw = if p.is_absolute() {
        p.to_path_buf()
    } else {
        base_canon.join(p)
    };
    let canon = canonicalize_best_effort(&candidate_raw);
    if !path_has_prefix(&canon, &base_canon) {
        return Err(format!("path escapes allowed directory: {}", raw_rel_or_abs));
    }
    Ok(canon)
}

fn expand_root_placeholders(raw: &str, data_dir: &Path) -> String {
    let root_s = norm_slash(data_dir);
    let home_s = norm_slash(Path::new(&user_home_dir()));
    let mut out = raw
        .trim()
        .replace("${ORLO_ROOT}", &root_s)
        .replace("${WORKFLOW_ROOT}", &root_s)
        .replace("${USER_HOME}", &home_s);
    if out.starts_with("~/") || out.starts_with("~\\") {
        out = format!("{}/{}", home_s.trim_end_matches('/'), &out[2..]);
    }
    out
}

fn push_unique_dir(list: &mut Vec<PathBuf>, dir: PathBuf) {
    if !list.iter().any(|existing| same_canonical_path(existing, &dir)) {
        list.push(dir);
    }
}

/// Host-level trusted external roots loaded from:
/// - Registered projects (`registry/projects.json` + `registry/local.overrides.json` `projects[]`)
/// - Explicit `readonly_roots` / `writable_roots` in `registry/local.overrides.json`
/// - Process env `ORLO_ALLOWED_READONLY_ROOTS` (platform path-list separated)
/// - Caller-supplied ad-hoc `extra_readonly_roots` (e.g. CLI `--allow-read`)
#[derive(Debug, Clone)]
pub struct TrustedWorkspaceRoots {
    pub data_dir: PathBuf,
    pub readonly_roots: Vec<PathBuf>,
    pub writable_roots: Vec<PathBuf>,
}

impl TrustedWorkspaceRoots {
    pub fn load(data_dir: &Path, extra_readonly_roots: &[PathBuf]) -> Self {
        let data_canon = canonicalize_best_effort(data_dir);
        let mut readonly_roots: Vec<PathBuf> = Vec::new();
        let mut writable_roots: Vec<PathBuf> = Vec::new();

        // 1. Registered projects -> read-only by default
        for proj in git::load_projects_registry(data_dir) {
            if let Some(p_str) = proj.get("path").and_then(|v| v.as_str()) {
                let p = PathBuf::from(p_str);
                if p.is_dir() {
                    let canon = canonicalize_best_effort(&p);
                    if !same_canonical_path(&canon, &data_canon) {
                        push_unique_dir(&mut readonly_roots, canon);
                    }
                }
            }
        }

        // 2. Machine-local overrides (`registry/local.overrides.json`)
        let overrides_path = data_dir.join("registry").join("local.overrides.json");
        if let Ok(raw) = fs::read_to_string(&overrides_path) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                // Top-level or nested `workspace.readonly_roots`
                let ro_arrays = [
                    val.get("readonly_roots").and_then(|v| v.as_array()),
                    val.get("workspace")
                        .and_then(|w| w.get("readonly_roots"))
                        .and_then(|v| v.as_array()),
                ];
                for arr in ro_arrays.into_iter().flatten() {
                    for item in arr {
                        if let Some(s) = item.as_str() {
                            let expanded = expand_root_placeholders(s, data_dir);
                            if expanded.is_empty() {
                                continue;
                            }
                            let p = PathBuf::from(&expanded);
                            if p.exists() {
                                let canon = canonicalize_best_effort(&p);
                                if !same_canonical_path(&canon, &data_canon) {
                                    push_unique_dir(&mut readonly_roots, canon);
                                }
                            }
                        }
                    }
                }

                // Top-level or nested `workspace.writable_roots`
                let wr_arrays = [
                    val.get("writable_roots").and_then(|v| v.as_array()),
                    val.get("workspace")
                        .and_then(|w| w.get("writable_roots"))
                        .and_then(|v| v.as_array()),
                ];
                for arr in wr_arrays.into_iter().flatten() {
                    for item in arr {
                        if let Some(s) = item.as_str() {
                            let expanded = expand_root_placeholders(s, data_dir);
                            if expanded.is_empty() {
                                continue;
                            }
                            let p = PathBuf::from(&expanded);
                            if p.exists() {
                                let canon = canonicalize_best_effort(&p);
                                push_unique_dir(&mut writable_roots, canon.clone());
                                if !same_canonical_path(&canon, &data_canon) {
                                    push_unique_dir(&mut readonly_roots, canon);
                                }
                            }
                        }
                    }
                }

                // Projects explicitly opted into `workflow_writable: true`
                if let Some(projs) = val.get("projects").and_then(|v| v.as_array()) {
                    for proj in projs {
                        if proj
                            .get("workflow_writable")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false)
                        {
                            if let Some(p_str) = proj.get("path").and_then(|v| v.as_str()) {
                                let expanded = expand_root_placeholders(p_str, data_dir);
                                let p = PathBuf::from(&expanded);
                                if p.is_dir() {
                                    let canon = canonicalize_best_effort(&p);
                                    push_unique_dir(&mut writable_roots, canon.clone());
                                    if !same_canonical_path(&canon, &data_canon) {
                                        push_unique_dir(&mut readonly_roots, canon);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // 3. Env `ORLO_ALLOWED_READONLY_ROOTS` (';' on Windows, ':' on Unix)
        if let Ok(env_roots) = std::env::var("ORLO_ALLOWED_READONLY_ROOTS") {
            for p in std::env::split_paths(&env_roots) {
                let s = p.to_string_lossy();
                if s.trim().is_empty() {
                    continue;
                }
                if p.exists() {
                    let canon = canonicalize_best_effort(&p);
                    if !same_canonical_path(&canon, &data_canon) {
                        push_unique_dir(&mut readonly_roots, canon);
                    }
                }
            }
        }

        // 4. Caller-supplied ad-hoc read-only roots (e.g. CLI `--allow-read`)
        for p in extra_readonly_roots {
            if p.exists() {
                let canon = canonicalize_best_effort(p);
                if !same_canonical_path(&canon, &data_canon) {
                    push_unique_dir(&mut readonly_roots, canon);
                }
            }
        }

        Self {
            data_dir: data_canon,
            readonly_roots,
            writable_roots,
        }
    }

    pub fn is_trusted_read(&self, canon: &Path) -> bool {
        if path_has_prefix(canon, &self.data_dir) {
            return true;
        }
        self.readonly_roots
            .iter()
            .any(|r| path_has_prefix(canon, r))
            || self
                .writable_roots
                .iter()
                .any(|r| path_has_prefix(canon, r))
    }

    pub fn is_trusted_write(&self, canon: &Path) -> bool {
        self.writable_roots
            .iter()
            .any(|r| path_has_prefix(canon, r))
    }

    pub fn summary_json(&self) -> Value {
        json!({
            "data_dir": norm_slash(&self.data_dir),
            "readonly_roots": self.readonly_roots.iter().map(|p| norm_slash(p)).collect::<Vec<_>>(),
            "writable_roots": self.writable_roots.iter().map(|p| norm_slash(p)).collect::<Vec<_>>(),
        })
    }
}

/// Adds a directory to `registry/local.overrides.json` -> `readonly_roots` (idempotent).
pub fn add_readonly_root(data_dir: &Path, raw_dir: &str) -> Result<Value, String> {
    let trimmed = raw_dir.trim();
    if trimmed.is_empty() {
        return Err("readonly root path must not be empty".to_string());
    }
    let p = PathBuf::from(trimmed);
    if !p.exists() {
        return Err(format!("path does not exist: {}", trimmed));
    }
    let canon = canonicalize_best_effort(&p);
    let norm = norm_slash(&canon);

    let reg_dir = data_dir.join("registry");
    fs::create_dir_all(&reg_dir).map_err(|e| format!("create registry dir failed: {}", e))?;
    let ov_path = reg_dir.join("local.overrides.json");
    let mut root_val: Value = fs::read_to_string(&ov_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .filter(|v: &Value| v.is_object())
        .unwrap_or_else(|| json!({}));

    let arr = root_val
        .as_object_mut()
        .expect("object")
        .entry("readonly_roots".to_string())
        .or_insert_with(|| json!([]));
    if !arr.is_array() {
        *arr = json!([]);
    }
    let list = arr.as_array_mut().expect("array");
    let already = list.iter().any(|v| {
        v.as_str()
            .map(|s| same_canonical_path(&canonicalize_best_effort(Path::new(s)), &canon))
            .unwrap_or(false)
    });
    if !already {
        list.push(json!(norm));
    }
    let text = serde_json::to_string_pretty(&root_val).unwrap_or_default() + "\n";
    fs::write(&ov_path, text).map_err(|e| format!("write local.overrides.json failed: {}", e))?;

    Ok(json!({
        "ok": true,
        "added": !already,
        "path": norm,
        "overrides_file": norm_slash(&ov_path),
    }))
}

/// Removes a directory from `registry/local.overrides.json` -> `readonly_roots`.
pub fn remove_readonly_root(data_dir: &Path, raw_dir: &str) -> Result<Value, String> {
    let trimmed = raw_dir.trim();
    if trimmed.is_empty() {
        return Err("readonly root path must not be empty".to_string());
    }
    let target = canonicalize_best_effort(Path::new(trimmed));
    let ov_path = data_dir.join("registry").join("local.overrides.json");
    if !ov_path.is_file() {
        return Ok(json!({ "ok": true, "removed": false, "path": norm_slash(&target) }));
    }
    let mut root_val: Value = fs::read_to_string(&ov_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .filter(|v: &Value| v.is_object())
        .unwrap_or_else(|| json!({}));
    let mut removed = false;
    if let Some(list) = root_val
        .as_object_mut()
        .and_then(|m| m.get_mut("readonly_roots"))
        .and_then(|v| v.as_array_mut())
    {
        let before = list.len();
        list.retain(|v| {
            let Some(s) = v.as_str() else {
                return true;
            };
            !same_canonical_path(&canonicalize_best_effort(Path::new(s)), &target)
        });
        removed = list.len() != before;
    }
    if removed {
        let text = serde_json::to_string_pretty(&root_val).unwrap_or_default() + "\n";
        fs::write(&ov_path, text)
            .map_err(|e| format!("write local.overrides.json failed: {}", e))?;
    }
    Ok(json!({
        "ok": true,
        "removed": removed,
        "path": norm_slash(&target),
        "overrides_file": norm_slash(&ov_path),
    }))
}

fn is_unresolved_template(s: &str) -> bool {
    let t = s.trim();
    t.is_empty() || (t.contains("{{") && t.contains("}}"))
}

fn has_hard_denied_basename(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    if lower == ".env" || lower.starts_with(".env.") {
        return true;
    }
    HARD_DENY_BASENAMES
        .iter()
        .any(|d| lower.eq_ignore_ascii_case(d))
}

#[derive(Debug, Clone)]
struct PolicyDenyRule {
    raw: String,
    is_dir_hint: bool,
}

/// Resolved per-node workspace policy combining `GraphIR.workspace_policy` + host trust roots.
#[derive(Debug, Clone)]
pub struct EffectiveWorkspace {
    pub mode: String,
    data_dir_canon: PathBuf,
    run_dir_canon: PathBuf,
    bound_workspace_dir: Option<PathBuf>,
    bound_workspace_writable: bool,
    extra_read_roots: Vec<PathBuf>,
    extra_write_roots: Vec<PathBuf>,
    deny_rules: Vec<PolicyDenyRule>,
    /// External paths declared in graph policy that failed the host trust boundary.
    rejected_external_roots: Vec<PathBuf>,
}

impl EffectiveWorkspace {
    pub fn resolve(
        data_dir: &Path,
        policy: &WorkspacePolicy,
        scope: &Value,
        run_dir: &Path,
        extra_readonly_roots: &[PathBuf],
    ) -> Self {
        let trusted = TrustedWorkspaceRoots::load(data_dir, extra_readonly_roots);
        let data_dir_canon = trusted.data_dir.clone();
        let run_dir_canon = canonicalize_best_effort(run_dir);
        let mode = if policy.mode.trim().eq_ignore_ascii_case("external_bound") {
            "external_bound".to_string()
        } else {
            "isolated".to_string()
        };

        let deny_rules: Vec<PolicyDenyRule> = policy
            .deny_paths
            .iter()
            .filter_map(|raw| {
                let norm = raw.trim().replace('\\', "/");
                let is_dir_hint = norm.ends_with('/');
                let clean = norm
                    .trim_start_matches("./")
                    .trim_end_matches('/')
                    .to_string();
                if clean.is_empty() {
                    None
                } else {
                    Some(PolicyDenyRule {
                        raw: clean,
                        is_dir_hint,
                    })
                }
            })
            .collect();

        let mut extra_read_roots: Vec<PathBuf> = Vec::new();
        let mut extra_write_roots: Vec<PathBuf> = Vec::new();
        let mut rejected_external_roots: Vec<PathBuf> = Vec::new();
        let mut bound_workspace_dir: Option<PathBuf> = None;

        let resolve_candidate = |raw_expr: &str, base: &Path| -> Option<PathBuf> {
            let val = resolve_value(&json!(raw_expr), scope);
            let s = val.as_str()?.trim();
            if is_unresolved_template(s) {
                return None;
            }
            let p = Path::new(s);
            let full = if p.is_absolute() {
                p.to_path_buf()
            } else {
                base.join(p)
            };
            Some(canonicalize_best_effort(&full))
        };

        // 1. Resolve `workspace_dir_expr` when in `external_bound` mode
        if mode == "external_bound" && !policy.workspace_dir_expr.trim().is_empty() {
            if let Some(canon) = resolve_candidate(&policy.workspace_dir_expr, &data_dir_canon) {
                if trusted.is_trusted_read(&canon) {
                    if !same_canonical_path(&canon, &data_dir_canon) {
                        push_unique_dir(&mut extra_read_roots, canon.clone());
                    }
                    bound_workspace_dir = Some(canon);
                } else {
                    push_unique_dir(&mut rejected_external_roots, canon);
                }
            }
        }

        let rel_base = bound_workspace_dir
            .as_deref()
            .unwrap_or(&data_dir_canon);

        // 2. Resolve `readonly_paths` (only extends beyond `data_dir` when trusted on host)
        for entry in &policy.readonly_paths {
            if let Some(canon) = resolve_candidate(entry, rel_base) {
                if path_has_prefix(&canon, &data_dir_canon) {
                    continue;
                }
                if mode == "external_bound" {
                    if trusted.is_trusted_read(&canon) {
                        push_unique_dir(&mut extra_read_roots, canon);
                    } else {
                        push_unique_dir(&mut rejected_external_roots, canon);
                    }
                }
            }
        }

        // 3. Resolve `writable_paths` (requires BOTH graph policy AND host `writable_roots`)
        for entry in &policy.writable_paths {
            if let Some(canon) = resolve_candidate(entry, rel_base) {
                if path_has_prefix(&canon, &run_dir_canon) {
                    continue;
                }
                if mode == "external_bound" && trusted.is_trusted_write(&canon) {
                    push_unique_dir(&mut extra_write_roots, canon.clone());
                    if !path_has_prefix(&canon, &data_dir_canon) {
                        push_unique_dir(&mut extra_read_roots, canon);
                    }
                }
            }
        }

        let bound_workspace_writable = bound_workspace_dir
            .as_ref()
            .map(|ws| extra_write_roots.iter().any(|w| path_has_prefix(ws, w)))
            .unwrap_or(false);

        Self {
            mode,
            data_dir_canon,
            run_dir_canon,
            bound_workspace_dir,
            bound_workspace_writable,
            extra_read_roots,
            extra_write_roots,
            deny_rules,
            rejected_external_roots,
        }
    }

    pub fn bound_workspace_dir(&self) -> Option<&Path> {
        self.bound_workspace_dir.as_deref()
    }

    pub fn is_bound_workspace_writable(&self) -> bool {
        self.bound_workspace_writable
    }

    /// Preferred working directory for `agent_skill` / `foreach` / `agent_router` sessions.
    pub fn agent_cwd(&self, fallback_dir: &Path) -> PathBuf {
        if let Some(ws) = &self.bound_workspace_dir {
            if ws.is_dir() && !self.is_denied(ws, false) {
                return ws.clone();
            }
        }
        fallback_dir.to_path_buf()
    }

    /// Preferred working directory for `exec_shell_command`:
    /// - Keeps `data_dir` by default for backwards compatibility with repo-local scripts
    /// - Honors explicit `config.cwd` (validated read-only) or `config.use_workspace_cwd: true`
    pub fn shell_cwd(&self, node_cfg: &Map<String, Value>, scope: &Value) -> Result<PathBuf, String> {
        if let Some(raw_cwd) = node_cfg
            .get("cwd")
            .map(|v| resolve_value(v, scope))
            .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty())
        {
            let resolved = self.resolve_read(&raw_cwd, false)?;
            if !resolved.is_dir() {
                return Err(format!("configured shell cwd is not a directory: {}", raw_cwd));
            }
            return Ok(resolved);
        }
        if node_cfg
            .get("use_workspace_cwd")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            if let Some(ws) = &self.bound_workspace_dir {
                if ws.is_dir() && !self.is_denied(ws, false) {
                    return Ok(ws.clone());
                }
            }
        }
        Ok(self.data_dir_canon.clone())
    }

    fn is_denied(&self, canon: &Path, allow_current_run_dir: bool) -> bool {
        if has_hard_denied_basename(canon) {
            return true;
        }
        if allow_current_run_dir && path_has_prefix(canon, &self.run_dir_canon) {
            return false;
        }
        for rule in &self.deny_rules {
            let p = Path::new(&rule.raw);
            if p.is_absolute() {
                let deny_canon = canonicalize_best_effort(p);
                if path_has_prefix(canon, &deny_canon) {
                    return true;
                }
                continue;
            }
            if path_has_prefix(canon, &self.data_dir_canon.join(&rule.raw)) {
                return true;
            }
            if let Some(ws) = &self.bound_workspace_dir {
                if path_has_prefix(canon, &ws.join(&rule.raw)) {
                    return true;
                }
            }
            for r in &self.extra_read_roots {
                if r.is_dir() && path_has_prefix(canon, &r.join(&rule.raw)) {
                    return true;
                }
            }
            if !rule.is_dir_hint && !rule.raw.contains('/') {
                if let Some(fname) = canon.file_name().and_then(|s| s.to_str()) {
                    let matched = if cfg!(windows) {
                        fname.eq_ignore_ascii_case(&rule.raw)
                    } else {
                        fname == rule.raw
                    };
                    if matched {
                        return true;
                    }
                }
            }
        }
        false
    }

    /// Resolves a **read-only** path against `data_dir` and any host-trusted external
    /// roots authorized by `workspace_policy`.
    pub fn resolve_read(
        &self,
        raw_rel_or_abs: &str,
        allow_current_run_dir: bool,
    ) -> Result<PathBuf, String> {
        let trimmed = raw_rel_or_abs.trim();
        if trimmed.is_empty() {
            return Err("path must not be empty".to_string());
        }
        let p = Path::new(trimmed);

        let canon = if p.is_absolute() {
            canonicalize_best_effort(p)
        } else {
            let under_data = self.data_dir_canon.join(p);
            if under_data.exists() || self.bound_workspace_dir.is_none() {
                canonicalize_best_effort(&under_data)
            } else if let Some(ws) = &self.bound_workspace_dir {
                let under_ws = ws.join(p);
                if under_ws.exists() {
                    canonicalize_best_effort(&under_ws)
                } else {
                    // Still canonicalize under `ws` so missing-file errors point at the bound workspace
                    canonicalize_best_effort(&under_ws)
                }
            } else {
                canonicalize_best_effort(&under_data)
            }
        };

        if self.is_denied(&canon, allow_current_run_dir) {
            return Err(format!(
                "path blocked by workspace deny_paths: {}",
                raw_rel_or_abs
            ));
        }

        if path_has_prefix(&canon, &self.data_dir_canon) {
            return Ok(canon);
        }

        if self.mode != "external_bound" {
            return Err(format!(
                "path escapes allowed directory (graph workspace_policy is 'isolated'): {}",
                raw_rel_or_abs
            ));
        }

        if self
            .extra_read_roots
            .iter()
            .any(|root| path_has_prefix(&canon, root))
        {
            return Ok(canon);
        }

        if self
            .rejected_external_roots
            .iter()
            .any(|rej| path_has_prefix(&canon, rej))
        {
            return Err(format!(
                "external read path is not under a trusted root: {} (register it as a project, run `wf workspace allow-read <dir>`, add it to registry/local.overrides.json readonly_roots, or pass --allow-read)",
                raw_rel_or_abs
            ));
        }

        Err(format!(
            "path escapes allowed directory: {}",
            raw_rel_or_abs
        ))
    }

    /// Resolves a **writable** path: always permits `runs/<run_id>/`, plus external paths
    /// authorized by BOTH `workspace_policy.writable_paths` AND host `writable_roots`.
    /// Read-only external projects / `readonly_roots` are strictly rejected for writes.
    pub fn resolve_write(&self, raw_rel_or_abs: &str) -> Result<PathBuf, String> {
        let trimmed = raw_rel_or_abs.trim();
        if trimmed.is_empty() {
            return Err("path must not be empty".to_string());
        }
        let p = Path::new(trimmed);
        let candidate = if p.is_absolute() {
            p.to_path_buf()
        } else {
            self.run_dir_canon.join(p)
        };
        let canon = canonicalize_best_effort(&candidate);

        if has_hard_denied_basename(&canon) {
            return Err(format!(
                "write blocked by protected filename policy: {}",
                raw_rel_or_abs
            ));
        }

        if path_has_prefix(&canon, &self.run_dir_canon) {
            return Ok(canon);
        }

        if self.is_denied(&canon, false) {
            return Err(format!(
                "write blocked by workspace deny_paths: {}",
                raw_rel_or_abs
            ));
        }

        if self
            .extra_write_roots
            .iter()
            .any(|root| path_has_prefix(&canon, root))
        {
            return Ok(canon);
        }

        Err(format!(
            "write denied (read-only or outside writable_paths): {}",
            raw_rel_or_abs
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_tmp(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("{}_{}", prefix, uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn external_readonly_project_allowed_for_read_but_denied_for_write() {
        let data_dir = mk_tmp("ade_ws_data");
        let ext_proj = mk_tmp("ade_ws_ext");
        fs::create_dir_all(data_dir.join("registry")).unwrap();
        fs::create_dir_all(data_dir.join("runs/run_1")).unwrap();
        fs::create_dir_all(ext_proj.join("src")).unwrap();
        let src_file = ext_proj.join("src/main.c");
        fs::write(&src_file, "int main(void) { return 0; }\r\n").unwrap();

        // Register external project in local.overrides.json (read-only by default)
        fs::write(
            data_dir.join("registry/local.overrides.json"),
            json!({
                "projects": [
                    { "id": "ext-demo", "name": "Ext Demo", "path": norm_slash(&ext_proj) }
                ]
            })
            .to_string(),
        )
        .unwrap();

        let policy = WorkspacePolicy {
            mode: "external_bound".to_string(),
            workspace_dir_expr: "{{params.target_project}}".to_string(),
            readonly_paths: vec!["{{params.target_project}}".to_string()],
            writable_paths: Vec::new(),
            deny_paths: vec![
                "runs/".to_string(),
                "runtime.db".to_string(),
                "local.overrides.json".to_string(),
            ],
        };
        let scope = json!({
            "params": { "target_project": norm_slash(&ext_proj) }
        });
        let run_dir = data_dir.join("runs/run_1");
        let ws = EffectiveWorkspace::resolve(&data_dir, &policy, &scope, &run_dir, &[]);

        // Absolute read under bound external project -> OK
        let got_abs = ws.resolve_read(&norm_slash(&src_file), false).unwrap();
        assert!(same_canonical_path(&got_abs, &canonicalize_best_effort(&src_file)));

        // Relative read falls back to bound external workspace when absent from data_dir -> OK
        let got_rel = ws.resolve_read("src/main.c", false).unwrap();
        assert!(same_canonical_path(&got_rel, &canonicalize_best_effort(&src_file)));

        // Write into read-only external project -> DENIED
        let wr_err = ws
            .resolve_write(&norm_slash(&ext_proj.join("src/new.c")))
            .unwrap_err();
        assert!(wr_err.contains("write denied"), "err={}", wr_err);

        // Write into current run_dir -> OK
        let run_out = ws.resolve_write("report.md").unwrap();
        assert!(path_has_prefix(&run_out, &canonicalize_best_effort(&run_dir)));

        // Protected files inside data_dir -> DENIED
        let ov_err = ws
            .resolve_read("registry/local.overrides.json", false)
            .unwrap_err();
        assert!(ov_err.contains("deny_paths"), "err={}", ov_err);

        // Current run artifact readable ONLY when allow_current_run_dir = true
        let own_art = run_dir.join("manifest.md");
        fs::write(&own_art, "ok").unwrap();
        assert!(ws.resolve_read("runs/run_1/manifest.md", false).is_err());
        assert!(ws.resolve_read("runs/run_1/manifest.md", true).is_ok());

        // Other run's files still denied even when allow_current_run_dir = true
        fs::create_dir_all(data_dir.join("runs/run_other")).unwrap();
        fs::write(data_dir.join("runs/run_other/secret.md"), "nope").unwrap();
        assert!(ws.resolve_read("runs/run_other/secret.md", true).is_err());

        let _ = fs::remove_dir_all(&data_dir);
        let _ = fs::remove_dir_all(&ext_proj);
    }

    #[test]
    fn untrusted_external_and_isolated_graph_are_both_rejected() {
        let data_dir = mk_tmp("ade_ws_data2");
        let ext_untrusted = mk_tmp("ade_ws_untrusted");
        let ext_trusted = mk_tmp("ade_ws_trusted");
        fs::create_dir_all(data_dir.join("registry")).unwrap();
        fs::create_dir_all(data_dir.join("runs/run_2")).unwrap();
        fs::write(ext_untrusted.join("a.c"), "int a;\n").unwrap();
        fs::write(ext_trusted.join("b.c"), "int b;\n").unwrap();

        add_readonly_root(&data_dir, &norm_slash(&ext_trusted)).unwrap();

        // 1) external_bound pointing at UNTRUSTED external dir -> rejected with actionable guidance
        let ext_policy = WorkspacePolicy {
            mode: "external_bound".to_string(),
            workspace_dir_expr: "{{params.target_project}}".to_string(),
            readonly_paths: vec!["{{params.target_project}}".to_string()],
            writable_paths: Vec::new(),
            deny_paths: vec!["runs/".to_string(), "runtime.db".to_string()],
        };
        let ws_untrusted = EffectiveWorkspace::resolve(
            &data_dir,
            &ext_policy,
            &json!({ "params": { "target_project": norm_slash(&ext_untrusted) } }),
            &data_dir.join("runs/run_2"),
            &[],
        );
        let err = ws_untrusted
            .resolve_read(&norm_slash(&ext_untrusted.join("a.c")), false)
            .unwrap_err();
        assert!(err.contains("not under a trusted root"), "err={}", err);

        // 2) Same dir passes when explicitly authorized via extra_readonly_roots (--allow-read)
        let ws_adhoc = EffectiveWorkspace::resolve(
            &data_dir,
            &ext_policy,
            &json!({ "params": { "target_project": norm_slash(&ext_untrusted) } }),
            &data_dir.join("runs/run_2"),
            std::slice::from_ref(&ext_untrusted),
        );
        assert!(ws_adhoc
            .resolve_read(&norm_slash(&ext_untrusted.join("a.c")), false)
            .is_ok());

        // 3) `isolated` graph rejects EVEN a host-trusted readonly root
        let iso_policy = WorkspacePolicy::default();
        let ws_iso = EffectiveWorkspace::resolve(
            &data_dir,
            &iso_policy,
            &json!({}),
            &data_dir.join("runs/run_2"),
            &[],
        );
        let iso_err = ws_iso
            .resolve_read(&norm_slash(&ext_trusted.join("b.c")), false)
            .unwrap_err();
        assert!(iso_err.contains("isolated"), "err={}", iso_err);

        // 4) Traversal `..` escaping trusted root is blocked
        let ws_trusted = EffectiveWorkspace::resolve(
            &data_dir,
            &ext_policy,
            &json!({ "params": { "target_project": norm_slash(&ext_trusted) } }),
            &data_dir.join("runs/run_2"),
            &[],
        );
        let esc = format!("{}/../{}", norm_slash(&ext_trusted), ext_untrusted.file_name().unwrap().to_string_lossy());
        assert!(ws_trusted.resolve_read(&esc, false).is_err());

        // 5) Revoking readonly root cleans it up
        let rem = remove_readonly_root(&data_dir, &norm_slash(&ext_trusted)).unwrap();
        assert_eq!(rem["removed"], true);
        let ws_after = EffectiveWorkspace::resolve(
            &data_dir,
            &ext_policy,
            &json!({ "params": { "target_project": norm_slash(&ext_trusted) } }),
            &data_dir.join("runs/run_2"),
            &[],
        );
        assert!(ws_after
            .resolve_read(&norm_slash(&ext_trusted.join("b.c")), false)
            .is_err());

        let _ = fs::remove_dir_all(&data_dir);
        let _ = fs::remove_dir_all(&ext_untrusted);
        let _ = fs::remove_dir_all(&ext_trusted);
    }

    #[test]
    fn explicit_writable_root_and_graph_writable_paths_enable_write() {
        let data_dir = mk_tmp("ade_ws_wr_data");
        let ext_out = mk_tmp("ade_ws_wr_out");
        fs::create_dir_all(data_dir.join("registry")).unwrap();
        fs::create_dir_all(data_dir.join("runs/run_w")).unwrap();
        fs::write(
            data_dir.join("registry/local.overrides.json"),
            json!({ "writable_roots": [norm_slash(&ext_out)] }).to_string(),
        )
        .unwrap();

        let policy = WorkspacePolicy {
            mode: "external_bound".to_string(),
            workspace_dir_expr: "{{params.out_dir}}".to_string(),
            readonly_paths: Vec::new(),
            writable_paths: vec!["{{params.out_dir}}".to_string()],
            deny_paths: vec!["runs/".to_string(), "runtime.db".to_string()],
        };
        let ws = EffectiveWorkspace::resolve(
            &data_dir,
            &policy,
            &json!({ "params": { "out_dir": norm_slash(&ext_out) } }),
            &data_dir.join("runs/run_w"),
            &[],
        );
        assert!(ws.is_bound_workspace_writable());
        assert!(ws.resolve_write(&norm_slash(&ext_out.join("gen.svd"))).is_ok());
        // Even inside writable root, `.env` and `runtime.db` stay blocked!
        assert!(ws.resolve_write(&norm_slash(&ext_out.join(".env"))).is_err());
        assert!(ws.resolve_write(&norm_slash(&ext_out.join("runtime.db"))).is_err());

        let _ = fs::remove_dir_all(&data_dir);
        let _ = fs::remove_dir_all(&ext_out);
    }
}
