//! Project registry, Git Worktree isolation, Diff viewer, and Quick Actions runner.
//!
//! 100% parity with `runtime/worktree.py` and `runtime/routes/workbench.py`.

use crate::paths::{norm_slash, user_home_dir};
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::process::Command;

#[derive(Debug, Clone)]
pub struct GitError {
    pub status_code: u16,
    pub code: &'static str,
    pub message: String,
}

impl GitError {
    pub fn not_found(msg: impl Into<String>) -> Self {
        Self {
            status_code: 404,
            code: "not_found",
            message: msg.into(),
        }
    }

    pub fn forbidden(msg: impl Into<String>) -> Self {
        Self {
            status_code: 403,
            code: "forbidden",
            message: msg.into(),
        }
    }

    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self {
            status_code: 400,
            code: "bad_request",
            message: msg.into(),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct AddProjectOpts {
    pub path: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub default_branch: Option<String>,
    #[serde(default)]
    pub quick_actions: Option<Vec<Value>>,
}

const LOCKFILES: &[&str] = &[
    "package-lock.json",
    "uv.lock",
    "yarn.lock",
    "pnpm-lock.yaml",
    "cargo.lock",
    "poetry.lock",
    "composer.lock",
    "gemfile.lock",
];

const BINARY_EXTS: &[&str] = &[
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".pdf", ".zip", ".tar", ".gz",
    ".7z", ".rar", ".exe", ".dll", ".so", ".dylib", ".bin", ".elf", ".hex", ".vsdx", ".docx",
    ".xlsx", ".pptx", ".sqlite", ".db", ".woff", ".woff2", ".ttf", ".otf", ".mp3", ".mp4",
    ".wav", ".pyc", ".pyd",
];

const IGNORED_UNTRACKED_SEGMENTS: &[&str] = &[
    "node_modules",
    "target",
    ".venv",
    "__pycache__",
    ".pytest_cache",
    ".ruff_cache",
    "%SystemDrive%",
    ".next",
    "dist",
];

fn safe_branch_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9._/\-]{1,80}$").expect("valid branch regex"))
}

fn slug_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[^A-Za-z0-9._\-]+").expect("valid slug regex"))
}

fn env_var_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"%([A-Za-z_][A-Za-z0-9_]*)%|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)",
        )
        .expect("valid env var regex")
    })
}

pub fn truncate_head_chars(s: &str, max_chars: usize) -> (String, usize) {
    let total = s.chars().count();
    if total <= max_chars {
        return (s.to_string(), 0);
    }
    let head: String = s.chars().take(max_chars).collect();
    (head, total - max_chars)
}

pub fn truncate_tail_chars(s: &str, max_chars: usize) -> String {
    let total = s.chars().count();
    if total <= max_chars {
        return s.to_string();
    }
    s.chars().skip(total - max_chars).collect()
}

fn expand_env_vars(raw: &str) -> String {
    env_var_re()
        .replace_all(raw, |caps: &regex::Captures| {
            let var_name = caps
                .get(1)
                .or_else(|| caps.get(2))
                .or_else(|| caps.get(3))
                .map(|m| m.as_str())
                .unwrap_or("");
            std::env::var(var_name).unwrap_or_else(|_| caps[0].to_string())
        })
        .into_owned()
}

/// Canonicalizes a path for consistent prefix comparisons across Windows `\\?\` paths,
/// even when the leaf path does not yet exist on disk.
pub fn canonical_for_compare(p: &Path) -> PathBuf {
    if let Ok(c) = fs::canonicalize(p) {
        return c;
    }
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(p)
    };
    let mut existing = abs.as_path();
    let mut tail_parts: Vec<std::ffi::OsString> = Vec::new();
    while !existing.exists() {
        if let Some(name) = existing.file_name() {
            tail_parts.push(name.to_os_string());
        } else {
            break;
        }
        match existing.parent() {
            Some(par) => existing = par,
            None => break,
        }
    }
    let mut base = fs::canonicalize(existing).unwrap_or_else(|_| existing.to_path_buf());
    for part in tail_parts.into_iter().rev() {
        let p_part = Path::new(&part);
        for comp in p_part.components() {
            match comp {
                Component::Normal(seg) => base.push(seg),
                Component::ParentDir => {
                    base.pop();
                }
                Component::CurDir => {}
                Component::Prefix(pre) => base.push(pre.as_os_str()),
                Component::RootDir => {}
            }
        }
    }
    base
}

pub fn expand_path(raw: &str, root_dir: &Path) -> PathBuf {
    let root_str = root_dir.to_string_lossy();
    let home_str = user_home_dir();
    let mut expanded = raw
        .replace("${ORLO_ROOT}", &root_str)
        .replace("${USER_HOME}", &home_str);
    if expanded == "~" {
        expanded = home_str;
    } else if let Some(rest) = expanded.strip_prefix("~/").or_else(|| expanded.strip_prefix("~\\"))
    {
        expanded = PathBuf::from(home_str)
            .join(rest)
            .to_string_lossy()
            .to_string();
    }
    expanded = expand_env_vars(&expanded);
    let p = PathBuf::from(expanded);
    if p.is_absolute() {
        canonical_for_compare(&p)
    } else {
        canonical_for_compare(&root_dir.join(p))
    }
}

fn detect_language(rel_path: &str) -> &'static str {
    let ext = Path::new(rel_path)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| format!(".{}", s.to_ascii_lowercase()))
        .unwrap_or_default();
    match ext.as_str() {
        ".py" => "python",
        ".ts" => "typescript",
        ".tsx" => "tsx",
        ".js" | ".mjs" | ".cjs" => "javascript",
        ".jsx" => "jsx",
        ".c" | ".h" => "c",
        ".cc" | ".cpp" | ".cxx" | ".hpp" | ".hh" => "cpp",
        ".json" => "json",
        ".md" => "markdown",
        ".sh" | ".bash" => "bash",
        ".ps1" => "powershell",
        ".css" => "css",
        ".scss" => "scss",
        ".html" | ".xml" => "xml",
        ".yaml" | ".yml" => "yaml",
        ".toml" => "ini",
        ".sql" => "sql",
        ".rs" => "rust",
        ".go" => "go",
        ".java" => "java",
        _ => "plaintext",
    }
}

fn is_lockfile(rel_path: &str) -> bool {
    let name = Path::new(rel_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    LOCKFILES.contains(&name.as_str())
}

fn is_binary_ext(rel_path: &str) -> bool {
    let ext = Path::new(rel_path)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| format!(".{}", s.to_ascii_lowercase()))
        .unwrap_or_default();
    BINARY_EXTS.contains(&ext.as_str())
}

fn is_binary_file(file_path: &Path) -> bool {
    if is_binary_ext(&file_path.to_string_lossy()) {
        return true;
    }
    let Ok(mut fh) = File::open(file_path) else {
        return false;
    };
    let mut buf = [0u8; 1024];
    let Ok(n) = fh.read(&mut buf) else {
        return false;
    };
    buf[..n].contains(&0)
}

fn safe_rel_target(cwd: &Path, rel_path: &str) -> Result<(String, PathBuf), GitError> {
    let normalized = rel_path.trim().replace('\\', "/");
    let clean_rel = normalized.trim_start_matches('/').to_string();
    if clean_rel.is_empty()
        || clean_rel.starts_with("..")
        || clean_rel.split('/').any(|seg| seg == "..")
    {
        return Err(GitError::forbidden(format!(
            "Invalid relative path: {}",
            rel_path
        )));
    }
    let c_cwd = canonical_for_compare(cwd);
    let target = canonical_for_compare(&c_cwd.join(&clean_rel));
    if !target.starts_with(&c_cwd) {
        return Err(GitError::forbidden(format!(
            "Path escapes repository root: {}",
            rel_path
        )));
    }
    Ok((clean_rel, target))
}

async fn run_git(cwd: &Path, args: &[&str], timeout_secs: u64) -> (i32, String, String) {
    let mut cmd = Command::new("git");
    cmd.args(args)
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let fut = cmd.output();
    match tokio::time::timeout(Duration::from_secs(timeout_secs), fut).await {
        Ok(Ok(out)) => (
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stdout).to_string(),
            String::from_utf8_lossy(&out.stderr).to_string(),
        ),
        Ok(Err(e)) => (124, String::new(), e.to_string()),
        Err(_) => (
            124,
            String::new(),
            format!("git command timed out after {}s", timeout_secs),
        ),
    }
}

pub fn load_projects_registry(data_dir: &Path) -> Vec<Value> {
    let reg_dir = data_dir.join("registry");
    let mut projects_order: Vec<String> = Vec::new();
    let mut projects_map: HashMap<String, Map<String, Value>> = HashMap::new();

    for filename in ["projects.json", "local.overrides.json"] {
        let p = reg_dir.join(filename);
        let Ok(text) = fs::read_to_string(&p) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if let Some(items) = val.get("projects").and_then(|v| v.as_array()) {
            for item in items {
                let Some(obj) = item.as_object() else {
                    continue;
                };
                let Some(pid) = obj
                    .get("id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                if let Some(existing) = projects_map.get_mut(pid) {
                    for (k, v) in obj {
                        existing.insert(k.clone(), v.clone());
                    }
                } else {
                    projects_order.push(pid.to_string());
                    projects_map.insert(pid.to_string(), obj.clone());
                }
            }
        }
    }

    if projects_order.is_empty() {
        let fallback = json!({
            "id": "workflow-self",
            "name": "Workflow Runtime",
            "path": "${ORLO_ROOT}",
            "description": "Current workflow runtime repository",
            "quick_actions": [
                { "id": "cargo_test", "label": "Run cargo test", "command": "cargo test --workspace" },
                { "id": "sync", "label": "Sync harnesses", "command": "orlo sync" }
            ]
        });
        if let Some(obj) = fallback.as_object() {
            projects_order.push("workflow-self".to_string());
            projects_map.insert("workflow-self".to_string(), obj.clone());
        }
    }

    let mut out = Vec::with_capacity(projects_order.len());
    for pid in projects_order {
        let Some(raw) = projects_map.get(&pid) else {
            continue;
        };
        let raw_path = raw
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or("${ORLO_ROOT}");
        let resolved = expand_path(raw_path, data_dir);
        let exists = resolved.is_dir();
        let is_git = exists && resolved.join(".git").exists();
        out.push(json!({
            "id": pid,
            "name": raw.get("name").and_then(|v| v.as_str()).unwrap_or(&pid),
            "description": raw.get("description").and_then(|v| v.as_str()).unwrap_or(""),
            "path": norm_slash(&resolved),
            "exists": exists,
            "is_git": is_git,
            "default_branch": raw.get("default_branch").and_then(|v| v.as_str()).unwrap_or("main"),
            "quick_actions": raw.get("quick_actions").cloned().unwrap_or_else(|| json!([])),
        }));
    }
    out
}

pub fn get_project(data_dir: &Path, project_id: &str) -> Result<Value, GitError> {
    load_projects_registry(data_dir)
        .into_iter()
        .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(project_id))
        .ok_or_else(|| GitError::not_found(format!("Project not found: {}", project_id)))
}

fn same_project_path(a: &str, b: &str) -> bool {
    let na = a.replace('\\', "/");
    let nb = b.replace('\\', "/");
    let ta = na.trim_end_matches('/');
    let tb = nb.trim_end_matches('/');
    if cfg!(windows) {
        ta.eq_ignore_ascii_case(tb)
    } else {
        ta == tb
    }
}

pub fn add_project(data_dir: &Path, opts: AddProjectOpts) -> Result<Value, GitError> {
    let resolved_raw = expand_path(&opts.path, data_dir);
    if !resolved_raw.is_dir() {
        return Err(GitError::bad_request(format!(
            "Project directory does not exist: {}",
            norm_slash(&resolved_raw)
        )));
    }
    let resolved = fs::canonicalize(&resolved_raw).unwrap_or(resolved_raw);
    let norm_target = norm_slash(&resolved);

    let explicit_id = opts
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let existing_all = load_projects_registry(data_dir);
    if explicit_id.is_none() {
        if let Some(matched) = existing_all.iter().find(|p| {
            p.get("path")
                .and_then(|v| v.as_str())
                .is_some_and(|ep| same_project_path(ep, &norm_target))
        }) {
            return Ok(matched.clone());
        }
    }

    let dir_name = resolved
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("project");
    let clean_name = opts
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(dir_name)
        .to_string();
    let raw_id = if let Some(eid) = explicit_id {
        eid.to_string()
    } else {
        slug_re()
            .replace_all(&clean_name.to_ascii_lowercase(), "-")
            .trim_matches('-')
            .to_string()
    };
    let mut pid_full = if raw_id.is_empty() {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        format!("proj-{}", secs)
    } else {
        raw_id
    };
    if explicit_id.is_none() {
        let collides_other_path = existing_all.iter().any(|p| {
            p.get("id").and_then(|v| v.as_str()) == Some(pid_full.as_str())
                && p.get("path")
                    .and_then(|v| v.as_str())
                    .is_some_and(|ep| !same_project_path(ep, &norm_target))
        });
        if collides_other_path {
            use sha2::{Digest, Sha256};
            let mut hasher = Sha256::new();
            hasher.update(norm_target.to_ascii_lowercase().as_bytes());
            let digest = hasher.finalize();
            pid_full = format!("{}-{:02x}{:02x}", pid_full, digest[0], digest[1]);
        }
    }
    let (pid, _) = truncate_head_chars(&pid_full, 64);

    let reg_dir = data_dir.join("registry");
    fs::create_dir_all(&reg_dir)
        .map_err(|e| GitError::bad_request(format!("Cannot create registry dir: {}", e)))?;
    let ov_path = reg_dir.join("local.overrides.json");
    let mut ov_obj: Map<String, Value> = fs::read_to_string(&ov_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();

    let mut next_projects: Vec<Value> = ov_obj
        .get("projects")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|item| {
            item.as_object()
                .and_then(|o| o.get("id"))
                .and_then(|v| v.as_str())
                != Some(pid.as_str())
        })
        .collect();

    let default_branch = opts
        .default_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("main");

    next_projects.push(json!({
        "id": pid,
        "name": clean_name,
        "description": opts.description.unwrap_or_default().trim().to_string(),
        "path": norm_target,
        "default_branch": default_branch,
        "quick_actions": opts.quick_actions.unwrap_or_default(),
    }));
    ov_obj.insert("projects".to_string(), Value::Array(next_projects));
    let serialized = serde_json::to_string_pretty(&Value::Object(ov_obj))
        .map_err(|e| GitError::bad_request(e.to_string()))?;
    fs::write(&ov_path, format!("{}\n", serialized)).map_err(|e| {
        GitError::bad_request(format!("Failed to write local.overrides.json: {}", e))
    })?;

    get_project(data_dir, &pid)
}

fn validate_project_id_segment(project_id: &str) -> Result<(), GitError> {
    if project_id.is_empty()
        || project_id.contains('/')
        || project_id.contains('\\')
        || project_id.contains("..")
    {
        return Err(GitError::bad_request(format!(
            "Invalid project_id: {}",
            project_id
        )));
    }
    Ok(())
}

fn resolve_repo_cwd(
    data_dir: &Path,
    project_id: &str,
    worktree_path: Option<&str>,
) -> Result<PathBuf, GitError> {
    let proj = get_project(data_dir, project_id)?;
    let cwd = match worktree_path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(wt) => canonical_for_compare(Path::new(wt)),
        None => {
            let p_str = proj.get("path").and_then(|v| v.as_str()).unwrap_or("");
            canonical_for_compare(Path::new(p_str))
        }
    };
    if !cwd.is_dir() {
        return Err(GitError::bad_request(format!(
            "Directory does not exist: {}",
            norm_slash(&cwd)
        )));
    }
    Ok(cwd)
}

pub async fn list_worktrees(data_dir: &Path, project_id: &str) -> Result<Vec<Value>, GitError> {
    let proj = get_project(data_dir, project_id)?;
    let repo = PathBuf::from(proj.get("path").and_then(|v| v.as_str()).unwrap_or(""));
    if !repo.is_dir() {
        return Ok(Vec::new());
    }
    let (rc, stdout, _stderr) = run_git(&repo, &["worktree", "list", "--porcelain"], 8).await;
    if rc != 0 {
        return Ok(Vec::new());
    }

    let mut items: Vec<Value> = Vec::new();
    let mut cur = Map::new();
    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            if !cur.is_empty() {
                items.push(Value::Object(std::mem::take(&mut cur)));
            }
            continue;
        }
        if let Some(val) = line.strip_prefix("worktree ") {
            cur.insert("path".to_string(), json!(val.replace('\\', "/")));
        } else if let Some(val) = line.strip_prefix("HEAD ") {
            cur.insert("head".to_string(), json!(val));
        } else if let Some(val) = line.strip_prefix("branch ") {
            cur.insert("branch".to_string(), json!(val.replace("refs/heads/", "")));
        } else if line == "bare" {
            cur.insert("bare".to_string(), json!(true));
        } else if line == "detached" {
            cur.insert("detached".to_string(), json!(true));
        }
    }
    if !cur.is_empty() {
        items.push(Value::Object(cur));
    }
    Ok(items)
}

pub async fn create_worktree(
    data_dir: &Path,
    project_id: &str,
    task_name: &str,
    base_ref: Option<&str>,
) -> Result<Value, GitError> {
    validate_project_id_segment(project_id)?;
    let proj = get_project(data_dir, project_id)?;
    let repo = PathBuf::from(proj.get("path").and_then(|v| v.as_str()).unwrap_or(""));
    if !repo.is_dir() {
        return Err(GitError::bad_request(format!(
            "Project directory does not exist: {}",
            norm_slash(&repo)
        )));
    }
    let slug_raw = slug_re()
        .replace_all(task_name.trim(), "-")
        .trim_matches('-')
        .to_string();
    let (slug, _) = truncate_head_chars(&slug_raw, 48);
    if slug.is_empty() {
        return Err(GitError::bad_request("Invalid task_name for worktree"));
    }
    let branch = format!("wt/{}", slug);
    if !safe_branch_re().is_match(&branch) {
        return Err(GitError::bad_request(format!(
            "Unsafe branch name: {}",
            branch
        )));
    }

    let wt_root = data_dir.join("runs").join("worktrees").join(project_id);
    fs::create_dir_all(&wt_root)
        .map_err(|e| GitError::bad_request(format!("Failed to create worktree root: {}", e)))?;
    let c_root = canonical_for_compare(&wt_root);
    let c_wt = canonical_for_compare(&c_root.join(&slug));
    if !c_wt.starts_with(&c_root) || c_wt == c_root {
        return Err(GitError::bad_request("Invalid worktree target path"));
    }
    if c_wt.exists() {
        return Err(GitError::bad_request(format!(
            "Worktree already exists: {}",
            norm_slash(&c_wt)
        )));
    }

    let wt_arg = norm_slash(&c_wt);
    let mut args = vec!["worktree", "add", "-b", branch.as_str(), wt_arg.as_str()];
    if let Some(br) = base_ref.map(str::trim).filter(|s| !s.is_empty()) {
        args.push(br);
    }
    let (rc, stdout, stderr) = run_git(&repo, &args, 30).await;
    if rc != 0 {
        let msg = if !stderr.trim().is_empty() {
            stderr.trim()
        } else {
            stdout.trim()
        };
        return Err(GitError::bad_request(format!(
            "git worktree add failed: {}",
            msg
        )));
    }
    Ok(json!({
        "project_id": project_id,
        "branch": branch,
        "path": norm_slash(&c_wt),
        "stdout": stdout.trim(),
    }))
}

pub async fn remove_worktree(
    data_dir: &Path,
    project_id: &str,
    worktree_path: &str,
    force: bool,
) -> Result<Value, GitError> {
    validate_project_id_segment(project_id)?;
    let proj = get_project(data_dir, project_id)?;
    let repo = PathBuf::from(proj.get("path").and_then(|v| v.as_str()).unwrap_or(""));
    let wt_root = data_dir.join("runs").join("worktrees").join(project_id);
    let c_root = canonical_for_compare(&wt_root);
    let c_target = canonical_for_compare(Path::new(worktree_path));
    if !c_target.starts_with(&c_root) || c_target == c_root {
        return Err(GitError::forbidden(
            "Only runtime-managed worktrees under runs/worktrees/ can be removed via API.",
        ));
    }

    let target_str = norm_slash(&c_target);
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.push(target_str.as_str());
    let (rc, stdout, stderr) = run_git(&repo, &args, 20).await;
    if rc != 0 {
        let msg = if !stderr.trim().is_empty() {
            stderr.trim()
        } else {
            stdout.trim()
        };
        return Err(GitError::bad_request(format!(
            "git worktree remove failed: {}",
            msg
        )));
    }
    Ok(json!({ "removed": norm_slash(&c_target) }))
}

pub async fn get_diff(
    data_dir: &Path,
    project_id: &str,
    worktree_path: Option<&str>,
    max_chars: usize,
) -> Result<Value, GitError> {
    let cwd = resolve_repo_cwd(data_dir, project_id, worktree_path)?;
    let (_, st_out, _) = run_git(&cwd, &["status", "--short"], 8).await;
    let (_, df_out, _) = run_git(&cwd, &["diff"], 8).await;
    let (head, omitted) = truncate_head_chars(&df_out, max_chars);
    let truncated = omitted > 0;
    let diff_text = if truncated {
        format!("{}\n... [truncated {} chars]", head, omitted)
    } else {
        head
    };
    let status_lines: Vec<String> = st_out
        .lines()
        .filter(|ln| !ln.trim().is_empty())
        .map(String::from)
        .collect();
    Ok(json!({
        "project_id": project_id,
        "cwd": norm_slash(&cwd),
        "status_lines": status_lines,
        "diff": diff_text,
        "truncated": truncated,
    }))
}

pub async fn list_diff_files(
    data_dir: &Path,
    project_id: &str,
    worktree_path: Option<&str>,
) -> Result<Value, GitError> {
    let cwd = resolve_repo_cwd(data_dir, project_id, worktree_path)?;
    let (_, st_out, _) = run_git(&cwd, &["status", "--porcelain=v1", "-uall"], 8).await;
    let (ns_rc, mut ns_out, _) = run_git(&cwd, &["diff", "--numstat", "HEAD"], 8).await;
    if ns_rc != 0 {
        let (_, fallback_out, _) = run_git(&cwd, &["diff", "--numstat"], 8).await;
        ns_out = fallback_out;
    }

    let mut stats_map: HashMap<String, (u64, u64, bool)> = HashMap::new();
    for line in ns_out.lines() {
        let parts: Vec<&str> = line.split('\t').collect();
        if parts.len() >= 3 {
            let a_s = parts[0].trim();
            let d_s = parts[1].trim();
            let key = parts[parts.len() - 1].trim().replace('\\', "/");
            if a_s == "-" || d_s == "-" {
                stats_map.insert(key, (0, 0, true));
            } else {
                let a = a_s.parse::<u64>().unwrap_or(0);
                let d = d_s.parse::<u64>().unwrap_or(0);
                stats_map.insert(key, (a, d, false));
            }
        }
    }

    let cwd_owned = cwd.clone();
    let project_id_owned = project_id.to_string();
    let res = tokio::task::spawn_blocking(move || {
        const MAX_UNTRACKED_BINARY_PROBES: usize = 200;
        const MAX_UNTRACKED_LINE_COUNT_FILES: usize = 120;
        const MAX_UNTRACKED_FILE_BYTES: u64 = 128 * 1024;
        const MAX_TOTAL_UNTRACKED_READ_BYTES: u64 = 4 * 1024 * 1024;

        let mut files: Vec<Value> = Vec::new();
        let mut total_add: u64 = 0;
        let mut total_del: u64 = 0;
        let mut untracked_probed: usize = 0;
        let mut untracked_counted: usize = 0;
        let mut total_read_bytes: u64 = 0;

        for raw_line in st_out.lines() {
            if raw_line.len() < 4 {
                continue;
            }
            let xy = &raw_line[..2];
            let mut raw_path = raw_line[3..].trim();
            if let Some((_, rhs)) = raw_path.split_once(" -> ") {
                raw_path = rhs.trim();
            }
            let rel = raw_path.trim_matches('"').replace('\\', "/");
            if rel.is_empty() {
                continue;
            }

            let status = if xy == "??" {
                if rel.split('/').any(|seg| {
                    IGNORED_UNTRACKED_SEGMENTS
                        .iter()
                        .any(|ig| ig.eq_ignore_ascii_case(seg))
                }) {
                    continue;
                }
                "?"
            } else if xy.contains('D') {
                "D"
            } else if xy.contains('A') {
                "A"
            } else if xy.contains('R') {
                "R"
            } else {
                "M"
            };

            let full_path = cwd_owned.join(&rel);
            let ext_bin = is_binary_ext(&rel);
            let (file_size, file_bin) = if full_path.is_file() {
                let sz = fs::metadata(&full_path).map(|m| m.len()).unwrap_or(0);
                let probed_bin = if ext_bin {
                    true
                } else if status != "?" || untracked_probed < MAX_UNTRACKED_BINARY_PROBES {
                    if status == "?" {
                        untracked_probed += 1;
                    }
                    is_binary_file(&full_path)
                } else {
                    false
                };
                (sz, probed_bin)
            } else {
                (0, ext_bin)
            };

            let (mut add_n, del_n, git_bin) =
                stats_map.get(&rel).copied().unwrap_or((0, 0, false));
            let is_binary = file_bin || git_bin;
            let is_lock = is_lockfile(&rel);

            if status == "?"
                && !is_binary
                && !is_lock
                && full_path.is_file()
                && untracked_counted < MAX_UNTRACKED_LINE_COUNT_FILES
                && file_size <= MAX_UNTRACKED_FILE_BYTES
                && total_read_bytes.saturating_add(file_size) <= MAX_TOTAL_UNTRACKED_READ_BYTES
            {
                untracked_counted += 1;
                total_read_bytes = total_read_bytes.saturating_add(file_size);
                if let Ok(bytes) = fs::read(&full_path) {
                    let text = String::from_utf8_lossy(&bytes);
                    add_n = text.lines().count() as u64;
                }
            }

            total_add = total_add.saturating_add(add_n);
            total_del = total_del.saturating_add(del_n);
            files.push(json!({
                "path": rel,
                "status": status,
                "language": detect_language(&rel),
                "additions": add_n,
                "deletions": del_n,
                "is_binary": is_binary,
                "is_lockfile": is_lock,
                "file_size": file_size,
            }));
        }

        json!({
            "project_id": project_id_owned,
            "cwd": norm_slash(&cwd_owned),
            "files": files,
            "total_additions": total_add,
            "total_deletions": total_del,
        })
    })
    .await
    .map_err(|e| GitError::bad_request(format!("diff list join error: {}", e)))?;

    Ok(res)
}

pub async fn get_file_diff(
    data_dir: &Path,
    project_id: &str,
    rel_path: &str,
    worktree_path: Option<&str>,
    max_bytes: u64,
) -> Result<Value, GitError> {
    let cwd = resolve_repo_cwd(data_dir, project_id, worktree_path)?;
    let (clean_rel, target) = safe_rel_target(&cwd, rel_path)?;
    let language = detect_language(&clean_rel);
    let is_lock = is_lockfile(&clean_rel);

    let (_, st_out, _) = run_git(&cwd, &["status", "--porcelain=v1", "--", &clean_rel], 8).await;
    let st_line = st_out.lines().next().unwrap_or("");
    let xy = if st_line.len() >= 2 { &st_line[..2] } else { " M" };
    let status = if xy == "??" {
        "?"
    } else if xy.contains('D') {
        "D"
    } else if xy.contains('A') {
        "A"
    } else {
        "M"
    };

    let file_size = if target.is_file() {
        fs::metadata(&target).map(|m| m.len()).unwrap_or(0)
    } else {
        0
    };
    let is_binary = if target.is_file() {
        is_binary_file(&target)
    } else {
        is_binary_ext(&clean_rel)
    };

    if is_binary {
        return Ok(json!({
            "project_id": project_id,
            "path": clean_rel,
            "status": status,
            "language": language,
            "old_content": "",
            "new_content": "",
            "patch": "",
            "additions": 0,
            "deletions": 0,
            "is_binary": true,
            "is_lockfile": is_lock,
            "is_truncated": true,
            "file_size": file_size,
            "reason": "二进制文件暂不渲染文本 Diff",
        }));
    }

    if is_lock || file_size > max_bytes {
        let reason = if is_lock {
            let fname = Path::new(&clean_rel)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&clean_rel);
            format!("锁文件 ({}) 已自动折叠以保证性能", fname)
        } else {
            format!(
                "文件体积 ({} KB) 超过 500 KB 安全阈值，已截断预览",
                file_size / 1024
            )
        };
        return Ok(json!({
            "project_id": project_id,
            "path": clean_rel,
            "status": status,
            "language": language,
            "old_content": "",
            "new_content": "",
            "patch": "",
            "additions": 0,
            "deletions": 0,
            "is_binary": false,
            "is_lockfile": is_lock,
            "is_truncated": true,
            "file_size": file_size,
            "reason": reason,
        }));
    }

    let mut old_content = String::new();
    if status != "?" {
        let spec = format!("HEAD:{}", clean_rel);
        let (rc, out, _) = run_git(&cwd, &["show", &spec], 8).await;
        if rc == 0 {
            old_content = out;
        }
    }

    let new_content = if status != "D" && target.is_file() {
        fs::read(&target)
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .unwrap_or_default()
    } else {
        String::new()
    };

    let (patch, add_n, del_n) = if status == "?" {
        let lines: Vec<&str> = new_content.lines().collect();
        let body = lines
            .iter()
            .map(|ln| format!("+{}", ln))
            .collect::<Vec<_>>()
            .join("\n");
        let p = format!(
            "diff --git a/{rel} b/{rel}\nnew file mode 100644\n--- /dev/null\n+++ b/{rel}\n@@ -0,0 +1,{cnt} @@\n{body}\n",
            rel = clean_rel,
            cnt = lines.len(),
            body = body
        );
        (p, lines.len() as u64, 0u64)
    } else {
        let (rc, mut out, _) = run_git(&cwd, &["diff", "HEAD", "--", &clean_rel], 8).await;
        if rc != 0 {
            let (_, fb, _) = run_git(&cwd, &["diff", "--", &clean_rel], 8).await;
            out = fb;
        }
        let a = out
            .lines()
            .filter(|ln| ln.starts_with('+') && !ln.starts_with("+++"))
            .count() as u64;
        let d = out
            .lines()
            .filter(|ln| ln.starts_with('-') && !ln.starts_with("---"))
            .count() as u64;
        (out, a, d)
    };

    Ok(json!({
        "project_id": project_id,
        "path": clean_rel,
        "status": status,
        "language": language,
        "old_content": old_content,
        "new_content": new_content,
        "patch": patch,
        "additions": add_n,
        "deletions": del_n,
        "is_binary": false,
        "is_lockfile": false,
        "is_truncated": false,
        "file_size": file_size,
        "reason": "",
    }))
}

pub async fn revert_file(
    data_dir: &Path,
    project_id: &str,
    rel_path: &str,
    worktree_path: Option<&str>,
) -> Result<Value, GitError> {
    let cwd = resolve_repo_cwd(data_dir, project_id, worktree_path)?;
    let (clean_rel, target) = safe_rel_target(&cwd, rel_path)?;
    let (_, st_out, _) = run_git(&cwd, &["status", "--porcelain=v1", "--", &clean_rel], 8).await;
    let st_line = st_out.lines().next().unwrap_or("");
    if st_line.starts_with("??") {
        if target.is_file() {
            fs::remove_file(&target)
                .map_err(|e| GitError::bad_request(format!("Failed to remove file: {}", e)))?;
        }
        return Ok(json!({
            "ok": true,
            "path": clean_rel,
            "action": "removed_untracked",
        }));
    }

    let (mut rc, mut stdout, mut stderr) =
        run_git(&cwd, &["checkout", "HEAD", "--", &clean_rel], 8).await;
    if rc != 0 {
        let (rc2, o2, e2) =
            run_git(&cwd, &["restore", "--staged", "--worktree", "--", &clean_rel], 8).await;
        rc = rc2;
        stdout = o2;
        stderr = e2;
    }
    if rc != 0 {
        let msg = if !stderr.trim().is_empty() {
            stderr.trim()
        } else {
            stdout.trim()
        };
        return Err(GitError::bad_request(format!(
            "Failed to revert '{}': {}",
            clean_rel, msg
        )));
    }
    Ok(json!({
        "ok": true,
        "path": clean_rel,
        "action": "reverted",
    }))
}

pub async fn run_quick_action(
    data_dir: &Path,
    project_id: &str,
    action_id: &str,
    worktree_path: Option<&str>,
    default_timeout_sec: u64,
) -> Result<Value, GitError> {
    let proj = get_project(data_dir, project_id)?;
    let action = proj
        .get("quick_actions")
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter()
                .find(|a| a.get("id").and_then(|v| v.as_str()) == Some(action_id))
        })
        .ok_or_else(|| {
            GitError::not_found(format!(
                "Quick action '{}' not found in project '{}'",
                action_id, project_id
            ))
        })?;

    let base_dir = match worktree_path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(wt) => canonical_for_compare(Path::new(wt)),
        None => PathBuf::from(proj.get("path").and_then(|v| v.as_str()).unwrap_or("")),
    };
    let cwd_rel = action
        .get("cwd_rel")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    let cwd = if cwd_rel.is_empty() {
        base_dir
    } else {
        canonical_for_compare(&base_dir.join(cwd_rel))
    };
    if !cwd.is_dir() {
        return Err(GitError::bad_request(format!(
            "Quick action cwd does not exist: {}",
            norm_slash(&cwd)
        )));
    }

    let cmd_str = action
        .get("command")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if cmd_str.is_empty() {
        return Err(GitError::bad_request(format!(
            "Quick action '{}' has empty command",
            action_id
        )));
    }
    let timeout_sec = action
        .get("timeout_sec")
        .and_then(|v| v.as_u64())
        .unwrap_or(default_timeout_sec)
        .clamp(1, 300);

    let t0 = Instant::now();
    let mut cmd = if cfg!(target_os = "windows") {
        let mut c = Command::new("cmd");
        #[cfg(target_os = "windows")]
        {
            c.arg("/S").arg("/C").raw_arg(format!("\"{}\"", cmd_str));
        }
        c
    } else {
        let mut c = Command::new("sh");
        c.args(["-c", cmd_str]);
        c
    };
    cmd.current_dir(&cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let (exit_code, stdout, stderr) =
        match tokio::time::timeout(Duration::from_secs(timeout_sec), cmd.output()).await {
            Ok(Ok(out)) => (
                out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&out.stdout).to_string(),
                String::from_utf8_lossy(&out.stderr).to_string(),
            ),
            Ok(Err(e)) => (127, String::new(), e.to_string()),
            Err(_) => (
                124,
                String::new(),
                format!("Command timed out after {}s", timeout_sec),
            ),
        };

    let label = action
        .get("label")
        .and_then(|v| v.as_str())
        .unwrap_or(action_id);
    Ok(json!({
        "project_id": project_id,
        "action_id": action_id,
        "label": label,
        "command": cmd_str,
        "cwd": norm_slash(&cwd),
        "exit_code": exit_code,
        "ok": exit_code == 0,
        "duration_ms": t0.elapsed().as_millis() as u64,
        "stdout": truncate_tail_chars(&stdout, 8000),
        "stderr": truncate_tail_chars(&stderr, 4000),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn init_temp_git_repo() -> (PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!("ade_git_{}", uuid::Uuid::new_v4()));
        let repo = base.join("repo");
        fs::create_dir_all(&repo).unwrap();
        let (rc, _, err) = run_git(&repo, &["init", "-b", "main"], 10).await;
        if rc != 0 {
            let (rc2, _, err2) = run_git(&repo, &["init"], 10).await;
            assert_eq!(rc2, 0, "git init failed: {} / {}", err, err2);
        }
        assert_eq!(run_git(&repo, &["config", "user.name", "Test"], 10).await.0, 0);
        assert_eq!(
            run_git(&repo, &["config", "user.email", "test@example.com"], 10)
                .await
                .0,
            0
        );
        fs::write(repo.join("hello.rs"), "fn main() {}\n").unwrap();
        assert_eq!(run_git(&repo, &["add", "."], 10).await.0, 0);
        assert_eq!(run_git(&repo, &["commit", "-m", "init"], 10).await.0, 0);
        (base, repo)
    }

    #[tokio::test]
    async fn project_worktree_diff_revert_and_security_guards() {
        let (base, repo) = init_temp_git_repo().await;
        let data_dir = base.join("data");
        fs::create_dir_all(&data_dir).unwrap();

        let reg_dir = data_dir.join("registry");
        fs::create_dir_all(&reg_dir).unwrap();
        fs::write(
            reg_dir.join("local.overrides.json"),
            json!({ "tools": { "custom_keep": { "enabled": true } } }).to_string(),
        )
        .unwrap();

        let proj = add_project(
            &data_dir,
            AddProjectOpts {
                path: repo.to_string_lossy().to_string(),
                name: Some("Demo Repo".to_string()),
                id: Some("demo".to_string()),
                description: Some("test".to_string()),
                default_branch: Some("main".to_string()),
                quick_actions: Some(vec![json!({
                    "id": "echo-hi",
                    "label": "Echo",
                    "command": "echo hello-quick"
                })]),
            },
        )
        .unwrap();
        assert_eq!(proj["id"], "demo");
        assert_eq!(proj["is_git"], true);
        let ov_after: Value = serde_json::from_str(
            &fs::read_to_string(reg_dir.join("local.overrides.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(ov_after["tools"]["custom_keep"]["enabled"], true);

        let wt = create_worktree(&data_dir, "demo", "feat/fix-1", None)
            .await
            .unwrap();
        let wt_path = wt["path"].as_str().unwrap().to_string();
        assert!(wt["branch"].as_str().unwrap().starts_with("wt/"));
        let wts = list_worktrees(&data_dir, "demo").await.unwrap();
        assert!(wts.len() >= 2);

        let escape_rm = remove_worktree(&data_dir, "demo", &repo.to_string_lossy(), false)
            .await
            .unwrap_err();
        assert_eq!(escape_rm.status_code, 403);

        fs::write(repo.join("hello.rs"), "fn main() { println!(\"hi\"); }\n").unwrap();
        fs::write(repo.join("note.md"), "line1\nline2\n").unwrap();
        fs::write(repo.join("raw.dat"), b"abc\x00def").unwrap();
        fs::write(repo.join("package-lock.json"), "{}\n").unwrap();

        let files = list_diff_files(&data_dir, "demo", None).await.unwrap();
        let list = files["files"].as_array().unwrap();
        assert!(list.iter().any(|f| f["path"] == "hello.rs" && f["status"] == "M"));
        assert!(list.iter().any(|f| f["path"] == "note.md" && f["status"] == "?"));
        assert!(list.iter().any(|f| f["path"] == "raw.dat" && f["is_binary"] == true));
        assert!(list
            .iter()
            .any(|f| f["path"] == "package-lock.json" && f["is_lockfile"] == true));

        let md_diff = get_file_diff(&data_dir, "demo", "note.md", None, 500 * 1024)
            .await
            .unwrap();
        assert_eq!(md_diff["additions"], 2);
        assert!(md_diff["patch"].as_str().unwrap().contains("+line1"));

        let bin_diff = get_file_diff(&data_dir, "demo", "raw.dat", None, 500 * 1024)
            .await
            .unwrap();
        assert_eq!(bin_diff["is_binary"], true);
        assert_eq!(bin_diff["is_truncated"], true);

        let lock_diff = get_file_diff(&data_dir, "demo", "package-lock.json", None, 500 * 1024)
            .await
            .unwrap();
        assert_eq!(lock_diff["is_lockfile"], true);
        assert_eq!(lock_diff["is_truncated"], true);

        let escape_diff = get_file_diff(&data_dir, "demo", "../outside.txt", None, 500 * 1024)
            .await
            .unwrap_err();
        assert_eq!(escape_diff.status_code, 403);

        let qa = run_quick_action(&data_dir, "demo", "echo-hi", None, 10)
            .await
            .unwrap();
        assert_eq!(qa["ok"], true);
        assert!(qa["stdout"].as_str().unwrap().contains("hello-quick"));

        let rev_m = revert_file(&data_dir, "demo", "hello.rs", None).await.unwrap();
        assert_eq!(rev_m["action"], "reverted");
        let rev_u = revert_file(&data_dir, "demo", "note.md", None).await.unwrap();
        assert_eq!(rev_u["action"], "removed_untracked");
        assert!(!repo.join("note.md").exists());
        assert_eq!(
            revert_file(&data_dir, "demo", "../../etc/passwd", None)
                .await
                .unwrap_err()
                .status_code,
            403
        );

        let rm = remove_worktree(&data_dir, "demo", &wt_path, true)
            .await
            .unwrap();
        assert!(rm["removed"]
            .as_str()
            .unwrap()
            .contains("runs/worktrees/demo/"));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn add_project_deduplicates_same_path_and_avoids_basename_collision() {
        let base = std::env::temp_dir().join(format!(
            "ade_git_add_dedup_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let data_dir = base.join("data");
        let dir_a = base.join("a").join("firmware");
        let dir_b = base.join("b").join("firmware");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&dir_a).unwrap();
        fs::create_dir_all(&dir_b).unwrap();

        let p1 = add_project(
            &data_dir,
            AddProjectOpts {
                path: dir_a.to_string_lossy().to_string(),
                name: Some("firmware".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        // Adding same path again returns existing project without duplicating
        let p1_dup = add_project(
            &data_dir,
            AddProjectOpts {
                path: dir_a.to_string_lossy().to_string(),
                name: Some("firmware".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(p1["id"], p1_dup["id"]);

        // Adding different path with same basename generates a distinct id instead of overwriting
        let p2 = add_project(
            &data_dir,
            AddProjectOpts {
                path: dir_b.to_string_lossy().to_string(),
                name: Some("firmware".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_ne!(p1["id"], p2["id"]);
        let all = load_projects_registry(&data_dir);
        assert!(all.iter().any(|p| p["id"] == p1["id"]));
        assert!(all.iter().any(|p| p["id"] == p2["id"]));

        let _ = fs::remove_dir_all(&base);
    }
}
