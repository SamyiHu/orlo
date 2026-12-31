//! Project registry, Git Worktree isolation, Diff viewer, and Quick Actions runner.
//!
//! 100% parity with `runtime/worktree.py` and `runtime/routes/workbench.py`.

use crate::paths::{norm_slash, user_home_dir};
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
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

    pub fn conflict(msg: impl Into<String>) -> Self {
        Self {
            status_code: 409,
            code: "conflict",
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
    #[serde(default)]
    pub extra_folders: Option<Vec<String>>,
    #[serde(default)]
    pub disabled_mcp_servers: Option<Vec<String>>,
    #[serde(default)]
    pub disabled_skills: Option<Vec<String>>,
    #[serde(default)]
    pub disabled_plugins: Option<Vec<String>>,
    #[serde(default)]
    pub rules_note: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct UpdateProjectOpts {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub default_branch: Option<String>,
    #[serde(default)]
    pub extra_folders: Option<Vec<String>>,
    #[serde(default)]
    pub disabled_mcp_servers: Option<Vec<String>>,
    #[serde(default)]
    pub disabled_skills: Option<Vec<String>>,
    #[serde(default)]
    pub disabled_plugins: Option<Vec<String>>,
    #[serde(default)]
    pub rules_note: Option<String>,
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
        .replace("${WORKFLOW_ROOT}", &root_str)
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

/// Decodes arbitrary text bytes into UTF-8, preserving UTF-8/UTF-16 BOM files,
/// handling truncated multi-byte UTF-8 tails safely, and falling back to GB18030/GBK
/// for legacy C/header/embedded source files.
pub fn decode_text_bytes_with_encoding(bytes: &[u8], truncated: bool) -> (String, &'static str) {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return (
            String::from_utf8_lossy(&bytes[3..]).into_owned(),
            "UTF-8",
        );
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (cow, _) = encoding_rs::UTF_16LE.decode_without_bom_handling(&bytes[2..]);
        return (cow.into_owned(), "UTF-16LE");
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (cow, _) = encoding_rs::UTF_16BE.decode_without_bom_handling(&bytes[2..]);
        return (cow.into_owned(), "UTF-16BE");
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => (s.to_string(), "UTF-8"),
        Err(e) => {
            if truncated && e.error_len().is_none() {
                if let Ok(prefix) = std::str::from_utf8(&bytes[..e.valid_up_to()]) {
                    return (prefix.to_string(), "UTF-8");
                }
            }
            let (cow, _) = encoding_rs::GB18030.decode_without_bom_handling(bytes);
            (cow.into_owned(), "GBK")
        }
    }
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
    if n >= 2 && (buf[..2] == [0xFF, 0xFE] || buf[..2] == [0xFE, 0xFF]) {
        return false;
    }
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

async fn run_git_bytes(cwd: &Path, args: &[&str], timeout_secs: u64) -> (i32, Vec<u8>, String) {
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
            out.stdout,
            String::from_utf8_lossy(&out.stderr).to_string(),
        ),
        Ok(Err(e)) => (124, Vec::new(), e.to_string()),
        Err(_) => (
            124,
            Vec::new(),
            format!("git command timed out after {}s", timeout_secs),
        ),
    }
}

async fn run_git(cwd: &Path, args: &[&str], timeout_secs: u64) -> (i32, String, String) {
    let (rc, stdout, stderr) = run_git_bytes(cwd, args, timeout_secs).await;
    (rc, String::from_utf8_lossy(&stdout).to_string(), stderr)
}

fn clean_string_list(items: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in items {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    out
}

fn json_string_array(raw: Option<&Value>) -> Vec<String> {
    raw.and_then(|v| v.as_array())
        .map(|arr| {
            let strs: Vec<String> = arr
                .iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect();
            clean_string_list(&strs)
        })
        .unwrap_or_default()
}

fn normalize_extra_folders(
    data_dir: &Path,
    primary_norm: &str,
    raw_folders: &[String],
    require_exists: bool,
) -> Result<Vec<String>, GitError> {
    let mut out: Vec<String> = Vec::new();
    for raw in raw_folders {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let expanded = expand_path(trimmed, data_dir);
        if require_exists && !expanded.is_dir() {
            return Err(GitError::bad_request(format!(
                "附加文件夹不存在: {}",
                norm_slash(&expanded)
            )));
        }
        let resolved = fs::canonicalize(&expanded).unwrap_or(expanded);
        let norm = norm_slash(&resolved);
        if same_project_path(&norm, primary_norm)
            || out.iter().any(|existing| same_project_path(existing, &norm))
        {
            continue;
        }
        out.push(norm);
    }
    Ok(out)
}

pub fn load_projects_registry(data_dir: &Path) -> Vec<Value> {
    let reg_dir = data_dir.join("registry");
    let mut projects_order: Vec<String> = Vec::new();
    let mut projects_map: HashMap<String, Map<String, Value>> = HashMap::new();
    let mut deleted_ids: HashSet<String> = HashSet::new();

    for filename in ["projects.json", "local.overrides.json"] {
        let p = reg_dir.join(filename);
        let Ok(text) = fs::read_to_string(&p) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if filename == "local.overrides.json" {
            if let Some(dels) = val.get("deleted_projects").and_then(|v| v.as_array()) {
                for item in dels {
                    if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        deleted_ids.insert(s.to_string());
                    }
                }
            }
        }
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

    projects_order.retain(|pid| !deleted_ids.contains(pid));

    if projects_order.is_empty() && deleted_ids.is_empty() {
        let fallback = json!({
            "id": "workflow-self",
            "name": "Workflow Runtime",
            "path": "${ORLO_ROOT}",
            "description": "Current workflow runtime repository",
            "quick_actions": [
                { "id": "cargo_test", "label": "Run cargo test", "command": "cargo test --workspace" },
                { "id": "sync", "label": "Sync harnesses", "command": "wf sync" }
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
        let norm_primary = norm_slash(&resolved);
        let extra_raw = json_string_array(raw.get("extra_folders"));
        let extra_folders =
            normalize_extra_folders(data_dir, &norm_primary, &extra_raw, false).unwrap_or_default();
        out.push(json!({
            "id": pid,
            "name": raw.get("name").and_then(|v| v.as_str()).unwrap_or(&pid),
            "description": raw.get("description").and_then(|v| v.as_str()).unwrap_or(""),
            "path": norm_primary,
            "extra_folders": extra_folders,
            "exists": exists,
            "is_git": is_git,
            "default_branch": raw.get("default_branch").and_then(|v| v.as_str()).unwrap_or("main"),
            "quick_actions": raw.get("quick_actions").cloned().unwrap_or_else(|| json!([])),
            "disabled_mcp_servers": json_string_array(raw.get("disabled_mcp_servers")),
            "disabled_skills": json_string_array(raw.get("disabled_skills")),
            "disabled_plugins": json_string_array(raw.get("disabled_plugins")),
            "rules_note": raw.get("rules_note").and_then(|v| v.as_str()).unwrap_or(""),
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
            let has_custom_patch = opts.name.as_deref().map(str::trim).is_some_and(|s| !s.is_empty())
                || opts.extra_folders.is_some()
                || opts.disabled_mcp_servers.is_some()
                || opts.disabled_skills.is_some()
                || opts.disabled_plugins.is_some()
                || opts.rules_note.is_some();
            if !has_custom_patch {
                return Ok(matched.clone());
            }
            if let Some(existing_id) = matched.get("id").and_then(|v| v.as_str()) {
                return update_project(
                    data_dir,
                    existing_id,
                    UpdateProjectOpts {
                        name: opts.name,
                        description: opts.description,
                        path: None,
                        default_branch: opts.default_branch,
                        extra_folders: opts.extra_folders,
                        disabled_mcp_servers: opts.disabled_mcp_servers,
                        disabled_skills: opts.disabled_skills,
                        disabled_plugins: opts.disabled_plugins,
                        rules_note: opts.rules_note,
                    },
                );
            }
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

    let extra_folders = match opts.extra_folders.as_deref() {
        Some(list) => normalize_extra_folders(data_dir, &norm_target, list, true)?,
        None => Vec::new(),
    };

    let mut entry = Map::new();
    entry.insert("id".to_string(), json!(pid));
    entry.insert("name".to_string(), json!(clean_name));
    entry.insert(
        "description".to_string(),
        json!(opts.description.unwrap_or_default().trim().to_string()),
    );
    entry.insert("path".to_string(), json!(norm_target));
    entry.insert("default_branch".to_string(), json!(default_branch));
    entry.insert(
        "quick_actions".to_string(),
        json!(opts.quick_actions.unwrap_or_default()),
    );
    if !extra_folders.is_empty() {
        entry.insert("extra_folders".to_string(), json!(extra_folders));
    }
    if let Some(v) = opts.disabled_mcp_servers {
        let cleaned = clean_string_list(&v);
        if !cleaned.is_empty() {
            entry.insert("disabled_mcp_servers".to_string(), json!(cleaned));
        }
    }
    if let Some(v) = opts.disabled_skills {
        let cleaned = clean_string_list(&v);
        if !cleaned.is_empty() {
            entry.insert("disabled_skills".to_string(), json!(cleaned));
        }
    }
    if let Some(v) = opts.disabled_plugins {
        let cleaned = clean_string_list(&v);
        if !cleaned.is_empty() {
            entry.insert("disabled_plugins".to_string(), json!(cleaned));
        }
    }
    if let Some(note) = opts.rules_note.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        entry.insert("rules_note".to_string(), json!(note));
    }

    next_projects.push(Value::Object(entry));
    ov_obj.insert("projects".to_string(), Value::Array(next_projects));
    if let Some(dels) = ov_obj.get_mut("deleted_projects").and_then(|v| v.as_array_mut()) {
        dels.retain(|item| item.as_str() != Some(pid.as_str()));
    }
    let serialized = serde_json::to_string_pretty(&Value::Object(ov_obj))
        .map_err(|e| GitError::bad_request(e.to_string()))?;
    fs::write(&ov_path, format!("{}\n", serialized)).map_err(|e| {
        GitError::bad_request(format!("Failed to write local.overrides.json: {}", e))
    })?;

    get_project(data_dir, &pid)
}

pub fn update_project(
    data_dir: &Path,
    project_id: &str,
    opts: UpdateProjectOpts,
) -> Result<Value, GitError> {
    validate_project_id_segment(project_id)?;
    let current = get_project(data_dir, project_id)?;

    let reg_dir = data_dir.join("registry");
    fs::create_dir_all(&reg_dir)
        .map_err(|e| GitError::bad_request(format!("Cannot create registry dir: {}", e)))?;
    let ov_path = reg_dir.join("local.overrides.json");
    let mut ov_obj: Map<String, Value> = fs::read_to_string(&ov_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();

    // Preserve any existing override entry (including unknown forward-compatible fields!)
    let mut existing_ov_entry: Map<String, Value> = ov_obj
        .get("projects")
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter()
                .find(|item| item.get("id").and_then(|v| v.as_str()) == Some(project_id))
                .and_then(|v| v.as_object().cloned())
        })
        .unwrap_or_default();
    existing_ov_entry.insert("id".to_string(), json!(project_id));

    let mut primary_norm = current
        .get("path")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    if let Some(new_path) = opts.path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let expanded = expand_path(new_path, data_dir);
        if !expanded.is_dir() {
            return Err(GitError::bad_request(format!(
                "项目目录不存在: {}",
                norm_slash(&expanded)
            )));
        }
        let resolved = fs::canonicalize(&expanded).unwrap_or(expanded);
        primary_norm = norm_slash(&resolved);
        existing_ov_entry.insert("path".to_string(), json!(primary_norm));
    }

    if let Some(new_name) = opts.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        existing_ov_entry.insert("name".to_string(), json!(new_name));
    }
    if let Some(new_desc) = opts.description {
        existing_ov_entry.insert("description".to_string(), json!(new_desc.trim()));
    }
    if let Some(new_branch) = opts
        .default_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        existing_ov_entry.insert("default_branch".to_string(), json!(new_branch));
    }
    if let Some(extra) = opts.extra_folders {
        let normalized = normalize_extra_folders(data_dir, &primary_norm, &extra, true)?;
        existing_ov_entry.insert("extra_folders".to_string(), json!(normalized));
    }
    if let Some(mcps) = opts.disabled_mcp_servers {
        existing_ov_entry.insert(
            "disabled_mcp_servers".to_string(),
            json!(clean_string_list(&mcps)),
        );
    }
    if let Some(skills) = opts.disabled_skills {
        existing_ov_entry.insert("disabled_skills".to_string(), json!(clean_string_list(&skills)));
    }
    if let Some(plugins) = opts.disabled_plugins {
        existing_ov_entry.insert(
            "disabled_plugins".to_string(),
            json!(clean_string_list(&plugins)),
        );
    }
    if let Some(note) = opts.rules_note {
        existing_ov_entry.insert("rules_note".to_string(), json!(note.trim()));
    }

    let mut next_projects: Vec<Value> = ov_obj
        .get("projects")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|item| item.get("id").and_then(|v| v.as_str()) != Some(project_id))
        .collect();
    next_projects.push(Value::Object(existing_ov_entry));
    ov_obj.insert("projects".to_string(), Value::Array(next_projects));

    let serialized = serde_json::to_string_pretty(&Value::Object(ov_obj))
        .map_err(|e| GitError::bad_request(e.to_string()))?;
    fs::write(&ov_path, format!("{}\n", serialized)).map_err(|e| {
        GitError::bad_request(format!("Failed to write local.overrides.json: {}", e))
    })?;

    get_project(data_dir, project_id)
}

pub fn remove_project(data_dir: &Path, project_id: &str) -> Result<Value, GitError> {
    validate_project_id_segment(project_id)?;
    let _ = get_project(data_dir, project_id)?;

    let reg_dir = data_dir.join("registry");
    fs::create_dir_all(&reg_dir)
        .map_err(|e| GitError::bad_request(format!("Cannot create registry dir: {}", e)))?;
    let ov_path = reg_dir.join("local.overrides.json");
    let mut ov_obj: Map<String, Value> = fs::read_to_string(&ov_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();

    let next_projects: Vec<Value> = ov_obj
        .get("projects")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|item| item.get("id").and_then(|v| v.as_str()) != Some(project_id))
        .collect();
    ov_obj.insert("projects".to_string(), Value::Array(next_projects));

    // Check if project exists in base projects.json; if so record a tombstone so it stays hidden
    let base_has_id = fs::read_to_string(reg_dir.join("projects.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("projects").and_then(|a| a.as_array()).cloned())
        .unwrap_or_default()
        .iter()
        .any(|item| item.get("id").and_then(|v| v.as_str()) == Some(project_id));

    if base_has_id {
        let mut dels = json_string_array(ov_obj.get("deleted_projects"));
        if !dels.iter().any(|s| s == project_id) {
            dels.push(project_id.to_string());
        }
        ov_obj.insert("deleted_projects".to_string(), json!(dels));
    }

    let serialized = serde_json::to_string_pretty(&Value::Object(ov_obj))
        .map_err(|e| GitError::bad_request(e.to_string()))?;
    fs::write(&ov_path, format!("{}\n", serialized)).map_err(|e| {
        GitError::bad_request(format!("Failed to write local.overrides.json: {}", e))
    })?;

    Ok(json!({ "ok": true, "deleted_id": project_id }))
}

fn discover_project_rules(project_dirs: &[PathBuf], rules_note: &str) -> Vec<Value> {
    let mut rules: Vec<Value> = Vec::new();
    let mut seen_paths: HashSet<String> = HashSet::new();

    for dir in project_dirs {
        if !dir.is_dir() {
            continue;
        }
        for filename in ["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".cursorrules"] {
            let cand = dir.join(filename);
            if cand.is_file() {
                let canon = fs::canonicalize(&cand).unwrap_or(cand);
                let norm = norm_slash(&canon);
                if seen_paths.insert(norm.clone()) {
                    let content = fs::read_to_string(&canon).unwrap_or_default();
                    let tokens = crate::skills::estimate_text_tokens(&content);
                    rules.push(json!({
                        "name": filename,
                        "path": norm,
                        "scope": "project",
                        "chars": content.chars().count(),
                        "estimated_tokens": tokens,
                    }));
                }
            }
        }
        for rel in [".agents/rules", ".gemini/rules", ".claude/rules"] {
            let rdir = dir.join(rel);
            if !rdir.is_dir() {
                continue;
            }
            if let Ok(rd) = fs::read_dir(&rdir) {
                let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
                entries.sort();
                for p in entries {
                    if !p.is_file() {
                        continue;
                    }
                    let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("");
                    if !ext.eq_ignore_ascii_case("md") && !ext.eq_ignore_ascii_case("txt") {
                        continue;
                    }
                    let canon = fs::canonicalize(&p).unwrap_or(p);
                    let norm = norm_slash(&canon);
                    if seen_paths.insert(norm.clone()) {
                        let content = fs::read_to_string(&canon).unwrap_or_default();
                        let fname = canon
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or("rule.md")
                            .to_string();
                        let tokens = crate::skills::estimate_text_tokens(&content);
                        rules.push(json!({
                            "name": format!("{}/{}", rel, fname),
                            "path": norm,
                            "scope": "project",
                            "chars": content.chars().count(),
                            "estimated_tokens": tokens,
                        }));
                    }
                }
            }
        }
    }

    if !rules_note.trim().is_empty() {
        let tokens = crate::skills::estimate_text_tokens(rules_note);
        rules.push(json!({
            "name": "项目自定义指令",
            "path": "",
            "scope": "custom",
            "chars": rules_note.chars().count(),
            "estimated_tokens": tokens,
        }));
    }
    rules
}

pub fn get_project_capabilities(data_dir: &Path, project_id: &str) -> Result<Value, GitError> {
    validate_project_id_segment(project_id)?;
    let proj = get_project(data_dir, project_id)?;

    let primary_path = proj
        .get("path")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let extra_folders = json_string_array(proj.get("extra_folders"));
    let disabled_mcps: HashSet<String> = json_string_array(proj.get("disabled_mcp_servers"))
        .into_iter()
        .collect();
    let disabled_skills: HashSet<String> = json_string_array(proj.get("disabled_skills"))
        .into_iter()
        .collect();
    let disabled_plugins: HashSet<String> = json_string_array(proj.get("disabled_plugins"))
        .into_iter()
        .collect();
    let rules_note = proj
        .get("rules_note")
        .and_then(|v| v.as_str())
        .unwrap_or("");

    let mut folder_paths: Vec<PathBuf> = Vec::new();
    let mut folders_meta: Vec<Value> = Vec::new();
    if !primary_path.is_empty() {
        let p = PathBuf::from(&primary_path);
        let exists = p.is_dir();
        let is_git = exists && p.join(".git").exists();
        folders_meta.push(json!({
            "path": primary_path,
            "is_primary": true,
            "exists": exists,
            "is_git": is_git,
        }));
        folder_paths.push(p);
    }
    for ef in &extra_folders {
        let p = PathBuf::from(ef);
        let exists = p.is_dir();
        let is_git = exists && p.join(".git").exists();
        folders_meta.push(json!({
            "path": ef,
            "is_primary": false,
            "exists": exists,
            "is_git": is_git,
        }));
        folder_paths.push(p);
    }

    // 1. Rules
    let rules = discover_project_rules(&folder_paths, rules_note);
    let rules_tokens: usize = rules
        .iter()
        .filter_map(|r| r.get("estimated_tokens").and_then(|v| v.as_u64()))
        .map(|v| v as usize)
        .sum();

    // 2. Skills (project-local + global)
    let raw_skills = crate::skills::discover_skills_for_workspace(data_dir, &folder_paths);
    let mut skills_out: Vec<Value> = Vec::with_capacity(raw_skills.len());
    let mut skills_tokens: usize = 0;
    let mut skills_enabled_count: usize = 0;
    for sk in raw_skills {
        let name = sk
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let disabled = disabled_skills.contains(&name);
        let enabled = !disabled;
        let est = sk
            .get("estimated_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(28) as usize;
        if enabled {
            skills_tokens += est;
            skills_enabled_count += 1;
        }
        let mut obj = sk.as_object().cloned().unwrap_or_default();
        obj.insert("enabled".to_string(), json!(enabled));
        obj.insert("project_disabled".to_string(), json!(disabled));
        skills_out.push(Value::Object(obj));
    }

    // 3. MCP Servers
    let raw_mcps = crate::mcp::load_mcp_servers(data_dir);
    let mut mcps_out: Vec<Value> = Vec::new();
    let mut mcp_tokens: usize = 0;
    let mut mcp_enabled_count: usize = 0;
    for srv in raw_mcps {
        let name = srv
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if name.is_empty() {
            continue;
        }
        let builtin = srv.get("builtin").and_then(|v| v.as_bool()).unwrap_or(false);
        let global_enabled = srv.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
        let project_disabled = !builtin && disabled_mcps.contains(&name);
        let effective_enabled = global_enabled && !project_disabled;
        let desc = srv
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let est = if builtin {
            420
        } else {
            280 + crate::skills::estimate_text_tokens(desc).min(400)
        };
        if effective_enabled {
            mcp_tokens += est;
            mcp_enabled_count += 1;
        }
        mcps_out.push(json!({
            "name": name,
            "label": srv.get("label").and_then(|v| v.as_str()).unwrap_or(&name),
            "description": desc,
            "command": srv.get("command").and_then(|v| v.as_str()).unwrap_or(""),
            "builtin": builtin,
            "global_enabled": global_enabled,
            "project_disabled": project_disabled,
            "enabled": effective_enabled,
            "estimated_tokens": est,
        }));
    }

    // 4. Plugins (tools.json + local.overrides.json)
    let raw_tools = crate::mcp::load_tools_merged(data_dir);
    let mut plugins_out: Vec<Value> = Vec::new();
    let mut plugins_tokens: usize = 0;
    let mut plugins_enabled_count: usize = 0;
    let mut tool_keys: Vec<String> = raw_tools.keys().cloned().collect();
    tool_keys.sort();
    for tid in tool_keys {
        let Some(cfg) = raw_tools.get(&tid).and_then(|v| v.as_object()) else {
            continue;
        };
        let global_enabled = cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
        let project_disabled = disabled_plugins.contains(&tid);
        let effective_enabled = global_enabled && !project_disabled;
        let label = cfg
            .get("label")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&tid);
        let desc = cfg
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let tier = if cfg.get("client_script").and_then(|v| v.as_str()).is_some_and(|s| !s.trim().is_empty())
            || cfg.get("ui").and_then(|u| u.get("client_script")).and_then(|v| v.as_str()).is_some_and(|s| !s.trim().is_empty())
        {
            "client"
        } else if cfg.get("bridge_script").and_then(|v| v.as_str()).is_some_and(|s| !s.trim().is_empty()) {
            "bridge"
        } else if cfg.get("web_url").and_then(|v| v.as_str()).is_some_and(|s| !s.trim().is_empty())
            || cfg.get("api_url").and_then(|v| v.as_str()).is_some_and(|s| !s.trim().is_empty())
        {
            "web"
        } else {
            "mcp"
        };
        let has_mcp = cfg.get("mcp").is_some();
        let est = if has_mcp { 180 } else { 40 };
        if effective_enabled {
            plugins_tokens += est;
            plugins_enabled_count += 1;
        }
        plugins_out.push(json!({
            "id": tid,
            "label": label,
            "description": desc,
            "tier": tier,
            "has_mcp": has_mcp,
            "global_enabled": global_enabled,
            "project_disabled": project_disabled,
            "enabled": effective_enabled,
            "estimated_tokens": est,
        }));
    }

    Ok(json!({
        "project": proj,
        "folders": folders_meta,
        "rules": rules,
        "skills": skills_out,
        "mcp_servers": mcps_out,
        "plugins": plugins_out,
        "budget": {
            "rules_tokens": rules_tokens,
            "rules_budget": 20_000,
            "skills_tokens": skills_tokens,
            "mcp_tokens": mcp_tokens,
            "plugins_tokens": plugins_tokens,
            "other_tokens": skills_tokens + mcp_tokens + plugins_tokens,
            "other_budget": 20_000,
            "counts": {
                "rules": rules.len(),
                "skills_enabled": skills_enabled_count,
                "skills_total": skills_out.len(),
                "mcp_enabled": mcp_enabled_count,
                "mcp_total": mcps_out.len(),
                "plugins_enabled": plugins_enabled_count,
                "plugins_total": plugins_out.len(),
            }
        }
    }))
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

pub(crate) fn resolve_repo_cwd(
    data_dir: &Path,
    project_id: &str,
    worktree_path: Option<&str>,
) -> Result<PathBuf, GitError> {
    validate_project_id_segment(project_id)?;
    let proj = get_project(data_dir, project_id)?;
    let repo_root = canonical_for_compare(Path::new(
        proj.get("path").and_then(|v| v.as_str()).unwrap_or(""),
    ));
    let cwd = match worktree_path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(wt) => {
            let c_wt = canonical_for_compare(Path::new(wt));
            let wt_root = canonical_for_compare(
                &data_dir.join("runs").join("worktrees").join(project_id),
            );
            let allowed = c_wt == repo_root || c_wt.starts_with(&wt_root);
            if !allowed {
                return Err(GitError::forbidden(
                    "worktree_path must be the project root or a runtime-managed worktree under runs/worktrees/.",
                ));
            }
            c_wt
        }
        None => repo_root,
    };
    if !cwd.is_dir() {
        return Err(GitError::bad_request(format!(
            "Directory does not exist: {}",
            norm_slash(&cwd)
        )));
    }
    Ok(cwd)
}

fn has_linked_worktrees(git_dir: &Path) -> bool {
    let wt_dir = git_dir.join("worktrees");
    let Ok(rd) = fs::read_dir(&wt_dir) else {
        return false;
    };
    for entry in rd.flatten() {
        if entry.path().is_dir() {
            return true;
        }
    }
    false
}

fn resolve_git_ref_sha(git_dir: &Path, ref_name: &str) -> Option<String> {
    let loose = git_dir.join(ref_name);
    if let Ok(text) = fs::read_to_string(&loose) {
        let sha = text.trim();
        if !sha.is_empty() {
            return Some(sha.to_string());
        }
    }
    let packed = git_dir.join("packed-refs");
    if let Ok(text) = fs::read_to_string(&packed) {
        for line in text.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('^') {
                continue;
            }
            if let Some((sha, name)) = trimmed.split_once(' ') {
                if name.trim() == ref_name && !sha.trim().is_empty() {
                    return Some(sha.trim().to_string());
                }
            }
        }
    }
    None
}

/// Zero-subprocess fast path for repositories with no linked worktrees under `.git/worktrees/`.
fn fast_read_primary_worktree(repo: &Path) -> Option<Value> {
    let git_dir = repo.join(".git");
    if !git_dir.is_dir() || has_linked_worktrees(&git_dir) {
        return None;
    }
    let head_raw = fs::read_to_string(git_dir.join("HEAD")).ok()?;
    let head_line = head_raw.trim();
    if head_line.is_empty() {
        return None;
    }
    let canon = canonical_for_compare(repo);
    let mut obj = Map::new();
    obj.insert("path".to_string(), json!(norm_slash(&canon)));
    if let Some(ref_name) = head_line.strip_prefix("ref:").map(str::trim) {
        if let Some(branch) = ref_name.strip_prefix("refs/heads/") {
            obj.insert("branch".to_string(), json!(branch));
        }
        if let Some(sha) = resolve_git_ref_sha(&git_dir, ref_name) {
            obj.insert("head".to_string(), json!(sha));
        }
        return Some(Value::Object(obj));
    }
    if head_line.len() >= 40 && head_line.chars().all(|c| c.is_ascii_hexdigit()) {
        obj.insert("head".to_string(), json!(head_line));
        obj.insert("detached".to_string(), json!(true));
        return Some(Value::Object(obj));
    }
    None
}

fn parse_porcelain_branch(first_line: &str) -> String {
    let Some(rest) = first_line.trim().strip_prefix("## ") else {
        return String::new();
    };
    let rest = rest.trim();
    if rest.starts_with("HEAD (") || rest == "HEAD" {
        return "HEAD".to_string();
    }
    if let Some(after) = rest
        .strip_prefix("No commits yet on ")
        .or_else(|| rest.strip_prefix("Initial commit on "))
    {
        return after.split("...").next().unwrap_or("").trim().to_string();
    }
    rest.split("...").next().unwrap_or("").trim().to_string()
}

pub async fn list_branches(
    data_dir: &Path,
    project_id: &str,
    worktree_path: Option<&str>,
) -> Result<Value, GitError> {
    let proj = get_project(data_dir, project_id)?;
    let primary_raw = proj.get("path").and_then(|v| v.as_str()).unwrap_or("");
    let primary = canonical_for_compare(Path::new(primary_raw));
    if !primary.is_dir() || !primary.join(".git").exists() {
        return Ok(json!({
            "project_id": project_id,
            "current_branch": "",
            "active_path": norm_slash(&primary),
            "primary_path": norm_slash(&primary),
            "branches": [],
            "worktrees": [],
        }));
    }
    let cwd = resolve_repo_cwd(data_dir, project_id, worktree_path)?;
    let worktrees = list_worktrees(data_dir, project_id).await?;
    let primary_norm = norm_slash(&primary);
    let mut branch_to_wt: HashMap<String, String> = HashMap::new();
    let mut worktrees_out: Vec<Value> = Vec::with_capacity(worktrees.len());
    for wt in &worktrees {
        let wt_p = wt.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let wt_b = wt.get("branch").and_then(|v| v.as_str()).unwrap_or("");
        let is_primary = same_project_path(wt_p, &primary_norm);
        if !wt_b.is_empty() && !wt_p.is_empty() {
            branch_to_wt.insert(wt_b.to_string(), wt_p.to_string());
        }
        let mut obj = wt.as_object().cloned().unwrap_or_default();
        obj.insert("is_primary".to_string(), json!(is_primary));
        worktrees_out.push(Value::Object(obj));
    }

    let (rc, stdout, _stderr) = run_git(
        &cwd,
        &["branch", "--format=%(HEAD)|%(refname:short)|%(objectname:short)"],
        8,
    )
    .await;

    let mut current_branch = String::new();
    let mut branches: Vec<Value> = Vec::new();
    if rc == 0 {
        for raw in stdout.lines() {
            let line = raw.trim();
            if line.is_empty() {
                continue;
            }
            let mut parts = line.splitn(3, '|');
            let head_mark = parts.next().unwrap_or("").trim();
            let name = parts.next().unwrap_or("").trim();
            let sha = parts.next().unwrap_or("").trim();
            if name.is_empty() {
                continue;
            }
            let is_current = head_mark == "*";
            if is_current {
                current_branch = name.to_string();
            }
            let wt_owner = branch_to_wt.get(name).cloned();
            branches.push(json!({
                "name": name,
                "current": is_current,
                "short_sha": sha,
                "worktree_path": wt_owner,
            }));
        }
    }
    if current_branch.is_empty() {
        let (hrc, hout, _) = run_git(&cwd, &["rev-parse", "--abbrev-ref", "HEAD"], 5).await;
        if hrc == 0 {
            let b = hout.trim();
            if !b.is_empty() && b != "HEAD" {
                current_branch = b.to_string();
            }
        }
    }

    Ok(json!({
        "project_id": project_id,
        "current_branch": current_branch,
        "active_path": norm_slash(&cwd),
        "primary_path": primary_norm,
        "branches": branches,
        "worktrees": worktrees_out,
    }))
}

pub async fn checkout_branch(
    data_dir: &Path,
    project_id: &str,
    branch: &str,
    create: bool,
    worktree_path: Option<&str>,
) -> Result<Value, GitError> {
    let clean_branch = branch.trim();
    if clean_branch.is_empty()
        || clean_branch.starts_with('-')
        || clean_branch.contains("..")
        || clean_branch.contains("@{")
        || clean_branch.ends_with('/')
        || clean_branch.ends_with(".lock")
        || !safe_branch_re().is_match(clean_branch)
    {
        return Err(GitError::bad_request(format!(
            "不合法的分支名称：{}",
            clean_branch
        )));
    }
    let cwd = resolve_repo_cwd(data_dir, project_id, worktree_path)?;
    let args: Vec<&str> = if create {
        vec!["checkout", "-b", clean_branch]
    } else {
        vec!["checkout", clean_branch]
    };
    let (rc, stdout, stderr) = run_git(&cwd, &args, 15).await;
    if rc != 0 {
        let msg = if !stderr.trim().is_empty() {
            stderr.trim()
        } else {
            stdout.trim()
        };
        return Err(GitError::bad_request(format!(
            "切换分支「{}」失败：{}",
            clean_branch, msg
        )));
    }
    Ok(json!({
        "ok": true,
        "project_id": project_id,
        "branch": clean_branch,
        "path": norm_slash(&cwd),
        "created": create,
    }))
}

pub async fn list_worktrees(data_dir: &Path, project_id: &str) -> Result<Vec<Value>, GitError> {
    let proj = get_project(data_dir, project_id)?;
    let repo = PathBuf::from(proj.get("path").and_then(|v| v.as_str()).unwrap_or(""));
    if !repo.is_dir() || !repo.join(".git").exists() {
        return Ok(Vec::new());
    }
    if let Some(primary) = fast_read_primary_worktree(&repo) {
        return Ok(vec![primary]);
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

/// Deletes a runtime-managed `wt/*` branch (created by `create_worktree`) after its worktree
/// was removed, e.g. when rolling back an aborted swarm board spawn. Refuses any other branch.
pub async fn delete_runtime_worktree_branch(
    data_dir: &Path,
    project_id: &str,
    branch: &str,
) -> Result<(), GitError> {
    validate_project_id_segment(project_id)?;
    let clean = branch.trim();
    if !clean.starts_with("wt/")
        || clean.contains("..")
        || clean.contains("@{")
        || clean.ends_with('/')
        || clean.ends_with(".lock")
        || !safe_branch_re().is_match(clean)
    {
        return Err(GitError::forbidden(
            "Only runtime-managed wt/* branches can be deleted via this helper.",
        ));
    }
    let proj = get_project(data_dir, project_id)?;
    let repo = PathBuf::from(proj.get("path").and_then(|v| v.as_str()).unwrap_or(""));
    let (rc, stdout, stderr) = run_git(&repo, &["branch", "-D", clean], 10).await;
    if rc != 0 {
        let msg = if !stderr.trim().is_empty() { stderr.trim() } else { stdout.trim() };
        return Err(GitError::bad_request(format!("git branch -D failed: {}", msg)));
    }
    Ok(())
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
    if !cwd.join(".git").exists() {
        return Ok(json!({
            "project_id": project_id,
            "cwd": norm_slash(&cwd),
            "branch": "",
            "staged_count": 0,
            "files": [],
            "total_additions": 0,
            "total_deletions": 0,
        }));
    }

    // Run `status --branch -unormal` and `diff --numstat HEAD` concurrently, eliminating
    // the separate `git rev-parse` subprocess and preventing `-uall` from walking huge
    // untracked build trees (e.g. Keil Objects/Listings) in large MCU repositories.
    let ((_, st_out, _), (ns_rc, mut ns_out, _)) = tokio::join!(
        run_git(&cwd, &["status", "--porcelain=v1", "--branch", "-unormal"], 8),
        run_git(&cwd, &["diff", "--numstat", "HEAD"], 8),
    );
    let current_branch = st_out
        .lines()
        .next()
        .map(parse_porcelain_branch)
        .unwrap_or_default();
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
        let mut staged_count: usize = 0;
        let mut untracked_probed: usize = 0;
        let mut untracked_counted: usize = 0;
        let mut total_read_bytes: u64 = 0;

        for raw_line in st_out.lines() {
            if raw_line.starts_with("## ") || raw_line.len() < 4 {
                continue;
            }
            let xy = &raw_line[..2];
            let mut xy_chars = xy.chars();
            let x_ch = xy_chars.next().unwrap_or(' ');
            let y_ch = xy_chars.next().unwrap_or(' ');
            let is_staged = x_ch != ' ' && x_ch != '?';
            let is_unstaged = y_ch != ' ';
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
            let is_dir_entry = rel.ends_with('/') || full_path.is_dir();
            let ext_bin = !is_dir_entry && is_binary_ext(&rel);
            let (file_size, file_bin) = if !is_dir_entry && full_path.is_file() {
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
                    let (text, _) = decode_text_bytes_with_encoding(&bytes, false);
                    add_n = text.lines().count() as u64;
                }
            }

            if is_staged {
                staged_count += 1;
            }
            total_add = total_add.saturating_add(add_n);
            total_del = total_del.saturating_add(del_n);
            files.push(json!({
                "path": rel,
                "status": status,
                "staged": is_staged,
                "unstaged": is_unstaged,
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
            "branch": current_branch,
            "staged_count": staged_count,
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
        let (rc, out_bytes, _) = run_git_bytes(&cwd, &["show", &spec], 8).await;
        if rc == 0 {
            old_content = decode_text_bytes_with_encoding(&out_bytes, false).0;
        }
    }

    let new_content = if status != "D" && target.is_file() {
        fs::read(&target)
            .map(|b| decode_text_bytes_with_encoding(&b, false).0)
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
        let (rc, mut out_bytes, _) = run_git_bytes(&cwd, &["diff", "HEAD", "--", &clean_rel], 8).await;
        if rc != 0 {
            let (_, fb, _) = run_git_bytes(&cwd, &["diff", "--", &clean_rel], 8).await;
            out_bytes = fb;
        }
        let out = decode_text_bytes_with_encoding(&out_bytes, false).0;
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

pub async fn stage_files(
    data_dir: &Path,
    project_id: &str,
    paths: &[String],
    unstage: bool,
    worktree_path: Option<&str>,
) -> Result<Value, GitError> {
    let cwd = resolve_repo_cwd(data_dir, project_id, worktree_path)?;
    let mut clean_paths: Vec<String> = Vec::with_capacity(paths.len());
    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let (clean, _) = safe_rel_target(&cwd, trimmed)?;
        clean_paths.push(clean);
    }

    if !unstage {
        let mut args: Vec<&str> = Vec::new();
        if clean_paths.is_empty() {
            args.extend(["add", "-A"]);
        } else {
            args.extend(["add", "--"]);
            for p in &clean_paths {
                args.push(p.as_str());
            }
        }
        let (rc, stdout, stderr) = run_git(&cwd, &args, 15).await;
        if rc != 0 {
            let msg = if !stderr.trim().is_empty() {
                stderr.trim()
            } else {
                stdout.trim()
            };
            return Err(GitError::bad_request(format!("git add failed: {}", msg)));
        }
    } else if clean_paths.is_empty() {
        let (rc, stdout, stderr) = run_git(&cwd, &["reset", "HEAD", "--"], 15).await;
        if rc != 0 {
            // Unborn HEAD fallback
            let (rc2, o2, e2) = run_git(&cwd, &["rm", "--cached", "-r", "--", "."], 15).await;
            if rc2 != 0 {
                let msg = if !stderr.trim().is_empty() {
                    stderr.trim()
                } else if !e2.trim().is_empty() {
                    e2.trim()
                } else {
                    stdout.trim().max(o2.trim())
                };
                return Err(GitError::bad_request(format!("git unstage failed: {}", msg)));
            }
        }
    } else {
        let mut args: Vec<&str> = vec!["reset", "HEAD", "--"];
        for p in &clean_paths {
            args.push(p.as_str());
        }
        let (rc, stdout, stderr) = run_git(&cwd, &args, 15).await;
        if rc != 0 {
            let mut rm_args: Vec<&str> = vec!["rm", "--cached", "--"];
            for p in &clean_paths {
                rm_args.push(p.as_str());
            }
            let (rc2, o2, e2) = run_git(&cwd, &rm_args, 15).await;
            if rc2 != 0 {
                let msg = if !stderr.trim().is_empty() {
                    stderr.trim()
                } else if !e2.trim().is_empty() {
                    e2.trim()
                } else {
                    stdout.trim().max(o2.trim())
                };
                return Err(GitError::bad_request(format!("git unstage failed: {}", msg)));
            }
        }
    }

    let (_, staged_out, _) = run_git(&cwd, &["diff", "--cached", "--name-only"], 8).await;
    let staged_files: Vec<String> = staged_out
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.replace('\\', "/"))
        .collect();

    Ok(json!({
        "ok": true,
        "action": if unstage { "unstaged" } else { "staged" },
        "paths": clean_paths,
        "staged_count": staged_files.len(),
        "staged_files": staged_files,
    }))
}

pub async fn commit_changes(
    data_dir: &Path,
    project_id: &str,
    message: &str,
    stage_all: bool,
    worktree_path: Option<&str>,
) -> Result<Value, GitError> {
    let clean_msg = message.trim();
    if clean_msg.is_empty() {
        return Err(GitError::bad_request("Commit message cannot be empty."));
    }
    let cwd = resolve_repo_cwd(data_dir, project_id, worktree_path)?;

    if stage_all {
        let (rc, stdout, stderr) = run_git(&cwd, &["add", "-A"], 15).await;
        if rc != 0 {
            let msg = if !stderr.trim().is_empty() {
                stderr.trim()
            } else {
                stdout.trim()
            };
            return Err(GitError::bad_request(format!("git add -A failed: {}", msg)));
        }
    }

    let (_, staged_out, _) = run_git(&cwd, &["diff", "--cached", "--name-only"], 8).await;
    let changed_files: Vec<String> = staged_out
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.replace('\\', "/"))
        .collect();
    if changed_files.is_empty() {
        return Err(GitError::bad_request(
            "没有已暂存的变更可提交。请先勾选需要提交的文件，或勾选全部暂存。",
        ));
    }

    let (rc, stdout, stderr) = run_git(&cwd, &["commit", "-m", clean_msg], 25).await;
    if rc != 0 {
        let msg = if !stderr.trim().is_empty() {
            stderr.trim()
        } else {
            stdout.trim()
        };
        return Err(GitError::bad_request(format!("git commit failed: {}", msg)));
    }

    let (_, hash_out, _) = run_git(&cwd, &["rev-parse", "--short", "HEAD"], 5).await;
    let (_, full_hash_out, _) = run_git(&cwd, &["rev-parse", "HEAD"], 5).await;
    let (_, branch_out, _) = run_git(&cwd, &["rev-parse", "--abbrev-ref", "HEAD"], 5).await;
    let summary = stdout.lines().next().unwrap_or(clean_msg).trim().to_string();

    Ok(json!({
        "ok": true,
        "commit_hash": hash_out.trim(),
        "commit_full_hash": full_hash_out.trim(),
        "branch": branch_out.trim(),
        "message": clean_msg,
        "summary": summary,
        "changed_files": changed_files,
    }))
}

#[derive(Debug, Clone)]
pub struct CommitContext {
    pub cwd: PathBuf,
    pub files: Vec<String>,
    pub from_staged: bool,
    pub diff_stat: String,
    pub diff_excerpt: String,
    pub untracked_files: Vec<String>,
    pub heuristic_message: String,
}

fn build_heuristic_commit_message(files: &[String]) -> String {
    if files.is_empty() {
        return String::new();
    }
    let first_segments: std::collections::BTreeSet<String> = files
        .iter()
        .filter_map(|f| f.split('/').next().map(String::from))
        .collect();
    let scope = if first_segments.len() == 1 {
        first_segments.into_iter().next().unwrap_or_default()
    } else {
        "workspace".to_string()
    };
    let all_docs = files
        .iter()
        .all(|f| f.ends_with(".md") || f.starts_with("docs/"));
    let all_tests = files
        .iter()
        .all(|f| f.contains("test") || f.contains("spec"));
    let kind = if all_docs {
        "docs"
    } else if all_tests {
        "test"
    } else {
        "feat"
    };

    let sample = files
        .iter()
        .take(3)
        .map(|f| f.rsplit('/').next().unwrap_or(f.as_str()))
        .collect::<Vec<_>>()
        .join(", ");
    let suffix = if files.len() > 3 {
        format!(" 等 {} 个文件", files.len())
    } else {
        String::new()
    };
    format!("{}({}): update {}{}", kind, scope, sample, suffix)
}

pub async fn collect_commit_context(
    data_dir: &Path,
    project_id: &str,
    worktree_path: Option<&str>,
) -> Result<CommitContext, GitError> {
    let cwd = resolve_repo_cwd(data_dir, project_id, worktree_path)?;
    let (_, staged_out, _) = run_git(&cwd, &["diff", "--cached", "--name-only"], 8).await;
    let mut files: Vec<String> = staged_out
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.replace('\\', "/"))
        .collect();
    let from_staged = !files.is_empty();
    let mut untracked_raw: Vec<String> = Vec::new();
    if files.is_empty() {
        let (_, st_out, _) = run_git(&cwd, &["status", "--porcelain=v1"], 8).await;
        for ln in st_out.lines() {
            if ln.len() >= 4 {
                let is_untracked = ln.starts_with("??");
                let raw_path = ln[3..].trim().trim_matches('"').replace('\\', "/");
                if !raw_path.is_empty() {
                    if is_untracked {
                        untracked_raw.push(raw_path.clone());
                    }
                    files.push(raw_path);
                }
            }
        }
    }

    let heuristic_message = build_heuristic_commit_message(&files);
    if files.is_empty() {
        return Ok(CommitContext {
            cwd,
            files,
            from_staged: false,
            diff_stat: String::new(),
            diff_excerpt: String::new(),
            untracked_files: Vec::new(),
            heuristic_message,
        });
    }

    let (stat_raw, diff_raw) = if from_staged {
        let (_, s, _) = run_git(&cwd, &["diff", "--cached", "--stat"], 8).await;
        let (_, d, _) = run_git(&cwd, &["diff", "--cached", "--unified=1"], 10).await;
        (s, d)
    } else {
        let (_, s, _) = run_git(&cwd, &["diff", "--stat"], 8).await;
        let (_, d, _) = run_git(&cwd, &["diff", "--unified=1"], 10).await;
        (s, d)
    };

    let gate = crate::privacy::PrivacyGate::from_data_dir(data_dir).with_source("Git 提交生成");
    let diff_stat = gate.redact_with_limit(stat_raw.trim(), 1200);
    let diff_excerpt = gate.redact_with_limit(diff_raw.trim(), 4500);
    let untracked_files: Vec<String> = untracked_raw
        .into_iter()
        .take(30)
        .map(|p| gate.redact_with_limit(&p, 260))
        .collect();

    Ok(CommitContext {
        cwd,
        files,
        from_staged,
        diff_stat,
        diff_excerpt,
        untracked_files,
        heuristic_message,
    })
}

pub fn build_commit_message_prompt(
    data_dir: &Path,
    ctx: &CommitContext,
    draft: Option<&str>,
) -> String {
    let gate = crate::privacy::PrivacyGate::from_data_dir(data_dir).with_source("Git 提交生成");
    let safe_draft = draft
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|d| gate.redact_with_limit(d, 400));
    let safe_files: Vec<String> = ctx
        .files
        .iter()
        .take(40)
        .map(|f| gate.redact_with_limit(f, 260))
        .collect();
    let safe_stat = gate.redact_with_limit(ctx.diff_stat.trim(), 1200);
    let safe_excerpt = gate.redact_with_limit(ctx.diff_excerpt.trim(), 4500);
    let safe_untracked: Vec<String> = ctx
        .untracked_files
        .iter()
        .take(30)
        .map(|f| gate.redact_with_limit(f, 260))
        .collect();

    let mut prompt = String::from("WF_COMMIT_MSG_V1\n");
    if let Some(ref d) = safe_draft {
        prompt.push_str(
            "请结合以下 Git 实际改动，对用户的 Commit 草稿进行润色与规范化，输出**仅一行**清晰的 Conventional Commit 标题（`type(scope): 简洁摘要`）。\n\
严格要求：\n\
1. 仅输出一行纯文本提交标题，不要引号、不要 Markdown 代码块、不要项目符号、不要“Commit:”或“提交说明：”前缀、不要任何解释，也不要调用任何工具。\n\
2. 保持与用户草稿一致的语言（草稿含中文则输出中文，纯英文则输出英文），保留原意图并让 scope 与改动描述准确对应实际 Diff。\n\
3. 长度控制在 100 字符以内，type 从 feat/fix/refactor/docs/test/chore/style/perf/build/ci 中选择最贴切的一项。\n\n",
        );
        prompt.push_str(&format!("用户草稿：{}\n", d));
    } else {
        prompt.push_str(
            "请根据以下 Git 实际改动，概括生成**仅一行**清晰的 Conventional Commit 标题（`type(scope): 简洁摘要`）。\n\
严格要求：\n\
1. 仅输出一行纯文本提交标题，不要引号、不要 Markdown 代码块、不要项目符号、不要“Commit:”或“提交说明：”前缀、不要任何解释，也不要调用任何工具。\n\
2. 优先使用精炼的中文摘要（或直接保留关键技术标识/英文术语），概括核心改动意图而非机械罗列文件名。\n\
3. 长度控制在 100 字符以内，type 从 feat/fix/refactor/docs/test/chore/style/perf/build/ci 中选择最贴切的一项。\n\n",
        );
    }

    prompt.push_str(&format!(
        "变更范围：{}\n",
        if ctx.from_staged {
            "暂存区 (staged)"
        } else {
            "工作区 (working tree)"
        }
    ));
    if !safe_files.is_empty() {
        let extra_note = if ctx.files.len() > safe_files.len() {
            format!("（共 {} 个文件，展示前 {} 个）", ctx.files.len(), safe_files.len())
        } else {
            String::new()
        };
        prompt.push_str(&format!(
            "变更文件{}：\n{}\n",
            extra_note,
            safe_files
                .iter()
                .map(|f| format!("- {}", f))
                .collect::<Vec<_>>()
                .join("\n")
        ));
    }
    if !safe_untracked.is_empty() {
        prompt.push_str(&format!(
            "新增未跟踪文件（仅路径）：\n{}\n",
            safe_untracked
                .iter()
                .map(|f| format!("- {}", f))
                .collect::<Vec<_>>()
                .join("\n")
        ));
    }
    if !safe_stat.is_empty() {
        prompt.push_str(&format!("\nDiff 统计：\n{}\n", safe_stat));
    }
    if !safe_excerpt.is_empty() {
        prompt.push_str(&format!("\nDiff 摘要：\n{}\n", safe_excerpt));
    }
    prompt
}

fn clean_commit_candidate_line(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    loop {
        let before = s.clone();
        let mut next = s.trim().to_string();
        for pfx in [
            "Commit Message:",
            "commit message:",
            "Commit message:",
            "Commit:",
            "commit:",
            "Message:",
            "message:",
            "Subject:",
            "subject:",
            "Suggested commit:",
            "suggested commit:",
            "提交说明：",
            "提交说明:",
            "提交信息：",
            "提交信息:",
            "润色结果：",
            "润色结果:",
            "建议：",
            "建议:",
            "### ",
            "## ",
            "# ",
            "- ",
            "* ",
            "• ",
            "> ",
        ] {
            if let Some(rest) = next.strip_prefix(pfx) {
                next = rest.trim().to_string();
                break;
            }
        }
        if next.starts_with("**") && next.ends_with("**") && next.len() > 4 {
            next = next[2..next.len() - 2].trim().to_string();
        }
        for (l, r) in [
            ('"', '"'),
            ('\'', '\''),
            ('`', '`'),
            ('「', '」'),
            ('『', '』'),
            ('《', '》'),
            ('【', '】'),
            ('“', '”'),
        ] {
            if next.starts_with(l) && next.ends_with(r) && next.chars().count() >= 3 {
                let mut chs: Vec<char> = next.chars().collect();
                chs.pop();
                chs.remove(0);
                next = chs.into_iter().collect::<String>().trim().to_string();
            }
        }
        next = next
            .trim_end_matches(['。', '.', '！', '!', '；', ';'])
            .trim()
            .to_string();
        s = next;
        if s == before {
            break;
        }
    }
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn is_commit_preamble_or_refusal(s: &str) -> bool {
    let low = s.to_ascii_lowercase();
    if s.starts_with('{')
        || s.starts_with('[')
        || low.contains("[rust mock acp")
        || low.contains("wf_commit_msg")
        || low.starts_with("error:")
        || low.starts_with("sorry")
        || low.starts_with("i cannot")
        || low.starts_with("i can't")
        || low.starts_with("as an ai")
        || low.starts_with("unable to")
        || low.starts_with("cannot generate")
        || s.starts_with("抱歉")
        || s.starts_with("对不起")
        || s.starts_with("无法生成")
        || s.starts_with("不能生成")
        || s.starts_with("请提供")
    {
        return true;
    }
    // Conversational intro line ending with a colon (e.g. "Here is the polished commit message:")
    if (s.ends_with(':') || s.ends_with('：'))
        && (low.starts_with("here is")
            || low.starts_with("here's")
            || low.starts_with("sure")
            || low.starts_with("suggested")
            || low.starts_with("polished")
            || s.starts_with("以下是")
            || s.starts_with("建议的")
            || s.starts_with("润色后")
            || s.starts_with("为您"))
    {
        return true;
    }
    false
}

pub fn sanitize_generated_commit_message(raw: &str) -> Option<String> {
    let without_closed = if let Ok(re) = regex::Regex::new(r"(?is)<think>.*?</think>") {
        re.replace_all(raw, " ").into_owned()
    } else {
        raw.to_string()
    };
    let stripped = if let Ok(re_open) = regex::Regex::new(r"(?is)<think>.*$") {
        re_open.replace_all(&without_closed, " ").into_owned()
    } else {
        without_closed
    };

    let conv_re = regex::Regex::new(
        r"^(?i)(?:feat|fix|refactor|docs|test|chore|style|perf|build|ci|revert)(?:\([^)\r\n]{1,40}\))?!?\s*[:：]\s*\S",
    )
    .ok();

    let mut candidates: Vec<String> = Vec::new();
    for line in stripped.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with("```") {
            continue;
        }
        let cleaned = clean_commit_candidate_line(t);
        if cleaned.chars().count() < 4 || is_commit_preamble_or_refusal(&cleaned) {
            continue;
        }
        candidates.push(cleaned);
    }

    let chosen = if let Some(ref re) = conv_re {
        candidates
            .iter()
            .find(|c| re.is_match(c))
            .cloned()
            .or_else(|| candidates.into_iter().next())
    } else {
        candidates.into_iter().next()
    }?;

    // Normalize full-width Chinese colon right after conventional prefix (`feat(git)：xxx` -> `feat(git): xxx`)
    let mut normalized = chosen;
    if let Ok(re_colon) = regex::Regex::new(
        r"^(?i)((?:feat|fix|refactor|docs|test|chore|style|perf|build|ci|revert)(?:\([^)\r\n]{1,40}\))?!?)\s*[:：]\s*",
    ) {
        if let Some(caps) = re_colon.captures(&normalized) {
            let prefix = caps[1].to_ascii_lowercase();
            let rest = normalized[caps[0].len()..].trim();
            if !rest.is_empty() {
                normalized = format!("{}: {}", prefix, rest);
            }
        }
    }

    if normalized.chars().count() > 120 {
        normalized = normalized
            .chars()
            .take(120)
            .collect::<String>()
            .trim_end()
            .to_string();
    }
    if normalized.chars().count() < 4 {
        return None;
    }
    Some(normalized)
}

pub async fn suggest_commit_message(
    data_dir: &Path,
    project_id: &str,
    worktree_path: Option<&str>,
) -> Result<Value, GitError> {
    let ctx = collect_commit_context(data_dir, project_id, worktree_path).await?;
    Ok(json!({
        "message": ctx.heuristic_message,
        "from_staged": ctx.from_staged,
        "files": ctx.files,
    }))
}

#[derive(Debug, Clone)]
pub struct MergeWorktreeOpts {
    pub worktree_path: String,
    pub target_branch: Option<String>,
    pub strategy: String,
    pub commit_message: Option<String>,
    pub dry_run: bool,
    pub remove_worktree: bool,
}

async fn probe_merge_conflicts(
    repo: &Path,
    target_branch: &str,
    source_branch: &str,
) -> Vec<String> {
    // Prefer Git 2.38+ in-memory `git merge-tree --write-tree` (zero working-tree side effects)
    let (rc, stdout, stderr) = run_git(
        repo,
        &[
            "merge-tree",
            "--write-tree",
            "--name-only",
            target_branch,
            source_branch,
        ],
        15,
    )
    .await;
    if rc == 0 {
        return Vec::new();
    }
    let combined = format!("{}\n{}", stdout, stderr);
    // Check if `--write-tree` was unsupported by an older Git binary
    let unsupported = stderr.contains("unknown option")
        || stderr.contains("usage: git merge-tree <base-tree>");
    if !unsupported {
        let mut conflicts: Vec<String> = Vec::new();
        let mut lines = stdout.lines();
        let _first_tree_oid = lines.next();
        for ln in lines {
            let trimmed = ln.trim();
            if trimmed.is_empty() {
                break;
            }
            if !trimmed.starts_with("CONFLICT") && !trimmed.starts_with("Auto-merging") {
                conflicts.push(trimmed.replace('\\', "/"));
            }
        }
        if conflicts.is_empty() {
            for ln in combined.lines() {
                if let Some(idx) = ln.find("CONFLICT") {
                    if let Some(in_idx) = ln[idx..].find(" in ") {
                        let fname = ln[idx + in_idx + 4..].trim().replace('\\', "/");
                        if !fname.is_empty() && !conflicts.contains(&fname) {
                            conflicts.push(fname);
                        }
                    }
                }
            }
        }
        if conflicts.is_empty() {
            conflicts.push("(conflict detected by git merge-tree)".to_string());
        }
        return conflicts;
    }

    // Fallback for older Git: 3-way `git merge-tree <base> <target> <source>`
    let (mb_rc, mb_out, _) =
        run_git(repo, &["merge-base", target_branch, source_branch], 8).await;
    if mb_rc != 0 {
        return vec!["(unable to compute merge-base)".to_string()];
    }
    let base = mb_out.trim();
    let (_, mt_out, _) = run_git(
        repo,
        &["merge-tree", base, target_branch, source_branch],
        15,
    )
    .await;
    let mut conflicts = Vec::new();
    let mut in_conflict_block = false;
    for ln in mt_out.lines() {
        if ln.starts_with("changed in both") {
            in_conflict_block = true;
            continue;
        }
        if in_conflict_block && (ln.trim_start().starts_with("base ") || ln.trim_start().starts_with("our ")) {
            if let Some(fname) = ln.split_whitespace().last() {
                let clean = fname.replace('\\', "/");
                if !conflicts.contains(&clean) {
                    conflicts.push(clean);
                }
            }
            in_conflict_block = false;
        }
    }
    if conflicts.is_empty() && mt_out.contains("<<<<<<<") {
        conflicts.push("(merge conflict detected)".to_string());
    }
    conflicts
}

pub async fn merge_worktree(
    data_dir: &Path,
    project_id: &str,
    opts: MergeWorktreeOpts,
) -> Result<Value, GitError> {
    validate_project_id_segment(project_id)?;
    let strategy = match opts.strategy.trim().to_ascii_lowercase().as_str() {
        "" | "merge" => "merge",
        "squash" => "squash",
        "ff-only" | "ff" => "ff-only",
        other => {
            return Err(GitError::bad_request(format!(
                "Unsupported merge strategy '{}'. Use ff-only, squash, or merge.",
                other
            )));
        }
    };

    let proj = get_project(data_dir, project_id)?;
    let repo = canonical_for_compare(Path::new(
        proj.get("path").and_then(|v| v.as_str()).unwrap_or(""),
    ));
    if !repo.is_dir() {
        return Err(GitError::bad_request("Project directory does not exist."));
    }

    let wt_root = canonical_for_compare(&data_dir.join("runs").join("worktrees").join(project_id));
    let c_wt = canonical_for_compare(Path::new(opts.worktree_path.trim()));
    if !c_wt.starts_with(&wt_root) || c_wt == wt_root || !c_wt.is_dir() {
        return Err(GitError::forbidden(
            "Only runtime-managed worktrees under runs/worktrees/ can be merged via API.",
        ));
    }

    let (sb_rc, sb_out, _) = run_git(&c_wt, &["rev-parse", "--abbrev-ref", "HEAD"], 8).await;
    if sb_rc != 0 {
        return Err(GitError::bad_request("Failed to detect worktree branch."));
    }
    let source_branch = sb_out.trim().to_string();
    if source_branch.is_empty() || source_branch == "HEAD" {
        return Err(GitError::bad_request(
            "Worktree is in detached HEAD state; create/checkout a branch first.",
        ));
    }

    let (_, repo_branch_out, _) = run_git(&repo, &["rev-parse", "--abbrev-ref", "HEAD"], 8).await;
    let repo_current_branch = repo_branch_out.trim().to_string();
    let target_branch = opts
        .target_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            if !repo_current_branch.is_empty() && repo_current_branch != "HEAD" {
                Some(repo_current_branch.clone())
            } else {
                proj.get("default_branch")
                    .and_then(|v| v.as_str())
                    .map(String::from)
            }
        })
        .unwrap_or_else(|| "main".to_string());

    if !safe_branch_re().is_match(&target_branch) {
        return Err(GitError::bad_request(format!(
            "Unsafe target branch name: {}",
            target_branch
        )));
    }
    if target_branch == source_branch {
        return Err(GitError::bad_request(
            "Target branch cannot be the same as worktree branch.",
        ));
    }

    // Check dirty status on both worktree and target repo
    let (_, wt_st_out, _) = run_git(&c_wt, &["status", "--porcelain=v1"], 8).await;
    let wt_dirty_files: Vec<String> = wt_st_out
        .lines()
        .filter(|l| l.len() >= 4)
        .map(|l| l[3..].trim().trim_matches('"').replace('\\', "/"))
        .collect();

    let (_, repo_st_out, _) = run_git(&repo, &["status", "--porcelain=v1"], 8).await;
    let target_dirty_files: Vec<String> = repo_st_out
        .lines()
        .filter(|l| l.len() >= 4)
        .map(|l| l[3..].trim().trim_matches('"').replace('\\', "/"))
        .collect();

    let range = format!("{}..{}", target_branch, source_branch);
    let (_, ahead_out, _) = run_git(&repo, &["rev-list", "--count", &range], 8).await;
    let ahead_commits = ahead_out.trim().parse::<u64>().unwrap_or(0);

    let triple = format!("{}...{}", target_branch, source_branch);
    let (_, files_out, _) = run_git(&repo, &["diff", "--name-only", &triple], 8).await;
    let changed_files: Vec<String> = files_out
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.replace('\\', "/"))
        .collect();

    let (ff_rc, _, _) = run_git(
        &repo,
        &["merge-base", "--is-ancestor", &target_branch, &source_branch],
        8,
    )
    .await;
    let can_ff = ff_rc == 0;

    let conflict_files = if ahead_commits > 0 {
        probe_merge_conflicts(&repo, &target_branch, &source_branch).await
    } else {
        Vec::new()
    };
    let has_conflicts = !conflict_files.is_empty();

    let mut blockers: Vec<String> = Vec::new();
    if !wt_dirty_files.is_empty() {
        blockers.push(format!(
            "当前 Worktree 仍有 {} 个未提交改动，请先提交或回滚后再合入。",
            wt_dirty_files.len()
        ));
    }
    if !target_dirty_files.is_empty() {
        blockers.push(format!(
            "目标主分支 ({}) 工作区存在 {} 个未提交改动，已中止以防污染主分支。",
            target_branch,
            target_dirty_files.len()
        ));
    }
    if ahead_commits == 0 {
        blockers.push(format!(
            "分支 {} 相对 {} 没有新的领先提交可合入。",
            source_branch, target_branch
        ));
    }
    if has_conflicts {
        blockers.push(format!(
            "冲突预检发现 {} 个冲突文件，已安全中止（主分支保持干净）。",
            conflict_files.len()
        ));
    }
    if strategy == "ff-only" && !can_ff && ahead_commits > 0 {
        blockers.push(format!(
            "目标分支 {} 已产生分叉，无法使用 ff-only 快进合入（请改选 squash 或 merge）。",
            target_branch
        ));
    }

    let can_merge = blockers.is_empty();
    if opts.dry_run {
        return Ok(json!({
            "ok": true,
            "dry_run": true,
            "can_merge": can_merge,
            "strategy": strategy,
            "source_branch": source_branch,
            "target_branch": target_branch,
            "worktree_path": norm_slash(&c_wt),
            "ahead_commits": ahead_commits,
            "changed_files": changed_files,
            "can_ff": can_ff,
            "has_conflicts": has_conflicts,
            "conflict_files": conflict_files,
            "worktree_dirty_files": wt_dirty_files,
            "target_dirty_files": target_dirty_files,
            "blockers": blockers,
        }));
    }

    if !can_merge {
        let msg = blockers.join(" ");
        if has_conflicts {
            return Err(GitError::conflict(format!(
                "{} 冲突文件: {}",
                msg,
                conflict_files.join(", ")
            )));
        }
        return Err(GitError::bad_request(msg));
    }

    // Deterministic PreMerge Hook gate inside the worktree prior to merging
    if let Err(hook_err) = crate::hooks::run_pre_merge_hooks(data_dir, project_id, &c_wt).await {
        return Err(GitError::conflict(hook_err));
    }

    // Ensure main repo is on target_branch before merging
    if repo_current_branch != target_branch {
        let (co_rc, co_out, co_err) = run_git(&repo, &["checkout", &target_branch], 15).await;
        if co_rc != 0 {
            let msg = if !co_err.trim().is_empty() {
                co_err.trim()
            } else {
                co_out.trim()
            };
            return Err(GitError::bad_request(format!(
                "Failed to checkout target branch '{}': {}",
                target_branch, msg
            )));
        }
    }

    let default_merge_msg = match strategy {
        "squash" => format!("feat: squash merge {} into {}", source_branch, target_branch),
        _ => format!("Merge branch '{}' into {}", source_branch, target_branch),
    };
    let final_msg = opts
        .commit_message
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&default_merge_msg);

    match strategy {
        "ff-only" => {
            let (rc, stdout, stderr) =
                run_git(&repo, &["merge", "--ff-only", &source_branch], 25).await;
            if rc != 0 {
                let _ = run_git(&repo, &["merge", "--abort"], 8).await;
                let msg = if !stderr.trim().is_empty() {
                    stderr.trim()
                } else {
                    stdout.trim()
                };
                return Err(GitError::conflict(format!("ff-only merge failed: {}", msg)));
            }
        }
        "squash" => {
            let (rc, stdout, stderr) =
                run_git(&repo, &["merge", "--squash", &source_branch], 25).await;
            if rc != 0 {
                let _ = run_git(&repo, &["reset", "--merge"], 8).await;
                let msg = if !stderr.trim().is_empty() {
                    stderr.trim()
                } else {
                    stdout.trim()
                };
                return Err(GitError::conflict(format!(
                    "squash merge aborted cleanly: {}",
                    msg
                )));
            }
            let (c_rc, c_out, c_err) = run_git(&repo, &["commit", "-m", final_msg], 25).await;
            if c_rc != 0 {
                let _ = run_git(&repo, &["reset", "--merge"], 8).await;
                let msg = if !c_err.trim().is_empty() {
                    c_err.trim()
                } else {
                    c_out.trim()
                };
                return Err(GitError::bad_request(format!(
                    "squash commit failed: {}",
                    msg
                )));
            }
        }
        _ => {
            let (rc, stdout, stderr) = run_git(
                &repo,
                &["merge", "--no-ff", "-m", final_msg, &source_branch],
                25,
            )
            .await;
            if rc != 0 {
                let _ = run_git(&repo, &["merge", "--abort"], 8).await;
                let msg = if !stderr.trim().is_empty() {
                    stderr.trim()
                } else {
                    stdout.trim()
                };
                return Err(GitError::conflict(format!(
                    "merge aborted cleanly: {}",
                    msg
                )));
            }
        }
    }

    let (_, new_hash_out, _) = run_git(&repo, &["rev-parse", "--short", "HEAD"], 5).await;
    let mut removed_worktree = false;
    let mut deleted_branch = false;
    let mut cleanup_warning: Option<String> = None;

    if opts.remove_worktree {
        match remove_worktree(data_dir, project_id, &norm_slash(&c_wt), false).await {
            Ok(_) => {
                removed_worktree = true;
                if source_branch.starts_with("wt/") {
                    let (br_rc, _, _) =
                        run_git(&repo, &["branch", "-D", &source_branch], 10).await;
                    deleted_branch = br_rc == 0;
                }
            }
            Err(e) => {
                cleanup_warning = Some(format!("合入已成功，但清理 Worktree 失败: {}", e.message));
            }
        }
    }

    Ok(json!({
        "ok": true,
        "dry_run": false,
        "can_merge": true,
        "strategy": strategy,
        "source_branch": source_branch,
        "target_branch": target_branch,
        "commit_hash": new_hash_out.trim(),
        "ahead_commits": ahead_commits,
        "changed_files": changed_files,
        "removed_worktree": removed_worktree,
        "deleted_branch": deleted_branch,
        "cleanup_warning": cleanup_warning,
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

pub fn is_sensitive_preview_file(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    let low = name.to_ascii_lowercase();
    if low == ".env"
        || (low.starts_with(".env.")
            && !matches!(low.as_str(), ".env.example" | ".env.sample" | ".env.template"))
    {
        return true;
    }
    if low.ends_with(".pem")
        || low.ends_with(".key")
        || low.ends_with(".p12")
        || low.ends_with(".pfx")
    {
        return true;
    }
    if low == "id_rsa"
        || low.starts_with("id_rsa.")
        || low == "id_ed25519"
        || low.starts_with("id_ed25519.")
    {
        return true;
    }
    if matches!(
        low.as_str(),
        "local.overrides.json" | "themes.json" | "settings.json" | "auth_state.json"
    ) {
        return true;
    }
    if low.starts_with("runtime.db") || low.starts_with("memory.db") {
        return true;
    }
    false
}

fn is_ordered_subseq(needle: &str, haystack: &str) -> bool {
    let mut chars = needle.chars();
    let Some(mut cur) = chars.next() else {
        return true;
    };
    for h in haystack.chars() {
        if h == cur {
            match chars.next() {
                Some(next) => cur = next,
                None => return true,
            }
        }
    }
    false
}

fn walk_project_files_fallback(
    root: &Path,
    cur: &Path,
    depth: usize,
    out: &mut Vec<String>,
) {
    if depth > 5 || out.len() >= 2500 {
        return;
    }
    let Ok(entries) = fs::read_dir(cur) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= 2500 {
            break;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            if (name.starts_with('.') && name != ".agents")
                || name.eq_ignore_ascii_case("runs")
                || IGNORED_UNTRACKED_SEGMENTS
                    .iter()
                    .any(|seg| seg.eq_ignore_ascii_case(&name))
            {
                continue;
            }
            walk_project_files_fallback(root, &path, depth + 1, out);
        } else if meta.is_file() {
            if let Ok(rel) = path.strip_prefix(root) {
                let rel_str = norm_slash(rel);
                if !rel_str.is_empty() {
                    out.push(rel_str);
                }
            }
        }
    }
}

pub async fn list_project_files(
    data_dir: &Path,
    project_id: &str,
    worktree_path: Option<&str>,
    query: Option<&str>,
    limit: usize,
) -> Result<Value, GitError> {
    let cwd = resolve_repo_cwd(data_dir, project_id, worktree_path)?;
    let cap = limit.clamp(1, 100);
    let mut raw_paths: Vec<String> = Vec::new();

    if cwd.join(".git").exists() {
        let (rc, stdout, _) = run_git(
            &cwd,
            &["-c", "core.quotePath=false", "ls-files", "-co", "--exclude-standard"],
            4,
        )
        .await;
        if rc == 0 {
            for line in stdout.lines() {
                let rel = line.trim().replace('\\', "/");
                if !rel.is_empty() {
                    raw_paths.push(rel);
                }
            }
        }
    }

    if raw_paths.is_empty() {
        let cwd_clone = cwd.clone();
        raw_paths = tokio::task::spawn_blocking(move || {
            let mut acc = Vec::new();
            walk_project_files_fallback(&cwd_clone, &cwd_clone, 0, &mut acc);
            acc
        })
        .await
        .unwrap_or_default();
    }

    let q = query.unwrap_or("").trim().to_ascii_lowercase();
    let mut scored: Vec<(u8, usize, String)> = Vec::new();
    for rel in raw_paths {
        let p = Path::new(&rel);
        if is_sensitive_preview_file(p) || is_binary_ext(&rel) {
            continue;
        }
        let rel_low = rel.to_ascii_lowercase();
        let basename_low = p
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&rel)
            .to_ascii_lowercase();

        if q.is_empty() {
            if is_lockfile(&rel) {
                continue;
            }
            let depth = rel.matches('/').count();
            scored.push((100u8.saturating_sub(depth.min(20) as u8), rel.len(), rel));
        } else {
            let score = if basename_low == q {
                100
            } else if basename_low.starts_with(&q) {
                90
            } else if basename_low.contains(&q) {
                75
            } else if rel_low.contains(&q) {
                60
            } else if is_ordered_subseq(&q, &basename_low) {
                40
            } else if is_ordered_subseq(&q, &rel_low) {
                30
            } else {
                0
            };
            if score > 0 {
                scored.push((score, rel.len(), rel));
            }
        }
    }

    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.to_ascii_lowercase().cmp(&b.2.to_ascii_lowercase()))
    });
    scored.truncate(cap);

    let files: Vec<Value> = scored
        .into_iter()
        .map(|(_, _, rel)| {
            let p = Path::new(&rel);
            let name = p
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&rel)
                .to_string();
            let dir = p
                .parent()
                .map(norm_slash)
                .filter(|d| !d.is_empty() && d != ".")
                .unwrap_or_default();
            json!({
                "path": rel,
                "name": name,
                "dir": dir,
                "language": detect_language(&rel),
            })
        })
        .collect();

    Ok(json!({
        "project_id": project_id,
        "cwd": norm_slash(&cwd),
        "files": files,
    }))
}

fn percent_decode_utf8_preview(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

pub fn detect_preview_kind_and_mime(name: &str) -> (&'static str, &'static str) {
    let ext = Path::new(name)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "md" | "mdx" | "markdown" => ("markdown", "text/markdown; charset=utf-8"),
        "html" | "htm" => ("html", "text/html; charset=utf-8"),
        "png" => ("image", "image/png"),
        "jpg" | "jpeg" => ("image", "image/jpeg"),
        "webp" => ("image", "image/webp"),
        "gif" => ("image", "image/gif"),
        "bmp" => ("image", "image/bmp"),
        "ico" => ("image", "image/x-icon"),
        "svg" => ("image", "image/svg+xml"),
        "mp4" | "m4v" => ("video", "video/mp4"),
        "webm" => ("video", "video/webm"),
        "mov" => ("video", "video/quicktime"),
        "mp3" => ("audio", "audio/mpeg"),
        "wav" => ("audio", "audio/wav"),
        "ogg" => ("audio", "audio/ogg"),
        "pdf" => ("pdf", "application/pdf"),
        _ => ("text", "text/plain; charset=utf-8"),
    }
}

fn agent_artifact_preview_roots() -> Vec<PathBuf> {
    let home = crate::paths::user_home_dir();
    if home == "." || home.trim().is_empty() {
        return Vec::new();
    }
    let home_path = PathBuf::from(home);
    let candidates = [
        home_path.join(".gemini").join("antigravity").join("brain"),
        home_path
            .join(".gemini")
            .join("antigravity-cli")
            .join("brain"),
        home_path.join(".claude").join("plans"),
        home_path.join(".codex").join("sessions"),
        home_path.join(".agents"),
    ];
    candidates
        .into_iter()
        .filter(|p| p.is_dir())
        .map(|p| canonical_for_compare(&p))
        .collect()
}

fn user_media_preview_roots() -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let home = crate::paths::user_home_dir();
    if home != "." && !home.trim().is_empty() {
        let home_path = PathBuf::from(home);
        for sub in ["Downloads", "Videos", "Pictures"] {
            let p = home_path.join(sub);
            if p.is_dir() {
                roots.push(canonical_for_compare(&p));
            }
        }
    }
    if let Ok(od) = std::env::var("OneDrive") {
        let od_trimmed = od.trim();
        if !od_trimmed.is_empty() {
            let od_path = PathBuf::from(od_trimmed);
            for sub in ["Downloads", "Pictures", "Videos"] {
                let p = od_path.join(sub);
                if p.is_dir() {
                    roots.push(canonical_for_compare(&p));
                }
            }
        }
    }
    roots
}

fn is_safe_readonly_binary_media(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    if name.to_ascii_lowercase().ends_with(".svg") {
        return false;
    }
    let (kind, _) = detect_preview_kind_and_mime(name);
    matches!(kind, "video" | "audio" | "image")
}

fn resolve_allowed_local_file_with_cwd(
    data_dir: &Path,
    cwd: Option<&Path>,
    raw_path: &str,
    for_write: bool,
) -> Result<(PathBuf, fs::Metadata, bool), GitError> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err(GitError::bad_request("文件路径不能为空"));
    }
    let without_hash = trimmed.split('#').next().unwrap_or(trimmed).trim();
    let stripped = if let Some(rest) = without_hash
        .strip_prefix("file:///")
        .or_else(|| without_hash.strip_prefix("FILE:///"))
    {
        if cfg!(target_os = "windows") {
            rest.to_string()
        } else {
            format!("/{}", rest)
        }
    } else if let Some(rest) = without_hash
        .strip_prefix("file://")
        .or_else(|| without_hash.strip_prefix("FILE://"))
    {
        rest.to_string()
    } else {
        without_hash.to_string()
    };

    let mut decoded = percent_decode_utf8_preview(&stripped);
    if cfg!(target_os = "windows") {
        if let Some(rest) = decoded.strip_prefix("\\\\?\\") {
            if !rest.to_ascii_uppercase().starts_with("UNC\\") {
                decoded = rest.to_string();
            }
        }
        let bytes = decoded.as_bytes();
        if bytes.len() >= 3
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && bytes[2] == b':'
        {
            decoded = decoded[1..].to_string();
        }
        if decoded.starts_with("\\\\") || decoded.starts_with("//") {
            return Err(GitError::forbidden("不支持预览或写入远程网络路径"));
        }
    }

    let raw_candidate = PathBuf::from(&decoded);
    let candidate = if raw_candidate.is_relative() {
        let mut resolved: Option<PathBuf> = None;
        if let Some(c) = cwd.filter(|p| p.is_dir()) {
            let p = c.join(&raw_candidate);
            if p.exists() {
                resolved = Some(p);
            }
        }
        if resolved.is_none() {
            let direct = data_dir.join(&raw_candidate);
            if direct.exists() {
                resolved = Some(direct);
            } else {
                let under_runs = data_dir.join("runs").join(&raw_candidate);
                if under_runs.exists() {
                    resolved = Some(under_runs);
                } else {
                    for proj in load_projects_registry(data_dir) {
                        if let Some(ps) = proj.get("path").and_then(|v| v.as_str()) {
                            let pp = Path::new(ps).join(&raw_candidate);
                            if pp.exists() {
                                resolved = Some(pp);
                                break;
                            }
                        }
                    }
                }
            }
        }
        resolved.unwrap_or_else(|| data_dir.join(&raw_candidate))
    } else {
        raw_candidate
    };

    let meta = fs::metadata(&candidate)
        .map_err(|_| GitError::not_found(format!("文件不存在：{}", decoded)))?;
    if meta.is_dir() {
        return Err(GitError::bad_request("目标路径是目录，无法按文本文件访问"));
    }
    let canon_target =
        fs::canonicalize(&candidate).unwrap_or_else(|_| canonical_for_compare(&candidate));

    // Strict workspace whitelist:
    // - Writable roots: registered projects, runs (excluding logs), workflows, knowledge, docs,
    //   and explicitly configured trusted writable roots.
    // - Read-only preview roots (for_write = false only): trusted readonly roots, active thread
    //   cwd (e.g. opened worktree/folder), and standard local AI agent artifact/brain directories.
    let trusted = crate::workspace::TrustedWorkspaceRoots::load(data_dir, &[]);
    let mut writable_roots: Vec<PathBuf> = load_projects_registry(data_dir)
        .into_iter()
        .filter_map(|p| {
            p.get("path")
                .and_then(|v| v.as_str())
                .map(|s| canonical_for_compare(Path::new(s)))
        })
        .collect();
    for sub in ["runs", "workflows", "knowledge", "docs"] {
        writable_roots.push(canonical_for_compare(&data_dir.join(sub)));
    }
    for root in &trusted.writable_roots {
        writable_roots.push(canonical_for_compare(root));
    }
    let logs_root = canonical_for_compare(&data_dir.join("runs").join("logs"));
    let in_logs = canon_target.starts_with(&logs_root);
    let in_writable = !in_logs && writable_roots.iter().any(|root| canon_target.starts_with(root));

    let in_readonly_extra = if !for_write && !in_writable && !in_logs {
        let mut readonly_roots: Vec<PathBuf> = trusted
            .readonly_roots
            .iter()
            .map(|p| canonical_for_compare(p))
            .collect();
        if let Some(c) = cwd.filter(|p| p.is_dir()) {
            readonly_roots.push(canonical_for_compare(c));
        }
        readonly_roots.extend(agent_artifact_preview_roots());
        let in_readonly_roots = readonly_roots
            .iter()
            .any(|root| canon_target.starts_with(root));
        if in_readonly_roots {
            true
        } else if is_safe_readonly_binary_media(&canon_target) {
            user_media_preview_roots()
                .iter()
                .any(|root| canon_target.starts_with(root))
        } else {
            false
        }
    } else {
        false
    };

    if for_write {
        if !in_writable {
            return Err(GitError::forbidden(
                "安全限制：仅允许写入已登记工程目录、Worktree 或可写工作区文件",
            ));
        }
    } else if !in_writable && !in_readonly_extra {
        return Err(GitError::forbidden(
            "安全限制：仅允许访问已登记工程目录、Worktree、受信任目录或 Agent 产物文件",
        ));
    }

    if is_sensitive_preview_file(&canon_target) {
        return Err(GitError::forbidden(
            "隐私保护：敏感凭据或本地覆盖配置文件禁止内联读写",
        ));
    }

    Ok((canon_target, meta, !in_writable))
}

pub fn preview_local_file(
    data_dir: &Path,
    raw_path: &str,
    max_bytes: usize,
) -> Result<Value, GitError> {
    preview_local_file_with_cwd(data_dir, None, raw_path, max_bytes)
}

pub fn preview_local_file_with_cwd(
    data_dir: &Path,
    cwd: Option<&Path>,
    raw_path: &str,
    max_bytes: usize,
) -> Result<Value, GitError> {
    let (canon_target, meta, read_only) =
        resolve_allowed_local_file_with_cwd(data_dir, cwd, raw_path, false)?;

    let name = canon_target
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file")
        .to_string();
    let size_bytes = meta.len();
    let (detected_kind, mime_type) = detect_preview_kind_and_mime(&name);
    let is_svg = name.to_ascii_lowercase().ends_with(".svg");
    let is_binary_media = matches!(detected_kind, "image" | "video" | "audio" | "pdf") && !is_svg;

    if is_binary_media || (!is_svg && is_binary_file(&canon_target)) {
        let preview_kind = if is_binary_media {
            detected_kind
        } else {
            "binary"
        };
        let final_mime = if is_binary_media {
            mime_type
        } else {
            "application/octet-stream"
        };
        return Ok(json!({
            "ok": true,
            "path": norm_slash(&canon_target),
            "name": name,
            "language": "plaintext",
            "preview_kind": preview_kind,
            "mime_type": final_mime,
            "read_only": read_only,
            "size_bytes": size_bytes,
            "is_binary": true,
            "is_truncated": false,
            "total_lines": 0,
            "content": "",
        }));
    }

    let cap = max_bytes.clamp(4096, 262_144);
    let fh = File::open(&canon_target)
        .map_err(|e| GitError::bad_request(format!("无法读取文件：{}", e)))?;
    let mut buf = Vec::with_capacity(size_bytes.min(cap as u64) as usize);
    fh.take(cap as u64)
        .read_to_end(&mut buf)
        .map_err(|e| GitError::bad_request(format!("读取文件失败：{}", e)))?;
    let is_truncated = size_bytes > cap as u64;
    let (raw_text, encoding_label) = decode_text_bytes_with_encoding(&buf, is_truncated);
    let redacted = crate::privacy::PrivacyGate::from_data_dir(data_dir)
        .with_source("文件预览")
        .redact_with_limit(&raw_text, 260_000);
    let total_lines = if redacted.is_empty() {
        0
    } else {
        redacted.lines().count()
    };

    Ok(json!({
        "ok": true,
        "path": norm_slash(&canon_target),
        "name": name,
        "language": detect_language(&name),
        "preview_kind": detected_kind,
        "mime_type": mime_type,
        "read_only": read_only,
        "encoding": encoding_label,
        "size_bytes": size_bytes,
        "is_binary": false,
        "is_truncated": is_truncated,
        "total_lines": total_lines,
        "content": redacted,
    }))
}

/// Safely saves UTF-8 edits to an existing allowed workspace text/Markdown file.
pub fn save_local_file(
    data_dir: &Path,
    raw_path: &str,
    content: &str,
    max_bytes: usize,
) -> Result<Value, GitError> {
    save_local_file_with_cwd(data_dir, None, raw_path, content, max_bytes)
}

/// Same as `save_local_file`, preferring `cwd` when resolving relative workspace paths.
pub fn save_local_file_with_cwd(
    data_dir: &Path,
    cwd: Option<&Path>,
    raw_path: &str,
    content: &str,
    max_bytes: usize,
) -> Result<Value, GitError> {
    let (canon_target, _, _) =
        resolve_allowed_local_file_with_cwd(data_dir, cwd, raw_path, true)?;
    if canon_target
        .components()
        .any(|c| c.as_os_str().eq_ignore_ascii_case(".git"))
    {
        return Err(GitError::forbidden("安全限制：禁止直接修改 .git 内部文件"));
    }
    let registry_root = canonical_for_compare(&data_dir.join("registry"));
    if canon_target.starts_with(&registry_root) {
        return Err(GitError::forbidden("安全限制：禁止通过文件编辑器写入 registry/ 目录"));
    }
    if is_binary_file(&canon_target) {
        return Err(GitError::bad_request("二进制文件禁止按文本保存"));
    }
    if content.as_bytes().contains(&0) {
        return Err(GitError::bad_request("内容包含非法 NUL 字节"));
    }
    let cap = max_bytes.clamp(4096, 1_048_576);
    if content.len() > cap {
        return Err(GitError::bad_request(format!(
            "文件大小超过保存上限（{} 字节）",
            cap
        )));
    }
    fs::write(&canon_target, content.as_bytes())
        .map_err(|e| GitError::bad_request(format!("保存文件失败：{}", e)))?;
    let name = canon_target
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file")
        .to_string();
    let total_lines = if content.is_empty() {
        0
    } else {
        content.lines().count()
    };
    Ok(json!({
        "ok": true,
        "path": norm_slash(&canon_target),
        "name": name,
        "size_bytes": content.len(),
        "total_lines": total_lines,
        "encoding": "UTF-8",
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
                ..Default::default()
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

    #[tokio::test]
    async fn stage_unstage_commit_and_safe_worktree_merge_lifecycle() {
        let (base, repo) = init_temp_git_repo().await;
        let data_dir = base.join("data");
        fs::create_dir_all(&data_dir).unwrap();

        add_project(
            &data_dir,
            AddProjectOpts {
                path: repo.to_string_lossy().to_string(),
                name: Some("Demo Repo".to_string()),
                id: Some("demo".to_string()),
                default_branch: Some("main".to_string()),
                ..Default::default()
            },
        )
        .unwrap();

        // 1. Stage / Unstage / Commit in main repo
        fs::write(repo.join("hello.rs"), "fn main() { println!(\"v2\"); }\n").unwrap();
        fs::write(repo.join("extra.txt"), "extra line\n").unwrap();

        let st1 = stage_files(&data_dir, "demo", &["hello.rs".to_string()], false, None)
            .await
            .unwrap();
        assert_eq!(st1["staged_count"], 1);

        let diff_list = list_diff_files(&data_dir, "demo", None).await.unwrap();
        assert_eq!(diff_list["staged_count"], 1);
        let files = diff_list["files"].as_array().unwrap();
        assert!(files.iter().any(|f| f["path"] == "hello.rs" && f["staged"] == true));
        assert!(files.iter().any(|f| f["path"] == "extra.txt" && f["staged"] == false));

        // Unstage hello.rs -> commit without stage_all should reject
        let ust = stage_files(&data_dir, "demo", &["hello.rs".to_string()], true, None)
            .await
            .unwrap();
        assert_eq!(ust["staged_count"], 0);
        assert_eq!(
            commit_changes(&data_dir, "demo", "should fail", false, None)
                .await
                .unwrap_err()
                .status_code,
            400
        );

        // Path traversal guard on stage_files
        assert_eq!(
            stage_files(&data_dir, "demo", &["../escape.rs".to_string()], false, None)
                .await
                .unwrap_err()
                .status_code,
            403
        );

        // Stage all & commit
        let cm = commit_changes(&data_dir, "demo", "feat: update hello and extra", true, None)
            .await
            .unwrap();
        assert_eq!(cm["ok"], true);
        assert!(!cm["commit_hash"].as_str().unwrap().is_empty());
        assert_eq!(cm["changed_files"].as_array().unwrap().len(), 2);

        // 2. Clean Worktree squash merge + auto cleanup
        let wt1 = create_worktree(&data_dir, "demo", "feat-squash", None)
            .await
            .unwrap();
        let wt1_path = wt1["path"].as_str().unwrap().to_string();
        fs::write(Path::new(&wt1_path).join("feature_a.rs"), "pub fn a() -> i32 { 1 }\n").unwrap();

        // Dry-run detects dirty worktree before commit
        let probe_dirty = merge_worktree(
            &data_dir,
            "demo",
            MergeWorktreeOpts {
                worktree_path: wt1_path.clone(),
                target_branch: Some("main".to_string()),
                strategy: "squash".to_string(),
                commit_message: None,
                dry_run: true,
                remove_worktree: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(probe_dirty["can_merge"], false);
        assert_eq!(probe_dirty["worktree_dirty_files"].as_array().unwrap().len(), 1);

        // Commit inside worktree
        commit_changes(&data_dir, "demo", "feat: add feature_a", true, Some(&wt1_path))
            .await
            .unwrap();

        let probe_ok = merge_worktree(
            &data_dir,
            "demo",
            MergeWorktreeOpts {
                worktree_path: wt1_path.clone(),
                target_branch: Some("main".to_string()),
                strategy: "squash".to_string(),
                commit_message: None,
                dry_run: true,
                remove_worktree: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(probe_ok["can_merge"], true);
        assert_eq!(probe_ok["ahead_commits"], 1);
        assert_eq!(probe_ok["has_conflicts"], false);

        let merged = merge_worktree(
            &data_dir,
            "demo",
            MergeWorktreeOpts {
                worktree_path: wt1_path.clone(),
                target_branch: Some("main".to_string()),
                strategy: "squash".to_string(),
                commit_message: Some("feat: squash feature_a".to_string()),
                dry_run: false,
                remove_worktree: true,
            },
        )
        .await
        .unwrap();
        assert_eq!(merged["ok"], true);
        assert_eq!(merged["removed_worktree"], true);
        assert_eq!(merged["deleted_branch"], true);
        assert!(repo.join("feature_a.rs").is_file());
        assert!(!Path::new(&wt1_path).exists());

        // 3. Conflict probe safely aborts without leaving dirty merge state on main
        let wt2 = create_worktree(&data_dir, "demo", "conflict-case", None)
            .await
            .unwrap();
        let wt2_path = wt2["path"].as_str().unwrap().to_string();
        fs::write(Path::new(&wt2_path).join("hello.rs"), "fn main() { println!(\"from wt2\"); }\n")
            .unwrap();
        commit_changes(&data_dir, "demo", "wt2 change", true, Some(&wt2_path))
            .await
            .unwrap();

        fs::write(repo.join("hello.rs"), "fn main() { println!(\"from main\"); }\n").unwrap();
        commit_changes(&data_dir, "demo", "main conflicting change", true, None)
            .await
            .unwrap();

        let probe_conflict = merge_worktree(
            &data_dir,
            "demo",
            MergeWorktreeOpts {
                worktree_path: wt2_path.clone(),
                target_branch: Some("main".to_string()),
                strategy: "merge".to_string(),
                commit_message: None,
                dry_run: true,
                remove_worktree: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(probe_conflict["can_merge"], false);
        assert_eq!(probe_conflict["has_conflicts"], true);
        assert!(!probe_conflict["conflict_files"].as_array().unwrap().is_empty());

        let err = merge_worktree(
            &data_dir,
            "demo",
            MergeWorktreeOpts {
                worktree_path: wt2_path.clone(),
                target_branch: Some("main".to_string()),
                strategy: "merge".to_string(),
                commit_message: None,
                dry_run: false,
                remove_worktree: false,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.status_code, 409);

        // Verify main repo remains 100% clean (no half-merged state)
        let (_, st_clean, _) = run_git(&repo, &["status", "--porcelain=v1"], 8).await;
        assert!(st_clean.trim().is_empty(), "main repo must remain clean after conflict abort: {}", st_clean);

        let _ = remove_worktree(&data_dir, "demo", &wt2_path, true).await;
        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn project_file_fuzzy_search_and_safe_preview_guards() {
        let (base, repo) = init_temp_git_repo().await;
        let data_dir = base.join("data");
        fs::create_dir_all(data_dir.join("registry")).unwrap();
        fs::write(data_dir.join("registry").join("local.overrides.json"), "{}\n").unwrap();

        add_project(
            &data_dir,
            AddProjectOpts {
                path: repo.to_string_lossy().to_string(),
                name: Some("Demo".to_string()),
                id: Some("demo".to_string()),
                ..Default::default()
            },
        )
        .unwrap();

        fs::create_dir_all(repo.join("src").join("components")).unwrap();
        let comp = repo.join("src").join("components").join("AgentComposer.tsx");
        fs::write(
            &comp,
            "line 1\nconst api_key = \"sk-1234567890abcdefghijklmnop\";\nline 3\n",
        )
        .unwrap();
        fs::write(repo.join(".env"), "SECRET_TOKEN=supersecret\n").unwrap();
        fs::write(repo.join(".env.example"), "SECRET_TOKEN=\n").unwrap();

        // 1. Fuzzy search finds AgentComposer.tsx and hides .env
        let listed = list_project_files(&data_dir, "demo", None, Some("agcomp"), 20)
            .await
            .unwrap();
        let files = listed["files"].as_array().unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["name"], "AgentComposer.tsx");
        assert_eq!(files[0]["dir"], "src/components");

        let env_list = list_project_files(&data_dir, "demo", None, Some(".env"), 20)
            .await
            .unwrap();
        let env_names: Vec<&str> = env_list["files"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v["name"].as_str())
            .collect();
        assert!(!env_names.contains(&".env"), ".env must be excluded from @file suggestions");
        assert!(env_names.contains(&".env.example"));

        // 2. Preview accepts file:/// URI with #L1-L3 anchor and redacts secrets while keeping line count
        let uri = format!("file:///{}#L1-L3", norm_slash(&comp));
        let prev = preview_local_file(&data_dir, &uri, 65536).unwrap();
        assert_eq!(prev["ok"], true);
        assert_eq!(prev["name"], "AgentComposer.tsx");
        assert_eq!(prev["language"], "tsx");
        assert_eq!(prev["total_lines"], 3);
        let content = prev["content"].as_str().unwrap();
        assert!(!content.contains("sk-1234567890abcdefghijklmnop"));
        assert_eq!(content.lines().count(), 3);

        // 3. Rejects .env, local.overrides.json, and outside-workspace files with 403
        let env_err = preview_local_file(&data_dir, &norm_slash(&repo.join(".env")), 65536).unwrap_err();
        assert_eq!(env_err.status_code, 403);

        let ov_err = preview_local_file(
            &data_dir,
            &norm_slash(&data_dir.join("registry").join("local.overrides.json")),
            65536,
        )
        .unwrap_err();
        assert_eq!(ov_err.status_code, 403);

        let outside = base.join("outside.txt");
        fs::write(&outside, "secret outside").unwrap();
        let out_err = preview_local_file(&data_dir, &norm_slash(&outside), 65536).unwrap_err();
        assert_eq!(out_err.status_code, 403);

        // 4. GBK C header preview decodes cleanly with encoding="GBK" and zero replacement chars
        let gbk_bytes = b"#define CFG_TEST 1 // \xD6\xD0\xCE\xC4\xD7\xA2\xCA\xCD\r\n";
        let gbk_file = repo.join("Config.h");
        fs::write(&gbk_file, gbk_bytes).unwrap();
        let gbk_prev = preview_local_file(&data_dir, &norm_slash(&gbk_file), 65536).unwrap();
        assert_eq!(gbk_prev["encoding"], "GBK");
        assert_eq!(gbk_prev["is_binary"], false);
        assert!(gbk_prev["content"].as_str().unwrap().contains("中文注释"));
        assert!(!gbk_prev["content"].as_str().unwrap().contains('\u{FFFD}'));

        // 5. UTF-16LE BOM text file previews as text, not binary
        let mut utf16_bytes = vec![0xFFu8, 0xFEu8];
        for ch in "// 测试\n".encode_utf16() {
            utf16_bytes.extend_from_slice(&ch.to_le_bytes());
        }
        let u16_file = repo.join("u16.h");
        fs::write(&u16_file, &utf16_bytes).unwrap();
        let u16_prev = preview_local_file(&data_dir, &norm_slash(&u16_file), 65536).unwrap();
        assert_eq!(u16_prev["encoding"], "UTF-16LE");
        assert_eq!(u16_prev["is_binary"], false);
        assert!(u16_prev["content"].as_str().unwrap().contains("测试"));

        // 6. Truncated multi-byte UTF-8 boundary stays UTF-8 instead of falling back to GBK
        let mut trunc_utf8 = "hello ".as_bytes().to_vec();
        trunc_utf8.extend_from_slice("中".as_bytes()[..2].as_ref());
        let (t_str, t_enc) = decode_text_bytes_with_encoding(&trunc_utf8, true);
        assert_eq!(t_enc, "UTF-8");
        assert_eq!(t_str, "hello ");

        // 7. Relative path with spaces & CJK resolves via cwd and registered projects.json
        let sub_dir = repo.join("backup_20261229");
        fs::create_dir_all(&sub_dir).unwrap();
        let doc_file = sub_dir.join("附件2：示例测试功能说明V0.3.docx");
        fs::write(&doc_file, b"PK\x03\x04\x00\x00binary-docx").unwrap();
        let rel_doc = "backup_20261229/附件2：示例测试功能说明V0.3.docx";

        let rel_prev_cwd = preview_local_file_with_cwd(&data_dir, Some(&repo), rel_doc, 65536).unwrap();
        assert_eq!(rel_prev_cwd["ok"], true);
        assert_eq!(rel_prev_cwd["is_binary"], true);
        assert!(rel_prev_cwd["path"].as_str().unwrap().ends_with(rel_doc));

        let rel_prev_reg = preview_local_file_with_cwd(&data_dir, None, rel_doc, 65536).unwrap();
        assert_eq!(rel_prev_reg["ok"], true);
        assert_eq!(rel_prev_reg["is_binary"], true);
        assert!(rel_prev_reg["path"].as_str().unwrap().ends_with(rel_doc));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn parse_porcelain_branch_handles_tracking_unborn_and_detached() {
        assert_eq!(parse_porcelain_branch("## main...origin/main [ahead 1]"), "main");
        assert_eq!(
            parse_porcelain_branch("## feat/private-ui-modernization...origin/feat/private-ui-modernization"),
            "feat/private-ui-modernization"
        );
        assert_eq!(parse_porcelain_branch("## No commits yet on master"), "master");
        assert_eq!(parse_porcelain_branch("## HEAD (no branch)"), "HEAD");
        assert_eq!(parse_porcelain_branch(" M src/main.rs"), "");
    }

    #[tokio::test]
    async fn list_worktrees_fast_path_reads_head_without_git_and_switches_after_add() {
        let base = std::env::temp_dir().join(format!(
            "ade_wt_fast_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let data_dir = base.join("data");
        let repo = base.join("repo");
        fs::create_dir_all(data_dir.join("registry")).unwrap();
        fs::create_dir_all(&repo).unwrap();

        let (rc, _, err) = run_git(&repo, &["init"], 10).await;
        assert_eq!(rc, 0, "git init failed: {}", err);
        let _ = run_git(&repo, &["config", "user.email", "t@example.com"], 10).await;
        let _ = run_git(&repo, &["config", "user.name", "Tester"], 10).await;
        fs::write(repo.join("README.md"), "hi\n").unwrap();
        let _ = run_git(&repo, &["add", "."], 10).await;
        let _ = run_git(&repo, &["commit", "-m", "init"], 10).await;

        add_project(
            &data_dir,
            AddProjectOpts {
                path: repo.to_string_lossy().to_string(),
                id: Some("fast-demo".to_string()),
                name: Some("Fast Demo".to_string()),
                ..Default::default()
            },
        )
        .unwrap();

        // Single worktree hits fast path directly
        let wts1 = list_worktrees(&data_dir, "fast-demo").await.unwrap();
        assert_eq!(wts1.len(), 1);
        assert!(!wts1[0]["branch"].as_str().unwrap_or("").is_empty());
        assert!(!wts1[0]["head"].as_str().unwrap_or("").is_empty());

        // Creating a linked worktree switches to full git worktree listing
        let created = create_worktree(&data_dir, "fast-demo", "wt-check", None)
            .await
            .unwrap();
        let wts2 = list_worktrees(&data_dir, "fast-demo").await.unwrap();
        assert_eq!(wts2.len(), 2);
        let _ = remove_worktree(
            &data_dir,
            "fast-demo",
            created["path"].as_str().unwrap(),
            true,
        )
        .await;
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn sanitize_generated_commit_message_cleans_formatting_and_rejects_refusals_and_mock() {
        // Strips <think>, code fences, intro preamble, quotes, and full-width colon
        let raw_think = "<think>Looking at git.rs diff... maybe feat(git)</think>\n以下是润色后的提交说明：\n```text\n\"feat(git)：支持 AI 生成与润色 Commit 说明\"\n```";
        assert_eq!(
            sanitize_generated_commit_message(raw_think).as_deref(),
            Some("feat(git): 支持 AI 生成与润色 Commit 说明")
        );

        // Strips leading Commit: / bullet / quotes / trailing period on English commit
        assert_eq!(
            sanitize_generated_commit_message("Commit Message: `fix(ui): align popover hover pill.`").as_deref(),
            Some("fix(ui): align popover hover pill")
        );
        assert_eq!(
            sanitize_generated_commit_message("- **refactor(core): streamline privacy redaction**").as_deref(),
            Some("refactor(core): streamline privacy redaction")
        );

        // Rejects mock boilerplate, error strings, refusals, JSON, and overly short text
        assert!(sanitize_generated_commit_message("[Rust Mock ACP / mock-fast] 已收到指令：WF_COMMIT_MSG_V1").is_none());
        assert!(sanitize_generated_commit_message("Sorry, I cannot generate a commit message without more context.").is_none());
        assert!(sanitize_generated_commit_message("抱歉，无法生成有效的提交说明。").is_none());
        assert!(sanitize_generated_commit_message("Error: provider disconnected").is_none());
        assert!(sanitize_generated_commit_message("{\"message\": \"bad\"}").is_none());
        assert!(sanitize_generated_commit_message("ok").is_none());

        // Caps at <= 120 chars cleanly
        let long_msg = format!("feat(studio): {}", "改进".repeat(90));
        let capped = sanitize_generated_commit_message(&long_msg).unwrap();
        assert!(capped.chars().count() <= 120);
        assert!(capped.starts_with("feat(studio): "));
    }

    #[tokio::test]
    async fn commit_context_and_prompt_redact_secrets_and_distinguish_polish_vs_generate() {
        let base = std::env::temp_dir().join(format!(
            "ade_git_commit_ai_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let data_dir = base.join("data");
        let repo = base.join("repo");
        fs::create_dir_all(data_dir.join("registry")).unwrap();
        fs::create_dir_all(data_dir.join("runs")).unwrap();
        fs::create_dir_all(&repo).unwrap();

        let (rc, _, err) = run_git(&repo, &["init"], 10).await;
        assert_eq!(rc, 0, "git init failed: {}", err);
        let _ = run_git(&repo, &["config", "user.email", "t@example.com"], 10).await;
        let _ = run_git(&repo, &["config", "user.name", "Tester"], 10).await;
        fs::write(repo.join("config.rs"), "pub const ENDPOINT: &str = \"localhost\";\n").unwrap();
        let _ = run_git(&repo, &["add", "."], 10).await;
        let _ = run_git(&repo, &["commit", "-m", "init"], 10).await;

        add_project(
            &data_dir,
            AddProjectOpts {
                path: repo.to_string_lossy().to_string(),
                id: Some("commit-ai-demo".to_string()),
                name: Some("Commit AI Demo".to_string()),
                ..Default::default()
            },
        )
        .unwrap();

        // Modify tracked file with sensitive IP + API key + untracked file
        fs::write(
            repo.join("config.rs"),
            "pub const ENDPOINT: &str = \"10.22.33.44\";\npub const K: &str = \"api_key=super_secret_key_987654\";\n",
        )
        .unwrap();
        fs::write(repo.join("notes.txt"), "secret=should_never_be_read_from_untracked_body\n").unwrap();

        let ctx = collect_commit_context(&data_dir, "commit-ai-demo", None)
            .await
            .unwrap();
        assert!(!ctx.from_staged);
        assert!(ctx.files.iter().any(|f| f == "config.rs"));
        assert!(ctx.untracked_files.iter().any(|f| f == "notes.txt"));
        assert!(!ctx.diff_excerpt.contains("10.22.33.44"));
        assert!(!ctx.diff_excerpt.contains("super_secret_key_987654"));
        assert!(!ctx.diff_excerpt.contains("should_never_be_read_from_untracked_body"));

        let gen_prompt = build_commit_message_prompt(&data_dir, &ctx, None);
        assert!(gen_prompt.contains("WF_COMMIT_MSG_V1"));
        assert!(gen_prompt.contains("[REDACTED_IP]"));
        assert!(gen_prompt.contains("[REDACTED_SECRET]"));
        assert!(!gen_prompt.contains("用户草稿："));

        let polish_prompt = build_commit_message_prompt(
            &data_dir,
            &ctx,
            Some("修配置 token=draft_secret_12345678"),
        );
        assert!(polish_prompt.contains("用户草稿："));
        assert!(polish_prompt.contains("润色"));
        assert!(!polish_prompt.contains("draft_secret_12345678"));
        assert!(polish_prompt.contains("[REDACTED_SECRET]"));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn save_local_file_allows_docs_and_blocks_sensitive_and_outside_paths() {
        let base = std::env::temp_dir().join(format!("ade_save_md_{}", uuid::Uuid::new_v4()));
        let data_dir = base.join("data");
        let docs_dir = data_dir.join("docs");
        let logs_dir = data_dir.join("runs").join("logs");
        let reg_dir = data_dir.join("registry");
        let git_dir = data_dir.join("docs").join(".git");
        fs::create_dir_all(&docs_dir).unwrap();
        fs::create_dir_all(&logs_dir).unwrap();
        fs::create_dir_all(&reg_dir).unwrap();
        fs::create_dir_all(&git_dir).unwrap();

        let md_path = docs_dir.join("notes.md");
        fs::write(&md_path, "# Old\n").unwrap();
        let saved = save_local_file(&data_dir, &md_path.to_string_lossy(), "# New\n$E=mc^2$\n", 1_048_576).unwrap();
        assert_eq!(saved["ok"], true);
        assert_eq!(saved["encoding"], "UTF-8");
        let preview = preview_local_file(&data_dir, &md_path.to_string_lossy(), 262_144).unwrap();
        assert_eq!(preview["content"], "# New\n$E=mc^2$\n");

        // Blocked writes
        let outside = base.join("outside.md");
        fs::write(&outside, "x").unwrap();
        assert!(save_local_file(&data_dir, &outside.to_string_lossy(), "y", 1_048_576).is_err());

        let log_file = logs_dir.join("a.log");
        fs::write(&log_file, "x").unwrap();
        assert!(save_local_file(&data_dir, &log_file.to_string_lossy(), "y", 1_048_576).is_err());

        let git_cfg = git_dir.join("config");
        fs::write(&git_cfg, "x").unwrap();
        assert!(save_local_file(&data_dir, &git_cfg.to_string_lossy(), "y", 1_048_576).is_err());

        let ovr = reg_dir.join("local.overrides.json");
        fs::write(&ovr, "{}").unwrap();
        assert!(save_local_file(&data_dir, &ovr.to_string_lossy(), "{\"a\":1}", 1_048_576).is_err());

        let env_file = docs_dir.join(".env");
        fs::write(&env_file, "A=1").unwrap();
        assert!(save_local_file(&data_dir, &env_file.to_string_lossy(), "A=2", 1_048_576).is_err());

        // NUL byte rejected
        assert!(save_local_file(&data_dir, &md_path.to_string_lossy(), "bad\0text", 1_048_576).is_err());

        // Active cwd external folder is previewable read-only, detects rich media/html kinds,
        // and still rejects writes.
        let ext_cwd = base.join("external_session");
        fs::create_dir_all(&ext_cwd).unwrap();
        let ext_html = ext_cwd.join("manual.html");
        fs::write(&ext_html, "<!doctype html><html><body>Hi</body></html>").unwrap();
        let ext_png = ext_cwd.join("hero.png");
        fs::write(&ext_png, b"\x89PNG\r\n\x1a\nfake").unwrap();

        let html_prev = preview_local_file_with_cwd(
            &data_dir,
            Some(&ext_cwd),
            &ext_html.to_string_lossy(),
            65536,
        )
        .unwrap();
        assert_eq!(html_prev["preview_kind"], "html");
        assert_eq!(html_prev["read_only"], true);
        assert_eq!(html_prev["is_binary"], false);

        let png_prev = preview_local_file_with_cwd(
            &data_dir,
            Some(&ext_cwd),
            &ext_png.to_string_lossy(),
            65536,
        )
        .unwrap();
        assert_eq!(png_prev["preview_kind"], "image");
        assert_eq!(png_prev["mime_type"], "image/png");
        assert_eq!(png_prev["read_only"], true);
        assert_eq!(png_prev["is_binary"], true);

        // Read-only external cwd must still reject writes!
        assert!(save_local_file_with_cwd(
            &data_dir,
            Some(&ext_cwd),
            &ext_html.to_string_lossy(),
            "<h1>hack</h1>",
            65536,
        )
        .is_err());

        // Safe read-only media classifier for user Downloads/Videos/Pictures preview:
        // allows non-SVG binary video/audio/image only, blocking HTML/SVG/text/secrets/scripts.
        assert!(is_safe_readonly_binary_media(Path::new("clip.mp4")));
        assert!(is_safe_readonly_binary_media(Path::new("clip.WEBM")));
        assert!(is_safe_readonly_binary_media(Path::new("frame.png")));
        assert!(is_safe_readonly_binary_media(Path::new("voice.mp3")));
        assert!(!is_safe_readonly_binary_media(Path::new("vector.svg")));
        assert!(!is_safe_readonly_binary_media(Path::new("page.html")));
        assert!(!is_safe_readonly_binary_media(Path::new("notes.txt")));
        assert!(!is_safe_readonly_binary_media(Path::new(".env")));
        assert!(!is_safe_readonly_binary_media(Path::new("run.ps1")));

        let _ = fs::remove_dir_all(&base);
    }
}
