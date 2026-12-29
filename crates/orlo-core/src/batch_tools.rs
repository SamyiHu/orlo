//! Pure-Rust batched workspace acceleration tools exposed via `wf mcp`.
//!
//! Inspired by `agy-fast`, these 4 tools work across EVERY ACP engine (`dsh-acp`,
//! `claude-agent-acp`, `codex`, `opencode-acp`, `agy-acp`) with zero Node/Python
//! dependencies and strict workspace-sandbox + `PrivacyGate` enforcement:
//! - `orlo_batch_search`: up to 16 parallel text / regex / glob / read-only git queries.
//! - `orlo_batch_read`: up to 20 files/line-slices or symbol outlines in one call, with
//!   session-level unchanged-file deduplication cache (`mtime` + `byte_len`).
//! - `orlo_batch_edit`: atomic two-phase multi-file / multi-hunk edits (CRLF-aware) with
//!   automatic read-cache invalidation.
//! - `orlo_run_checks`: concurrent non-interactive checks with 1-line pass summaries and
//!   head+tail failure folding (`<= 8800` chars hard cap).

use crate::paths::norm_slash;
use crate::privacy::PrivacyGate;
use regex::{Regex, RegexBuilder};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::process::Command;
use tokio::sync::{Mutex, Semaphore};

const DEFAULT_MAX_CHARS: usize = 8_000;
const HARD_MAX_CHARS: usize = 8_800;
const READ_DEDUP_MIN_BYTES: usize = 512;
const READ_DEDUP_SEQ_WINDOW: u64 = 24;
const READ_DEDUP_MAX_ENTRIES: usize = 256;
const MAX_SEARCH_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_WALK_FILES: usize = 6_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CachedReadEntry {
    mtime_ns: u128,
    byte_len: u64,
    total_lines: usize,
    seq: u64,
    hit_count: u32,
}

pub struct BatchToolState {
    pub workspace_root: PathBuf,
    pub read_only: bool,
    seq: u64,
    read_cache: HashMap<(PathBuf, usize, Option<usize>, bool), CachedReadEntry>,
}

impl BatchToolState {
    pub fn new(workspace_root: PathBuf) -> Self {
        let root = if workspace_root.is_dir() {
            fs::canonicalize(&workspace_root).unwrap_or(workspace_root)
        } else {
            workspace_root
        };
        Self {
            workspace_root: root,
            read_only: false,
            seq: 0,
            read_cache: HashMap::new(),
        }
    }

    pub fn from_env_or_data_dir(data_dir: &Path) -> Self {
        let chosen = std::env::var("ORLO_WORKSPACE_CWD")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
            .unwrap_or_else(|| data_dir.to_path_buf());
        let mut st = Self::new(chosen);
        st.read_only = matches!(
            std::env::var("ORLO_MCP_READONLY")
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase()
                .as_str(),
            "1" | "true" | "yes"
        );
        st
    }

    pub fn invalidate_path(&mut self, canonical_path: &Path) {
        self.read_cache.retain(|(p, _, _, _), _| p != canonical_path);
    }
}

fn clamp_budget(args: &Value) -> usize {
    args.get("max_chars")
        .or_else(|| args.get("maxChars"))
        .and_then(|v| v.as_u64())
        .map(|n| (n as usize).clamp(500, HARD_MAX_CHARS))
        .unwrap_or(DEFAULT_MAX_CHARS)
}

fn is_ignored_walk_dir(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        ".git"
            | "node_modules"
            | "target"
            | "runs"
            | "dist"
            | "dist-desktop"
            | "build"
            | "out"
            | ".venv"
            | "venv"
            | "__pycache__"
            | ".pytest_cache"
            | ".mypy_cache"
            | ".ruff_cache"
            | ".next"
            | ".turbo"
            | ".cache"
            | "obj"
            | "objects"
            | "listings"
            | ".idea"
            | ".vscode"
    )
}

fn is_sensitive_filename(name: &str) -> bool {
    let low = name.to_ascii_lowercase();
    if matches!(
        low.as_str(),
        "runtime.db"
            | "runtime.db-wal"
            | "runtime.db-shm"
            | "local.overrides.json"
            | "id_rsa"
            | "id_ed25519"
    ) {
        return true;
    }
    if (low == ".env" || low.starts_with(".env.")) && low != ".env.example" {
        return true;
    }
    low.ends_with(".pem") || low.ends_with(".key")
}

fn is_skipped_search_file(name: &str) -> bool {
    let low = name.to_ascii_lowercase();
    if is_sensitive_filename(&low) {
        return true;
    }
    matches!(
        low.as_str(),
        "cargo.lock" | "package-lock.json" | "pnpm-lock.yaml" | "yarn.lock"
    ) || low.ends_with(".min.js")
        || low.ends_with(".min.css")
        || low.ends_with(".min.mjs")
        || low.ends_with(".min.cjs")
        || low.ends_with(".map")
}

fn check_path_components_safe(rel: &Path) -> Result<(), String> {
    for comp in rel.components() {
        match comp {
            Component::ParentDir => {
                return Err("Path traversal ('..') is forbidden".to_string());
            }
            Component::Normal(os) => {
                let s = os.to_string_lossy();
                let low = s.to_ascii_lowercase();
                if low == "runs" || low == ".git" || is_sensitive_filename(&low) {
                    return Err(format!(
                        "Privacy Gate blocked sensitive path segment: {}",
                        s
                    ));
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// Resolves a path strictly inside `workspace_root` while enforcing Privacy Gate blocks.
pub fn resolve_workspace_path(
    workspace_root: &Path,
    raw_path: &str,
    allow_missing: bool,
) -> Result<PathBuf, String> {
    let clean = raw_path.trim();
    if clean.is_empty() {
        return Err("Path is required".to_string());
    }
    let root = fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let req = PathBuf::from(clean);
    let candidate = if req.is_absolute() {
        req
    } else {
        check_path_components_safe(&req)?;
        root.join(&req)
    };

    let canonical = if candidate.exists() {
        fs::canonicalize(&candidate)
            .map_err(|e| format!("Failed to resolve path '{}': {}", raw_path, e))?
    } else if allow_missing {
        // Walk up to the deepest existing ancestor to validate containment
        let mut tail: Vec<std::ffi::OsString> = Vec::new();
        let mut cur = candidate.as_path();
        while !cur.exists() {
            if let Some(name) = cur.file_name() {
                tail.push(name.to_os_string());
            } else {
                break;
            }
            match cur.parent() {
                Some(p) => cur = p,
                None => break,
            }
        }
        let base = fs::canonicalize(cur)
            .map_err(|e| format!("Invalid parent directory for '{}': {}", raw_path, e))?;
        let mut built = base;
        for seg in tail.into_iter().rev() {
            built.push(seg);
        }
        built
    } else {
        return Err(format!("Path not found: {}", raw_path));
    };

    if !canonical.starts_with(&root) {
        return Err(format!(
            "Workspace escape blocked: '{}' is outside workspace root",
            raw_path
        ));
    }
    let rel = canonical.strip_prefix(&root).unwrap_or(&canonical);
    check_path_components_safe(rel)?;
    Ok(canonical)
}

fn rel_display(workspace_root: &Path, target: &Path) -> String {
    let root = fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let rel = target.strip_prefix(&root).unwrap_or(target);
    norm_slash(rel)
}

/// Zero-dependency glob matcher supporting `*`, `?`, and `{a,b,c}` brace groups.
fn glob_match(pattern: &str, text: &str) -> bool {
    let pat_norm = pattern.replace('\\', "/");
    let txt_norm = text.replace('\\', "/");
    let (p, t) = if cfg!(windows) {
        (pat_norm.to_ascii_lowercase(), txt_norm.to_ascii_lowercase())
    } else {
        (pat_norm, txt_norm)
    };
    for expanded in expand_braces(&p) {
        if wildcard_match(expanded.as_bytes(), t.as_bytes()) {
            return true;
        }
        // Also allow filename-only patterns like "*.rs" to match nested paths
        if !expanded.contains('/') {
            if let Some(fname) = t.rsplit('/').next() {
                if wildcard_match(expanded.as_bytes(), fname.as_bytes()) {
                    return true;
                }
            }
        }
    }
    false
}

fn expand_braces(pat: &str) -> Vec<String> {
    if let Some(open) = pat.find('{') {
        if let Some(rel_close) = pat[open + 1..].find('}') {
            let close = open + 1 + rel_close;
            let prefix = &pat[..open];
            let suffix = &pat[close + 1..];
            let mut out = Vec::new();
            for alt in pat[open + 1..close].split(',') {
                let combined = format!("{}{}{}", prefix, alt.trim(), suffix);
                out.extend(expand_braces(&combined));
            }
            if !out.is_empty() {
                return out;
            }
        }
    }
    vec![pat.to_string()]
}

fn wildcard_match(pat: &[u8], txt: &[u8]) -> bool {
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_p, mut star_t) = (None, 0usize);
    while ti < txt.len() {
        if pi < pat.len() && (pat[pi] == b'?' || pat[pi] == txt[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < pat.len() && pat[pi] == b'*' {
            star_p = Some(pi);
            pi += 1;
            star_t = ti;
        } else if let Some(sp) = star_p {
            pi = sp + 1;
            star_t += 1;
            ti = star_t;
        } else {
            return false;
        }
    }
    while pi < pat.len() && pat[pi] == b'*' {
        pi += 1;
    }
    pi == pat.len()
}

fn walk_workspace_files(base: &Path, skip_search_noise: bool) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if base.is_file() {
        out.push(base.to_path_buf());
        return out;
    }
    let mut stack = vec![base.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
        entries.sort();
        for p in entries {
            let Some(name) = p.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if p.is_dir() {
                if !is_ignored_walk_dir(name) {
                    stack.push(p);
                }
            } else if p.is_file() {
                if is_sensitive_filename(name) {
                    continue;
                }
                if skip_search_noise && is_skipped_search_file(name) {
                    continue;
                }
                out.push(p);
                if out.len() >= MAX_WALK_FILES {
                    return out;
                }
            }
        }
    }
    out.sort();
    out
}

fn read_text_if_not_binary(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if meta.len() > MAX_SEARCH_FILE_BYTES {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    if bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF]) {
        return Some(crate::git::decode_text_bytes_with_encoding(&bytes, false).0);
    }
    let probe_len = bytes.len().min(512);
    if bytes[..probe_len].contains(&0) {
        return None;
    }
    Some(crate::git::decode_text_bytes_with_encoding(&bytes, false).0)
}

fn fold_head_tail(text: &str, max_chars: usize) -> String {
    let total = text.chars().count();
    if total <= max_chars {
        return text.to_string();
    }
    if max_chars < 120 {
        return text.chars().take(max_chars).collect();
    }
    let head_len = (max_chars * 60) / 100;
    let tail_len = max_chars.saturating_sub(head_len + 42);
    let head: String = text.chars().take(head_len).collect();
    let tail: String = text
        .chars()
        .rev()
        .take(tail_len)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    let omitted = total.saturating_sub(head_len + tail_len);
    format!("{}\n... [omitted {} chars] ...\n{}", head, omitted, tail)
}

fn clip_section(text: &str, max_chars: usize) -> String {
    let total = text.chars().count();
    if total <= max_chars {
        return text.to_string();
    }
    let take = max_chars.saturating_sub(36);
    let prefix: String = text.chars().take(take).collect();
    format!("{}\n... [truncated {} chars]", prefix, total - take)
}

fn run_single_search_query(root: &Path, q: &Value) -> String {
    let qtype = q
        .get("type")
        .and_then(|v| v.as_str())
        .unwrap_or("text")
        .trim()
        .to_ascii_lowercase();
    let pattern = q
        .get("pattern")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if pattern.is_empty() {
        return "[error] query pattern is empty".to_string();
    }
    let sub_path = q.get("path").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty());
    let file_glob = q.get("glob").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty());
    let case_sensitive = q
        .get("case_sensitive")
        .or_else(|| q.get("caseSensitive"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let output_mode = q
        .get("output_mode")
        .or_else(|| q.get("outputMode"))
        .and_then(|v| v.as_str())
        .unwrap_or("content")
        .trim()
        .to_ascii_lowercase();
    let max_results = q
        .get("max_results")
        .or_else(|| q.get("maxResults"))
        .and_then(|v| v.as_u64())
        .map(|n| (n as usize).clamp(1, 150))
        .unwrap_or(30);

    if qtype == "git" {
        return run_readonly_git_query(root, pattern);
    }

    let search_base = match sub_path {
        Some(p) => match resolve_workspace_path(root, p, false) {
            Ok(resolved) => resolved,
            Err(e) => return format!("[error] {}", e),
        },
        None => root.to_path_buf(),
    };

    if qtype == "glob" {
        let files = walk_workspace_files(&search_base, false);
        let mut matched: Vec<String> = Vec::new();
        for f in files {
            let rel = rel_display(root, &f);
            if glob_match(pattern, &rel) {
                matched.push(rel);
                if matched.len() >= max_results {
                    break;
                }
            }
        }
        if matched.is_empty() {
            return "(no files matched)".to_string();
        }
        return matched.join("\n");
    }

    let regex_res: Result<Regex, String> = if qtype == "regex" {
        RegexBuilder::new(pattern)
            .case_insensitive(!case_sensitive)
            .build()
            .map_err(|e| format!("Invalid regex '{}': {}", pattern, e))
    } else {
        RegexBuilder::new(&regex::escape(pattern))
            .case_insensitive(!case_sensitive)
            .build()
            .map_err(|e| format!("Invalid pattern '{}': {}", pattern, e))
    };
    let re = match regex_res {
        Ok(r) => r,
        Err(e) => return format!("[error] {}", e),
    };

    let skip_noise = sub_path.is_none() && file_glob.is_none();
    let files = walk_workspace_files(&search_base, skip_noise);
    let mut lines_out: Vec<String> = Vec::new();
    let mut total_hits = 0usize;

    for f in files {
        let rel = rel_display(root, &f);
        if let Some(g) = file_glob {
            if !glob_match(g, &rel) {
                continue;
            }
        }
        let Some(text) = read_text_if_not_binary(&f) else {
            continue;
        };
        let mut file_hits: Vec<(usize, String)> = Vec::new();
        for (idx, line) in text.lines().enumerate() {
            if re.is_match(line) {
                let trimmed = line.trim_end();
                let preview: String = if trimmed.chars().count() > 140 {
                    format!("{}…", trimmed.chars().take(139).collect::<String>())
                } else {
                    trimmed.to_string()
                };
                file_hits.push((idx + 1, preview));
            }
        }
        if file_hits.is_empty() {
            continue;
        }
        match output_mode.as_str() {
            "files_with_matches" => {
                lines_out.push(rel);
                total_hits += 1;
            }
            "count" => {
                lines_out.push(format!("{}: {}", rel, file_hits.len()));
                total_hits += 1;
            }
            _ => {
                lines_out.push(rel);
                for (ln, txt) in file_hits {
                    lines_out.push(format!("  {}: {}", ln, txt));
                    total_hits += 1;
                    if total_hits >= max_results {
                        break;
                    }
                }
            }
        }
        if total_hits >= max_results {
            lines_out.push(format!("... (capped at {} results)", max_results));
            break;
        }
    }

    if lines_out.is_empty() {
        "(no matches)".to_string()
    } else {
        lines_out.join("\n")
    }
}

fn run_readonly_git_query(root: &Path, raw_args: &str) -> String {
    const FORBIDDEN_CHARS: &[char] = &[';', '|', '&', '`', '$', '>', '<', '\n', '\r'];
    if raw_args.chars().any(|c| FORBIDDEN_CHARS.contains(&c)) {
        return "[error] Shell metacharacters are not allowed in git queries".to_string();
    }
    let tokens: Vec<&str> = raw_args.split_whitespace().collect();
    let Some(&sub) = tokens.first() else {
        return "[error] Empty git query".to_string();
    };
    const ALLOWED_SUBS: &[&str] = &[
        "status",
        "diff",
        "log",
        "branch",
        "show",
        "rev-parse",
        "ls-files",
        "grep",
    ];
    if !ALLOWED_SUBS.contains(&sub) {
        return format!(
            "[error] Only read-only git subcommands are allowed (got '{}')",
            sub
        );
    }
    if tokens.iter().any(|t| {
        matches!(
            *t,
            "-D" | "-d" | "-m" | "-M" | "-f" | "--force" | "--delete" | "--hard" | "--move"
        )
    }) {
        return "[error] Mutating git flags are forbidden in read-only git queries".to_string();
    }

    let mut cmd = std::process::Command::new("git");
    cmd.args(&tokens)
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    match cmd.output() {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            if out.status.success() {
                if stdout.is_empty() {
                    "(clean / empty output)".to_string()
                } else {
                    stdout
                }
            } else {
                format!(
                    "[git exit {}] {}",
                    out.status.code().unwrap_or(-1),
                    if stderr.is_empty() { stdout } else { stderr }
                )
            }
        }
        Err(e) => format!("[error] git failed: {}", e),
    }
}

pub async fn exec_batch_search(
    state: &Arc<Mutex<BatchToolState>>,
    gate: &PrivacyGate,
    args: &Value,
) -> Result<String, String> {
    let queries = args
        .get("queries")
        .and_then(|v| v.as_array())
        .cloned()
        .ok_or_else(|| "queries array is required".to_string())?;
    if queries.is_empty() {
        return Err("queries array must not be empty".to_string());
    }
    if queries.len() > 16 {
        return Err("At most 16 queries per orlo_batch_search call".to_string());
    }
    let max_chars = clamp_budget(args);
    let root = state.lock().await.workspace_root.clone();

    let mut handles = Vec::with_capacity(queries.len());
    for (idx, q) in queries.into_iter().enumerate() {
        let root_c = root.clone();
        let qtype = q
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("text")
            .to_string();
        let pat = q
            .get("pattern")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let handle = tokio::task::spawn_blocking(move || {
            let body = run_single_search_query(&root_c, &q);
            (idx + 1, qtype, pat, body)
        });
        handles.push(handle);
    }

    let per_query_budget = (max_chars / handles.len().max(1)).max(450);
    let mut sections = Vec::with_capacity(handles.len());
    for h in handles {
        let (num, qtype, pat, body) = h
            .await
            .map_err(|e| format!("Search worker failed: {}", e))?;
        let clipped = clip_section(&body, per_query_budget);
        sections.push(format!("## Q{} [{}] {}\n{}", num, qtype, pat, clipped));
    }
    let joined = sections.join("\n\n");
    Ok(gate.redact_with_limit(&joined, max_chars))
}

fn extract_symbol_outline(path: &Path, content: &str) -> String {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut out = Vec::new();
    for (idx, raw_line) in content.lines().enumerate() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with("//") || line.starts_with("/*") || line.starts_with('*') {
            continue;
        }
        let is_sym = match ext.as_str() {
            "rs" => {
                line.starts_with("pub fn ")
                    || line.starts_with("pub async fn ")
                    || line.starts_with("pub(crate) fn ")
                    || line.starts_with("pub(crate) async fn ")
                    || line.starts_with("fn ")
                    || line.starts_with("async fn ")
                    || line.starts_with("pub struct ")
                    || line.starts_with("struct ")
                    || line.starts_with("pub enum ")
                    || line.starts_with("enum ")
                    || line.starts_with("pub trait ")
                    || line.starts_with("impl ")
                    || line.starts_with("impl<")
                    || line.starts_with("pub mod ")
                    || line.starts_with("mod ")
            }
            "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" => {
                line.starts_with("export ")
                    || line.starts_with("function ")
                    || line.starts_with("async function ")
                    || line.starts_with("class ")
                    || line.starts_with("interface ")
                    || line.starts_with("type ")
                    || (line.starts_with("const ") && (line.contains("=>") || line.contains("= function")))
            }
            "py" => {
                line.starts_with("def ")
                    || line.starts_with("async def ")
                    || line.starts_with("class ")
            }
            "c" | "h" | "cpp" | "hpp" | "cc" => {
                line.starts_with("#define ")
                    || line.starts_with("typedef ")
                    || line.starts_with("struct ")
                    || line.starts_with("enum ")
                    || (!raw_line.starts_with(' ')
                        && !raw_line.starts_with('\t')
                        && !line.starts_with('#')
                        && line.contains('(')
                        && (line.ends_with('{') || line.ends_with(')') || line.ends_with(';')))
            }
            "md" | "markdown" => line.starts_with('#'),
            "css" => {
                !raw_line.starts_with(' ')
                    && !raw_line.starts_with('\t')
                    && (line.starts_with('.') || line.starts_with('#') || line.starts_with("@media"))
                    && line.ends_with('{')
            }
            _ => {
                line.starts_with("fn ")
                    || line.starts_with("def ")
                    || line.starts_with("class ")
                    || line.starts_with("function ")
                    || line.starts_with('#')
            }
        };
        if is_sym {
            let preview: String = if line.chars().count() > 110 {
                format!("{}…", line.chars().take(109).collect::<String>())
            } else {
                line.to_string()
            };
            out.push(format!("L{}: {}", idx + 1, preview));
            if out.len() >= 120 {
                out.push("... (outline capped at 120 symbols)".to_string());
                break;
            }
        }
    }
    if out.is_empty() {
        format!("(no structural symbols detected; total {} lines)", content.lines().count())
    } else {
        out.join("\n")
    }
}

pub async fn exec_batch_read(
    state: &Arc<Mutex<BatchToolState>>,
    gate: &PrivacyGate,
    args: &Value,
) -> Result<String, String> {
    let top_outline = args
        .get("outline")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let mut specs: Vec<(String, usize, Option<usize>, bool)> = Vec::new();

    if let Some(files) = args.get("files").and_then(|v| v.as_array()) {
        for item in files {
            if let Some(s) = item.as_str() {
                specs.push((s.to_string(), 1, None, top_outline));
            } else if let Some(obj) = item.as_object() {
                let p = obj
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let start = obj
                    .get("start_line")
                    .or_else(|| obj.get("startLine"))
                    .and_then(|v| v.as_u64())
                    .map(|n| n.max(1) as usize)
                    .unwrap_or(1);
                let end = obj
                    .get("end_line")
                    .or_else(|| obj.get("endLine"))
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize);
                let outline = obj
                    .get("outline")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(top_outline);
                specs.push((p, start, end, outline));
            }
        }
    } else if let Some(paths) = args.get("paths").and_then(|v| v.as_array()) {
        for p in paths {
            if let Some(s) = p.as_str() {
                specs.push((s.to_string(), 1, None, top_outline));
            }
        }
    }

    if specs.is_empty() {
        return Err("files (or paths) array is required and must not be empty".to_string());
    }
    if specs.len() > 20 {
        return Err("At most 20 files per orlo_batch_read call".to_string());
    }

    let max_chars = clamp_budget(args);
    let per_file_budget = (max_chars / specs.len().max(1)).max(400);
    let mut st = state.lock().await;
    st.seq = st.seq.saturating_add(1);
    let cur_seq = st.seq;
    let root = st.workspace_root.clone();

    let mut sections: Vec<String> = Vec::with_capacity(specs.len());
    for (raw_path, start_line, end_line, outline) in specs {
        let target = match resolve_workspace_path(&root, &raw_path, false) {
            Ok(p) => p,
            Err(e) => {
                sections.push(format!("=== {} ===\n[error] {}", raw_path, e));
                continue;
            }
        };
        let rel = rel_display(&root, &target);
        let meta_fp = fs::metadata(&target).ok().and_then(|m| {
            let mtime_ns = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())?;
            Some((mtime_ns, m.len()))
        });

        let range_label = if outline {
            "outline".to_string()
        } else {
            match (start_line, end_line) {
                (1, None) => "full".to_string(),
                (s, Some(e)) => format!("L{}-L{}", s, e),
                (s, None) => format!("L{}+", s),
            }
        };

        let cache_key = (target.clone(), start_line, end_line, outline);
        if let Some((mtime_ns, byte_len)) = meta_fp {
            if let Some(entry) = st.read_cache.get_mut(&cache_key) {
                if entry.mtime_ns == mtime_ns
                    && entry.byte_len == byte_len
                    && cur_seq.saturating_sub(entry.seq) <= READ_DEDUP_SEQ_WINDOW
                {
                    entry.hit_count = entry.hit_count.saturating_add(1);
                    sections.push(format!(
                        "=== {} ({}) ===\n[未变更跳过重传：共 {} 行 / {} 字节，mtime 未变，第 {} 次命中去重缓存，请直接沿用上文内容]",
                        rel, range_label, entry.total_lines, entry.byte_len, entry.hit_count
                    ));
                    continue;
                }
            }
        }

        let content = match fs::read(&target) {
            Ok(bytes) => crate::git::decode_text_bytes_with_encoding(&bytes, false).0,
            Err(e) => {
                sections.push(format!("=== {} ===\n[error] Failed to read: {}", rel, e));
                continue;
            }
        };
        let all_lines: Vec<&str> = content.lines().collect();
        let total_lines = all_lines.len();

        let body = if outline {
            extract_symbol_outline(&target, &content)
        } else {
            let s_idx = start_line.saturating_sub(1);
            let e_idx = end_line
                .map(|e| e.min(total_lines))
                .unwrap_or(total_lines);
            if s_idx >= total_lines {
                format!("(start_line {} exceeds total {} lines)", start_line, total_lines)
            } else {
                let mut numbered = Vec::with_capacity(e_idx.saturating_sub(s_idx));
                for (offset, ln_txt) in all_lines[s_idx..e_idx].iter().enumerate() {
                    numbered.push(format!("{}: {}", s_idx + offset + 1, ln_txt));
                }
                numbered.join("\n")
            }
        };

        if let Some((mtime_ns, byte_len)) = meta_fp {
            if body.len() >= READ_DEDUP_MIN_BYTES {
                if st.read_cache.len() >= READ_DEDUP_MAX_ENTRIES {
                    st.read_cache.clear();
                }
                st.read_cache.insert(
                    cache_key,
                    CachedReadEntry {
                        mtime_ns,
                        byte_len,
                        total_lines,
                        seq: cur_seq,
                        hit_count: 0,
                    },
                );
            }
        }

        let clipped = clip_section(&body, per_file_budget);
        sections.push(format!(
            "=== {} ({}, {} lines) ===\n{}",
            rel, range_label, total_lines, clipped
        ));
    }

    let joined = sections.join("\n\n");
    Ok(gate.redact_with_limit(&joined, max_chars))
}

struct PlannedWrite {
    canonical: PathBuf,
    rel: String,
    new_content: String,
    summary: String,
}

fn apply_hunks_to_text(
    rel: &str,
    original: &str,
    hunks: &[Value],
) -> Result<(String, usize, isize), String> {
    let uses_crlf = original.contains("\r\n");
    let mut current = original.to_string();
    let mut total_matches = 0usize;

    for (idx, h) in hunks.iter().enumerate() {
        let raw_target = h
            .get("target")
            .and_then(|v| v.as_str())
            .ok_or_else(|| format!("{}: hunk #{} missing 'target'", rel, idx + 1))?;
        let raw_repl = h
            .get("replacement")
            .and_then(|v| v.as_str())
            .ok_or_else(|| format!("{}: hunk #{} missing 'replacement'", rel, idx + 1))?;
        let replace_all = h
            .get("replace_all")
            .or_else(|| h.get("replaceAll"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if raw_target.is_empty() {
            return Err(format!("{}: hunk #{} target cannot be empty", rel, idx + 1));
        }

        let (eff_target, eff_repl) = if current.contains(raw_target) {
            (raw_target.to_string(), raw_repl.to_string())
        } else if uses_crlf && !raw_target.contains("\r\n") {
            let crlf_t = raw_target.replace('\n', "\r\n");
            if current.contains(&crlf_t) {
                (crlf_t, raw_repl.replace("\r\n", "\n").replace('\n', "\r\n"))
            } else {
                return Err(format!(
                    "{}: hunk #{} target not found",
                    rel,
                    idx + 1
                ));
            }
        } else {
            return Err(format!("{}: hunk #{} target not found", rel, idx + 1));
        };

        let count = current.matches(&eff_target).count();
        if count == 0 {
            return Err(format!("{}: hunk #{} target not found", rel, idx + 1));
        }
        if count > 1 && !replace_all {
            return Err(format!(
                "{}: hunk #{} matched {} times (add surrounding context or set replace_all=true)",
                rel,
                idx + 1,
                count
            ));
        }
        if replace_all {
            current = current.replace(&eff_target, &eff_repl);
            total_matches += count;
        } else {
            current = current.replacen(&eff_target, &eff_repl, 1);
            total_matches += 1;
        }
    }

    let delta_lines = current.lines().count() as isize - original.lines().count() as isize;
    Ok((current, total_matches, delta_lines))
}

pub async fn exec_batch_edit(
    state: &Arc<Mutex<BatchToolState>>,
    gate: &PrivacyGate,
    args: &Value,
) -> Result<String, String> {
    let edits = args
        .get("edits")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "edits array is required".to_string())?;
    if edits.is_empty() {
        return Err("edits array must not be empty".to_string());
    }
    if edits.len() > 30 {
        return Err("At most 30 files per orlo_batch_edit call".to_string());
    }
    let dry_run = args
        .get("dry_run")
        .or_else(|| args.get("dryRun"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let (root, read_only) = {
        let st = state.lock().await;
        (st.workspace_root.clone(), st.read_only)
    };
    if read_only && !dry_run {
        return Err("orlo_batch_edit is disabled in read-only triage mode".to_string());
    }

    // Phase 1: Validate every file and hunk completely in memory before any disk write
    let mut planned: Vec<PlannedWrite> = Vec::with_capacity(edits.len());
    let mut seen_paths: Vec<PathBuf> = Vec::new();
    let mut errors: Vec<String> = Vec::new();

    for item in edits {
        let raw_path = item
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let create_content = item.get("create").and_then(|v| v.as_str());
        let hunks = item.get("hunks").and_then(|v| v.as_array());
        let overwrite = item
            .get("overwrite")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        if create_content.is_some() && hunks.is_some() {
            errors.push(format!("{}: cannot specify both 'create' and 'hunks'", raw_path));
            continue;
        }
        if create_content.is_none() && hunks.is_none() {
            errors.push(format!("{}: must specify either 'hunks' or 'create'", raw_path));
            continue;
        }

        let target = match resolve_workspace_path(&root, raw_path, create_content.is_some()) {
            Ok(p) => p,
            Err(e) => {
                errors.push(format!("{}: {}", raw_path, e));
                continue;
            }
        };
        if seen_paths.contains(&target) {
            errors.push(format!(
                "{}: duplicate file entry in same batch (combine hunks into one entry)",
                raw_path
            ));
            continue;
        }
        seen_paths.push(target.clone());
        let rel = rel_display(&root, &target);

        if let Some(content) = create_content {
            if target.exists() && !overwrite {
                errors.push(format!(
                    "{}: file already exists (set overwrite=true or use hunks)",
                    rel
                ));
                continue;
            }
            let action = if target.exists() { "overwrote" } else { "created" };
            planned.push(PlannedWrite {
                canonical: target,
                rel: rel.clone(),
                new_content: content.to_string(),
                summary: format!("- {}: {} ({} lines)", rel, action, content.lines().count()),
            });
        } else if let Some(hunk_arr) = hunks {
            if hunk_arr.is_empty() {
                errors.push(format!("{}: hunks array must not be empty", rel));
                continue;
            }
            let original = match fs::read_to_string(&target) {
                Ok(c) => c,
                Err(e) => {
                    errors.push(format!("{}: failed to read file: {}", rel, e));
                    continue;
                }
            };
            match apply_hunks_to_text(&rel, &original, hunk_arr) {
                Ok((new_content, matches, delta)) => {
                    let sign = if delta >= 0 { "+" } else { "" };
                    planned.push(PlannedWrite {
                        canonical: target,
                        rel: rel.clone(),
                        new_content,
                        summary: format!(
                            "- {}: updated ({} matches, {}{} lines)",
                            rel, matches, sign, delta
                        ),
                    });
                }
                Err(e) => errors.push(e),
            }
        }
    }

    if !errors.is_empty() {
        return Err(format!(
            "Atomic batch edit aborted (0 files written):\n- {}",
            errors.join("\n- ")
        ));
    }

    if dry_run {
        let mut out = vec![format!("Dry-run valid for {} file(s):", planned.len())];
        for p in &planned {
            out.push(p.summary.clone());
        }
        return Ok(gate.redact_with_limit(&out.join("\n"), DEFAULT_MAX_CHARS));
    }

    // Phase 2: Write validated files and invalidate read cache
    let mut written_lines = vec![format!("Applied edits to {} file(s):", planned.len())];
    let mut st = state.lock().await;
    for p in planned {
        if let Some(parent) = p.canonical.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create parent dir for {}: {}", p.rel, e))?;
        }
        fs::write(&p.canonical, &p.new_content)
            .map_err(|e| format!("Failed to write {}: {}", p.rel, e))?;
        st.invalidate_path(&p.canonical);
        written_lines.push(p.summary);
    }

    Ok(gate.redact_with_limit(&written_lines.join("\n"), DEFAULT_MAX_CHARS))
}

struct CheckResult {
    idx: usize,
    name: String,
    command: String,
    exit_code: Option<i32>,
    timed_out: bool,
    elapsed_ms: u128,
    combined: String,
}

async fn run_one_check(
    idx: usize,
    name: String,
    command: String,
    cwd: PathBuf,
    timeout_sec: u64,
) -> CheckResult {
    let t0 = Instant::now();
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("powershell");
        c.args(["-NoProfile", "-Command", &command]);
        c
    } else {
        let mut c = Command::new("sh");
        c.args(["-c", &command]);
        c
    };
    cmd.current_dir(&cwd)
        .env("CI", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let child = match cmd.spawn() {
        Ok(ch) => ch,
        Err(e) => {
            return CheckResult {
                idx,
                name,
                command,
                exit_code: Some(-1),
                timed_out: false,
                elapsed_ms: t0.elapsed().as_millis(),
                combined: format!("Spawn failed: {}", e),
            };
        }
    };

    match tokio::time::timeout(Duration::from_secs(timeout_sec), child.wait_with_output()).await {
        Ok(Ok(output)) => {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            let mut combined = String::new();
            if !stdout.trim().is_empty() {
                combined.push_str(stdout.trim_end());
            }
            if !stderr.trim().is_empty() {
                if !combined.is_empty() {
                    combined.push('\n');
                }
                combined.push_str(stderr.trim_end());
            }
            CheckResult {
                idx,
                name,
                command,
                exit_code: output.status.code(),
                timed_out: false,
                elapsed_ms: t0.elapsed().as_millis(),
                combined,
            }
        }
        Ok(Err(e)) => CheckResult {
            idx,
            name,
            command,
            exit_code: Some(-1),
            timed_out: false,
            elapsed_ms: t0.elapsed().as_millis(),
            combined: format!("Wait failed: {}", e),
        },
        Err(_) => CheckResult {
            idx,
            name,
            command,
            exit_code: None,
            timed_out: true,
            elapsed_ms: t0.elapsed().as_millis(),
            combined: format!("Timed out after {}s", timeout_sec),
        },
    }
}

pub async fn exec_run_checks(
    state: &Arc<Mutex<BatchToolState>>,
    gate: &PrivacyGate,
    args: &Value,
) -> Result<String, String> {
    let commands = args
        .get("commands")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "commands array is required".to_string())?;
    if commands.is_empty() {
        return Err("commands array must not be empty".to_string());
    }
    if commands.len() > 8 {
        return Err("At most 8 commands per orlo_run_checks call".to_string());
    }
    let output_mode = args
        .get("output_mode")
        .or_else(|| args.get("outputMode"))
        .and_then(|v| v.as_str())
        .unwrap_or("compact")
        .trim()
        .to_ascii_lowercase();
    let max_chars = clamp_budget(args);
    let (root, read_only) = {
        let st = state.lock().await;
        (st.workspace_root.clone(), st.read_only)
    };
    if read_only {
        return Err("orlo_run_checks is disabled in read-only triage mode".to_string());
    }

    let mut specs = Vec::with_capacity(commands.len());
    for (idx, item) in commands.iter().enumerate() {
        let cmd_str = item
            .get("command")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if cmd_str.is_empty() {
            return Err(format!("commands[{}] command is empty", idx));
        }
        let name = item
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("cmd-{}", idx + 1));
        let sub_cwd = match item
            .get("cwd")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(c) => resolve_workspace_path(&root, c, false)?,
            None => root.clone(),
        };
        let timeout_sec = item
            .get("timeout_sec")
            .or_else(|| item.get("timeoutSec"))
            .and_then(|v| v.as_u64())
            .unwrap_or(60)
            .clamp(5, 120);
        specs.push((idx, name, cmd_str, sub_cwd, timeout_sec));
    }

    let wall_t0 = Instant::now();
    let sem = Arc::new(Semaphore::new(4));
    let mut handles = Vec::with_capacity(specs.len());
    for (idx, name, cmd_str, cwd, timeout_sec) in specs {
        let sem_c = Arc::clone(&sem);
        handles.push(tokio::spawn(async move {
            let _permit = sem_c.acquire().await;
            run_one_check(idx, name, cmd_str, cwd, timeout_sec).await
        }));
    }

    let mut results = Vec::with_capacity(handles.len());
    for h in handles {
        results.push(
            h.await
                .map_err(|e| format!("Check task panicked: {}", e))?,
        );
    }
    results.sort_by_key(|r| r.idx);

    let passed = results
        .iter()
        .filter(|r| !r.timed_out && r.exit_code == Some(0))
        .count();
    let failed = results.len() - passed;

    let mut out_parts = vec![format!(
        "Checks: {}/{} passed, {} failed (wall: {}ms)",
        passed,
        results.len(),
        failed,
        wall_t0.elapsed().as_millis()
    )];

    let per_fail_budget = if failed > 0 {
        (max_chars.saturating_sub(300) / failed).max(800)
    } else {
        (max_chars.saturating_sub(300) / results.len().max(1)).max(400)
    };

    for r in results {
        let ok = !r.timed_out && r.exit_code == Some(0);
        if ok && output_mode != "full" {
            let summary_line = r
                .combined
                .lines()
                .rev()
                .find(|l| !l.trim().is_empty())
                .map(|l| {
                    let t = l.trim();
                    if t.chars().count() > 140 {
                        format!("{}…", t.chars().take(139).collect::<String>())
                    } else {
                        t.to_string()
                    }
                })
                .unwrap_or_else(|| "ok".to_string());
            out_parts.push(format!(
                "- [PASS {}ms] {} (`{}`): {}",
                r.elapsed_ms, r.name, r.command, summary_line
            ));
        } else {
            let tag = if r.timed_out {
                "TIMEOUT".to_string()
            } else if ok {
                "PASS".to_string()
            } else {
                format!("FAIL exit={}", r.exit_code.unwrap_or(-1))
            };
            let folded = fold_head_tail(&r.combined, per_fail_budget);
            out_parts.push(format!(
                "\n## [{} {}ms] {}\n$ {}\n{}",
                tag, r.elapsed_ms, r.name, r.command, folded
            ));
        }
    }

    Ok(gate.redact_with_limit(&out_parts.join("\n"), max_chars))
}

const CODE_MODE_DEFAULT_MAX_CHARS: usize = 4_000;
const CODE_MODE_MAX_SCRIPT_BYTES: usize = 32 * 1024;

fn code_touches_sensitive_target(code: &str) -> Option<&'static str> {
    let low = code.to_ascii_lowercase();
    for needle in [
        "runtime.db",
        "memory.db",
        "local.overrides.json",
        ".env.local",
        "id_rsa",
    ] {
        if low.contains(needle) {
            return Some(needle);
        }
    }
    if crate::supervisor::has_disallowed_runs_reference(code) {
        return Some("runs/");
    }
    None
}

/// Controlled Sandbox Script / Code Mode (`orlo_code_exec`):
/// executes a short script inside a disposable temp directory with scrubbed secret env vars,
/// hard timeout, sensitive-target pre-scan, and automatic large-output offloading to
/// `runs/_code_outputs/` so megabytes of raw logs never pollute the agent context window.
pub async fn exec_code_mode(
    state: &Arc<Mutex<BatchToolState>>,
    gate: &PrivacyGate,
    data_dir: &Path,
    args: &Value,
) -> Result<String, String> {
    let code = args
        .get("code")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if code.is_empty() {
        return Err("code is required for orlo_code_exec".to_string());
    }
    if code.len() > CODE_MODE_MAX_SCRIPT_BYTES {
        return Err(format!(
            "Script exceeds maximum size ({} bytes > {} bytes)",
            code.len(),
            CODE_MODE_MAX_SCRIPT_BYTES
        ));
    }
    if let Some(hit) = code_touches_sensitive_target(code) {
        return Err(format!(
            "PrivacyGate blocked orlo_code_exec script referencing sensitive target '{}'",
            hit
        ));
    }

    let (workspace_root, read_only) = {
        let st = state.lock().await;
        (st.workspace_root.clone(), st.read_only)
    };
    if read_only {
        return Err("orlo_code_exec is disabled in read-only triage mode".to_string());
    }

    let default_lang = if cfg!(windows) { "powershell" } else { "sh" };
    let lang = args
        .get("language")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default_lang.to_string());

    let timeout_sec = args
        .get("timeout_sec")
        .or_else(|| args.get("timeoutSec"))
        .and_then(|v| v.as_u64())
        .unwrap_or(20)
        .clamp(2, 60);
    let max_chars = args
        .get("max_chars")
        .or_else(|| args.get("maxChars"))
        .and_then(|v| v.as_u64())
        .map(|n| (n as usize).clamp(500, HARD_MAX_CHARS))
        .unwrap_or(CODE_MODE_DEFAULT_MAX_CHARS);
    let label = args
        .get("label")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("code_exec");

    let run_tag = uuid::Uuid::new_v4().simple().to_string()[..10].to_string();
    let sandbox_dir = std::env::temp_dir().join(format!("ade_codemode_{}", run_tag));
    fs::create_dir_all(&sandbox_dir)
        .map_err(|e| format!("Failed to create code-mode sandbox dir: {}", e))?;

    struct SandboxCleanup(PathBuf);
    impl Drop for SandboxCleanup {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let _cleanup = SandboxCleanup(sandbox_dir.clone());

    let (ext, program, prog_args): (&str, &str, Vec<String>) = match lang.as_str() {
        "powershell" | "pwsh" | "ps1" => {
            let script_path = sandbox_dir.join("script.ps1");
            fs::write(&script_path, code).map_err(|e| format!("Write script failed: {}", e))?;
            (
                "ps1",
                "powershell",
                vec![
                    "-NoProfile".to_string(),
                    "-ExecutionPolicy".to_string(),
                    "Bypass".to_string(),
                    "-File".to_string(),
                    script_path.to_string_lossy().to_string(),
                ],
            )
        }
        "sh" | "bash" => {
            let script_path = sandbox_dir.join("script.sh");
            fs::write(&script_path, code).map_err(|e| format!("Write script failed: {}", e))?;
            ("sh", "sh", vec![script_path.to_string_lossy().to_string()])
        }
        "python" | "py" => {
            let script_path = sandbox_dir.join("script.py");
            fs::write(&script_path, code).map_err(|e| format!("Write script failed: {}", e))?;
            let py = if cfg!(windows) { "python" } else { "python3" };
            (
                "py",
                py,
                vec!["-I".to_string(), script_path.to_string_lossy().to_string()],
            )
        }
        "node" | "js" | "javascript" => {
            let script_path = sandbox_dir.join("script.mjs");
            fs::write(&script_path, code).map_err(|e| format!("Write script failed: {}", e))?;
            ("mjs", "node", vec![script_path.to_string_lossy().to_string()])
        }
        other => {
            return Err(format!(
                "Unsupported orlo_code_exec language '{}'; allowed: powershell, sh, python, node",
                other
            ));
        }
    };
    let _ = ext;

    let extra_env = vec![
        ("CI", "1".to_string()),
        ("ORLO_SANDBOX_MODE", "code_mode".to_string()),
        ("ORLO_WORKSPACE_CWD", norm_slash(&workspace_root)),
    ];
    let exec_res = crate::process_guard::run_sandboxed_command(
        program,
        &prog_args,
        &sandbox_dir,
        &extra_env,
        timeout_sec,
        512,
    )
    .await
    .map_err(|e| format!("orlo_code_exec sandbox failed: {}", e))?;

    let elapsed_ms = exec_res.duration_ms as u128;
    let mut raw_combined = String::new();
    if !exec_res.stdout.trim().is_empty() {
        raw_combined.push_str(exec_res.stdout.trim_end());
    }
    if !exec_res.stderr.trim().is_empty() {
        if !raw_combined.is_empty() {
            raw_combined.push_str("\n--- stderr ---\n");
        }
        raw_combined.push_str(exec_res.stderr.trim_end());
    }
    let exit_code = exec_res.exit_code;
    let timed_out = exec_res.timed_out;
    let sandbox_level = exec_res.sandbox_level;
    // Redact secrets/PII via PrivacyGate WITHOUT premature 1200-char clamping so
    // large outputs (> max_chars) offload completely to `runs/_code_outputs/`.
    let sanitized = gate.redact_with_limit(&raw_combined, 256_000);
    let total_chars = sanitized.chars().count();
    let status_tag = if timed_out {
        "TIMEOUT".to_string()
    } else if exit_code == Some(0) {
        "PASS".to_string()
    } else {
        format!("FAIL exit={}", exit_code.unwrap_or(-1))
    };

    // Automatic large-output offloading to `runs/_code_outputs/` so context stays compact
    let offloaded_path = if total_chars > max_chars {
        let out_dir = data_dir.join("runs").join("_code_outputs");
        let _ = fs::create_dir_all(&out_dir);
        let fname = format!("code_{}.txt", run_tag);
        let dest = out_dir.join(&fname);
        if fs::write(&dest, &sanitized).is_ok() {
            Some(format!("runs/_code_outputs/{}", fname))
        } else {
            None
        }
    } else {
        None
    };

    let body = if total_chars > max_chars {
        fold_head_tail(&sanitized, max_chars.saturating_sub(260).max(400))
    } else if sanitized.is_empty() {
        "(no output)".to_string()
    } else {
        sanitized
    };

    let mut header = format!(
        "[orlo_code_exec {} · {} · {} · {} · {}ms · {} chars]",
        status_tag, label, lang, sandbox_level, elapsed_ms, total_chars
    );
    if let Some(ref handle) = offloaded_path {
        header.push_str(&format!(
            "\nFull output offloaded: {} (showing folded preview <= {} chars)",
            handle, max_chars
        ));
    }

    Ok(format!("{}\n{}", header, body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn make_temp_ws() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ade_batch_tools_{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::create_dir_all(dir.join("runs")).unwrap();
        fs::write(dir.join("runs").join("runtime.db"), "SECRET_DB").unwrap();
        fs::write(dir.join(".env"), "API_KEY=super_secret_token_9999\n").unwrap();
        let big_rs = (1..=30)
            .map(|i| format!("pub fn func_{:02}() -> u32 {{ {} }} // marker_alpha", i, i))
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(dir.join("src").join("lib.rs"), &big_rs).unwrap();
        fs::write(
            dir.join("src").join("helper.c"),
            "#define CFG_BAUD 115200\nint calc_sum(int a, int b) {\n  return a + b;\n}\n",
        )
        .unwrap();
        dir
    }

    #[tokio::test]
    async fn batch_search_read_dedup_edit_and_privacy_sandbox() {
        let ws = make_temp_ws();
        let state = Arc::new(Mutex::new(BatchToolState::new(ws.clone())));
        let gate = PrivacyGate::from_data_dir(&ws);

        // 1. orlo_batch_search: parallel text + glob + ignores runs/ & .env
        let search_out = exec_batch_search(
            &state,
            &gate,
            &json!({
                "queries": [
                    { "type": "text", "pattern": "CFG_BAUD" },
                    { "type": "text", "pattern": "SECRET_DB" },
                    { "type": "glob", "pattern": "*.{rs,c}" }
                ]
            }),
        )
        .await
        .unwrap();
        assert!(search_out.contains("CFG_BAUD"), "search_out:\n{}", search_out);
        assert!(
            search_out.contains("## Q2 [text] SECRET_DB\n(no matches)")
                && !search_out.contains("runtime.db"),
            "runs/ leaked:\n{}",
            search_out
        );
        assert!(search_out.contains("src/lib.rs") && search_out.contains("src/helper.c"));

        // 2. orlo_batch_read: outline + full read + 2nd read dedup hit + privacy block
        let r1 = exec_batch_read(
            &state,
            &gate,
            &json!({
                "files": [
                    { "path": "src/lib.rs" },
                    { "path": "src/helper.c", "outline": true },
                    { "path": "runs/runtime.db" },
                    { "path": ".env" }
                ]
            }),
        )
        .await
        .unwrap();
        assert!(r1.contains("pub fn func_01()"), "r1:\n{}", r1);
        assert!(r1.contains("L1: #define CFG_BAUD 115200"), "outline:\n{}", r1);
        assert!(r1.contains("Privacy Gate blocked"), "runs/.env must be blocked:\n{}", r1);
        assert!(!r1.contains("SECRET_DB") && !r1.contains("super_secret_token"));

        let r2 = exec_batch_read(
            &state,
            &gate,
            &json!({ "files": [{ "path": "src/lib.rs" }] }),
        )
        .await
        .unwrap();
        assert!(
            r2.contains("未变更跳过重传") && r2.contains("第 1 次命中去重缓存"),
            "Expected dedup hit on 2nd read, got:\n{}",
            r2
        );

        // 3. orlo_batch_edit: atomic validation rejects whole batch if any hunk fails
        let bad_edit = exec_batch_edit(
            &state,
            &gate,
            &json!({
                "edits": [
                    { "path": "src/helper.c", "hunks": [{ "target": "115200", "replacement": "921600" }] },
                    { "path": "src/lib.rs", "hunks": [{ "target": "NON_EXISTENT_SYMBOL", "replacement": "x" }] }
                ]
            }),
        )
        .await;
        assert!(bad_edit.is_err());
        // helper.c MUST remain untouched because batch edit is atomic
        assert!(fs::read_to_string(ws.join("src").join("helper.c"))
            .unwrap()
            .contains("115200"));

        // Valid multi-file batch edit writes both and invalidates read_cache for src/lib.rs
        let ok_edit = exec_batch_edit(
            &state,
            &gate,
            &json!({
                "edits": [
                    { "path": "src/helper.c", "hunks": [{ "target": "115200", "replacement": "921600" }] },
                    { "path": "src/lib.rs", "hunks": [{ "target": "func_01", "replacement": "func_01_edited" }] }
                ]
            }),
        )
        .await
        .unwrap();
        assert!(ok_edit.contains("Applied edits to 2 file(s)"), "ok_edit:\n{}", ok_edit);

        let r3 = exec_batch_read(
            &state,
            &gate,
            &json!({ "files": [{ "path": "src/lib.rs" }] }),
        )
        .await
        .unwrap();

        // GBK header search + read works seamlessly without mojibake
        fs::write(
            ws.join("src").join("legacy.h"),
            b"#define CFG_DEMO 1 // \xD6\xD0\xCE\xC4\xBA\xEA\r\n",
        )
        .unwrap();
        let gbk_search = exec_batch_search(
            &state,
            &gate,
            &json!({ "queries": [{ "type": "text", "pattern": "中文宏" }] }),
        )
        .await
        .unwrap();
        assert!(gbk_search.contains("legacy.h"), "gbk_search:\n{}", gbk_search);
        assert!(gbk_search.contains("中文宏"));
        let gbk_read = exec_batch_read(
            &state,
            &gate,
            &json!({ "files": [{ "path": "src/legacy.h" }] }),
        )
        .await
        .unwrap();
        assert!(gbk_read.contains("中文宏"), "gbk_read:\n{}", gbk_read);
        assert!(
            r3.contains("func_01_edited") && !r3.contains("未变更跳过重传"),
            "Expected cache invalidation after edit, got:\n{}",
            r3
        );

        // 4. orlo_run_checks: concurrent pass (compact 1-line) + fail (head/tail folded)
        let checks = exec_run_checks(
            &state,
            &gate,
            &json!({
                "commands": [
                    { "name": "ok-echo", "command": "echo PASS_LINE_OK" },
                    { "name": "fail-cmd", "command": "echo ROOT_CAUSE_FAIL; exit 1" }
                ],
                "output_mode": "compact"
            }),
        )
        .await
        .unwrap();
        assert!(checks.contains("1/2 passed, 1 failed"), "checks:\n{}", checks);
        assert!(checks.contains("[PASS"), "checks:\n{}", checks);
        assert!(checks.contains("PASS_LINE_OK"), "checks:\n{}", checks);
        assert!(checks.contains("[FAIL exit=1"), "checks:\n{}", checks);
        assert!(checks.contains("ROOT_CAUSE_FAIL"), "checks:\n{}", checks);

        let _ = fs::remove_dir_all(&ws);
    }

    #[tokio::test]
    async fn code_mode_executes_sandboxed_scrubs_secrets_blocks_sensitive_and_offloads_large_output() {
        let ws = make_temp_ws();
        let state = Arc::new(Mutex::new(BatchToolState::new(ws.clone())));
        let gate = PrivacyGate::from_data_dir(&ws);

        // 1. Sensitive target literal is deterministically blocked before spawning
        let blocked = exec_code_mode(
            &state,
            &gate,
            &ws,
            &json!({ "language": "powershell", "code": "Get-Content runs/runtime.db" }),
        )
        .await;
        assert!(blocked.is_err());
        assert!(blocked.unwrap_err().contains("PrivacyGate blocked"));

        // 1b. Worktree-aware sensitive target scanner: allows clean runs/worktrees/, blocks traversal & non-worktree runs/
        assert_eq!(
            code_touches_sensitive_target("open('runs/worktrees/demo/a/src/lib.rs').read()"),
            None
        );
        assert_eq!(
            code_touches_sensitive_target(
                r#"Get-Content "C:\Users\hu\AppData\Local\Orlo\runs\worktrees\demo\feat-1\src\lib.rs""#
            ),
            None
        );
        assert!(code_touches_sensitive_target("Get-Content runs/runtime.db").is_some());
        assert!(code_touches_sensitive_target("Get-Content runs/logs/a.log").is_some());
        assert!(code_touches_sensitive_target("open('runs/worktrees/../memory.db')").is_some());
        assert!(
            code_touches_sensitive_target("open('runs/worktrees/demo/../../privacy_audit.json')")
                .is_some()
        );
        assert!(
            code_touches_sensitive_target(
                r#"Get-Content "C:\Users\hu\AppData\Local\Orlo\runs\worktrees\my proj\..\..\logs\a.log""#
            )
            .is_some()
        );
        assert!(code_touches_sensitive_target("open('runs/worktrees/demo/a/runs/secret.txt')").is_some());
        assert!(code_touches_sensitive_target("open('runs/worktrees_evil/secret.txt')").is_some());
        assert!(code_touches_sensitive_target(r#"cat runs/worktrees/a/".."/logs/x"#).is_some());
        assert!(code_touches_sensitive_target(r#"cat "runs/worktrees/a"/../logs/x"#).is_some());
        assert!(code_touches_sensitive_target("open('registry/local.overrides.json')").is_some());

        // 2. Large output (> default 4000 max_chars) is automatically offloaded even when PrivacyGate.max_string_chars == 1200
        let script = if cfg!(windows) {
            "1..220 | ForEach-Object { Write-Output ('LINE_' + $_ + '_PAYLOAD_ABCDEFGHJKLMNPQRST') }"
        } else {
            "for i in $(seq 1 220); do echo \"LINE_${i}_PAYLOAD_ABCDEFGHJKLMNPQRST\"; done"
        };
        let lang = if cfg!(windows) { "powershell" } else { "sh" };
        let res = exec_code_mode(
            &state,
            &gate,
            &ws,
            &json!({ "language": lang, "code": script, "max_chars": 4000, "label": "big_log_test" }),
        )
        .await
        .unwrap();
        assert!(res.contains("[orlo_code_exec PASS"), "got: {}", res);
        assert!(res.contains("Full output offloaded: runs/_code_outputs/code_"), "got: {}", res);
        assert!(res.chars().count() <= 4_300);

        let _ = fs::remove_dir_all(&ws);
    }
}
