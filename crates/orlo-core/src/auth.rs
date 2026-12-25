//! Unified CLI/ACP authentication status probe and interactive login launcher (R1).
//!
//! - In normal runtime, probes registered ACP/CLI providers concurrently with bounded
//!   timeouts (`<= 2500ms`), checks non-secret credential presence / env hints, and
//!   launches a detached interactive terminal using strictly static validated commands.
//! - In `--test-mode` (`.orlo-test-mode` marker in `data_dir`) or for `mock-acp`,
//!   returns deterministic mock status backed by `<data_dir>/.state/mock_auth.json`
//!   without ever touching user host credentials or popping OS windows.

use crate::acp::{self, ResolvedAcpProvider};
use crate::paths::{norm_slash, user_home_dir};
use crate::privacy::PrivacyGate;
use crate::settings::{augmented_search_dirs, find_executable_in_dirs, load_env_overrides};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::process::Command;
use tokio::task::JoinSet;

const PROBE_TIMEOUT_MS: u64 = 2500;
const AUTH_CACHE_TTL: Duration = Duration::from_secs(180);

struct CachedAuthEntry {
    fingerprint: String,
    cached_at: Instant,
    value: Value,
}

fn auth_cache() -> &'static Mutex<HashMap<PathBuf, CachedAuthEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedAuthEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn auth_config_fingerprint(data_dir: &Path) -> String {
    let reg = data_dir.join("registry");
    let files = [
        reg.join("harnesses.json"),
        reg.join("local.overrides.json"),
        reg.join("env.overrides.json"),
        reg.join("custom_providers.json"),
    ];
    let mut parts = Vec::with_capacity(files.len() + 1);
    for p in &files {
        match fs::metadata(p) {
            Ok(m) => {
                let mt = m
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                parts.push(format!("{}:{}", m.len(), mt));
            }
            Err(_) => parts.push("-".to_string()),
        }
    }
    if let Ok(path_env) = std::env::var("PATH") {
        parts.push(path_env.len().to_string());
    }
    parts.join("|")
}

/// Clears cached host auth probe results for `data_dir` (or all dirs when `None`).
pub fn invalidate_auth_cache(data_dir: Option<&Path>) {
    if let Ok(mut guard) = auth_cache().lock() {
        if let Some(dir) = data_dir {
            guard.remove(dir);
            if let Ok(canon) = fs::canonicalize(dir) {
                guard.remove(&canon);
            }
        } else {
            guard.clear();
        }
    }
}

fn mock_auth_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn now_unix_f64() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// Returns true when `data_dir` was initialized by `orlo serve --test-mode`.
pub fn is_test_mode(data_dir: &Path) -> bool {
    data_dir.join(".orlo-test-mode").is_file()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthProviderStatus {
    pub target_id: String,
    pub provider_id: Option<String>,
    pub label: String,
    pub cli_tool: String,
    pub binary_found: bool,
    pub binary_path: Option<String>,
    pub auth_status: String, // "authenticated" | "unauthenticated" | "unknown" | "mock_ready" | "binary_missing"
    pub auth_method: String, // "cli_login" | "oauth" | "api_key" | "config_file" | "builtin_mock"
    pub account_hint: String,
    pub detail: String,
    pub login_command: String,
    pub can_launch: bool,
    pub checked_at: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoginLaunchResult {
    pub ok: bool,
    pub launched: bool,
    pub mode: String, // "mock" | "terminal" | "background"
    pub target_id: String,
    pub command_preview: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oauth_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<AuthProviderStatus>,
}

#[derive(Debug, Clone)]
pub enum AuthError {
    NotFound(String),
    BinaryMissing(String),
    LaunchFailed(String),
}

impl fmt::Display for AuthError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AuthError::NotFound(m) => write!(f, "{}", m),
            AuthError::BinaryMissing(m) => write!(f, "{}", m),
            AuthError::LaunchFailed(m) => write!(f, "{}", m),
        }
    }
}

impl std::error::Error for AuthError {}

#[derive(Debug, Clone)]
struct CliAuthSpec {
    cli_tool: &'static str,
    default_provider_id: &'static str,
    default_label: &'static str,
    env_vars: &'static [&'static str],
    cred_rel_paths: &'static [&'static str],
    status_args: &'static [&'static str],
    login_args: &'static [&'static str],
    login_command: &'static str,
    auth_method: &'static str,
}

const KNOWN_CLI_SPECS: &[CliAuthSpec] = &[
    CliAuthSpec {
        cli_tool: "agy",
        default_provider_id: "agy-acp",
        default_label: "Antigravity (agy)",
        env_vars: &["GEMINI_API_KEY"],
        cred_rel_paths: &[
            ".gemini/oauth_creds.json",
            ".gemini/antigravity/auth.json",
            ".agy/auth.json",
        ],
        status_args: &["auth", "status"],
        login_args: &["login"],
        login_command: "agy login",
        auth_method: "oauth",
    },
    CliAuthSpec {
        cli_tool: "dsh",
        default_provider_id: "dsh-acp",
        default_label: "DeepSeek Harness (dsh)",
        env_vars: &["DEEPSEEK_API_KEY"],
        cred_rel_paths: &[".dsh/auth.json", ".dsh/profiles/desktop/cordis.patch.yml"],
        status_args: &[],
        login_args: &["login"],
        login_command: "dsh login",
        auth_method: "api_key",
    },
    CliAuthSpec {
        cli_tool: "traecli",
        default_provider_id: "trae-acp",
        default_label: "Trae CLI (traecli)",
        env_vars: &[],
        cred_rel_paths: &[
            ".trae/auth.json",
            ".trae/config.json",
            ".trae-cli/auth.json",
            ".trae-cli/config.json",
        ],
        status_args: &["auth", "status"],
        login_args: &["login"],
        login_command: "traecli login",
        auth_method: "cli_login",
    },
    CliAuthSpec {
        cli_tool: "codebuddy",
        default_provider_id: "codebuddy-acp",
        default_label: "CodeBuddy / WorkBuddy",
        env_vars: &[],
        cred_rel_paths: &[".codebuddy/auth.json", ".codebuddy/config.json"],
        status_args: &["auth", "status"],
        login_args: &["login"],
        login_command: "codebuddy login",
        auth_method: "cli_login",
    },
    CliAuthSpec {
        cli_tool: "opencode",
        default_provider_id: "opencode-acp",
        default_label: "OpenCode (opencode)",
        env_vars: &["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY"],
        cred_rel_paths: &[".local/share/opencode/auth.json", ".config/opencode/auth.json"],
        status_args: &["auth", "list"],
        login_args: &["auth", "login"],
        login_command: "opencode auth login",
        auth_method: "cli_login",
    },
    CliAuthSpec {
        cli_tool: "claude",
        default_provider_id: "claude-acp",
        default_label: "Claude Code (claude)",
        env_vars: &["ANTHROPIC_API_KEY"],
        cred_rel_paths: &[".claude/.credentials.json", ".claude.json"],
        status_args: &["auth", "status"],
        login_args: &["auth", "login"],
        login_command: "claude auth login",
        auth_method: "oauth",
    },
    CliAuthSpec {
        cli_tool: "codex",
        default_provider_id: "codex-acp",
        default_label: "OpenAI Codex (codex)",
        env_vars: &["OPENAI_API_KEY"],
        cred_rel_paths: &[".codex/auth.json"],
        status_args: &["login", "status"],
        login_args: &["login"],
        login_command: "codex login",
        auth_method: "oauth",
    },
];

#[derive(Debug, Clone)]
struct AuthTarget {
    target_id: String,
    provider_id: Option<String>,
    label: String,
    cli_tool: String,
    is_mock: bool,
    provider: Option<ResolvedAcpProvider>,
    spec: Option<&'static CliAuthSpec>,
}

fn find_spec_for_provider(p: &ResolvedAcpProvider) -> Option<&'static CliAuthSpec> {
    let pid = p.provider_id.to_ascii_lowercase();
    let cmd = Path::new(&p.command)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(&p.command)
        .to_ascii_lowercase();

    KNOWN_CLI_SPECS.iter().find(|spec| {
        pid == spec.default_provider_id
            || pid == spec.cli_tool
            || cmd == spec.cli_tool
            || (spec.cli_tool == "claude" && (pid.contains("claude") || cmd.contains("claude")))
            || (spec.cli_tool == "codex" && (pid.contains("codex") || cmd.contains("codex")))
            || (spec.cli_tool == "traecli" && (pid.contains("trae") || cmd.contains("trae")))
            || (spec.cli_tool == "agy" && (pid.contains("agy") || cmd == "agy"))
            || (spec.cli_tool == "dsh" && (pid.contains("dsh") || cmd == "dsh"))
            || (spec.cli_tool == "codebuddy"
                && (pid.contains("codebuddy") || cmd.contains("codebuddy")))
            || (spec.cli_tool == "opencode"
                && (pid.contains("opencode") || cmd.contains("opencode")))
    })
}

fn build_auth_targets(data_dir: &Path) -> Vec<AuthTarget> {
    let providers = acp::load_providers(data_dir);
    let mut targets = Vec::new();
    let mut covered_clis: HashSet<String> = HashSet::new();

    for p in providers {
        let is_mock = p.is_builtin_mock || p.provider_id == "mock-acp";
        let spec = if is_mock {
            None
        } else {
            find_spec_for_provider(&p)
        };
        let cli_tool = if is_mock {
            "wf".to_string()
        } else if let Some(s) = spec {
            covered_clis.insert(s.cli_tool.to_string());
            s.cli_tool.to_string()
        } else {
            let trimmed = p.command.trim();
            if trimmed.is_empty() {
                p.provider_id.clone()
            } else {
                Path::new(trimmed)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or(trimmed)
                    .to_string()
            }
        };
        targets.push(AuthTarget {
            target_id: p.provider_id.clone(),
            provider_id: Some(p.provider_id.clone()),
            label: p.label.clone(),
            cli_tool,
            is_mock,
            provider: Some(p),
            spec,
        });
    }

    // Ensure standalone CLI targets without an active provider card remain discoverable.
    for spec in KNOWN_CLI_SPECS {
        if !covered_clis.contains(spec.cli_tool) {
            targets.push(AuthTarget {
                target_id: spec.cli_tool.to_string(),
                provider_id: None,
                label: spec.default_label.to_string(),
                cli_tool: spec.cli_tool.to_string(),
                is_mock: false,
                provider: None,
                spec: Some(spec),
            });
        }
    }

    targets
}

fn resolve_target(data_dir: &Path, raw_id: &str) -> Option<AuthTarget> {
    let needle = raw_id.trim();
    if needle.is_empty() {
        return None;
    }
    let targets = build_auth_targets(data_dir);
    // Exact target_id / provider_id match first
    if let Some(t) = targets
        .iter()
        .find(|t| t.target_id.eq_ignore_ascii_case(needle))
    {
        return Some(t.clone());
    }
    // Fallback to cli_tool alias (e.g. "traecli" -> "trae-acp", "claude" -> "claude-acp")
    targets
        .into_iter()
        .find(|t| t.cli_tool.eq_ignore_ascii_case(needle))
}

fn mock_auth_file(data_dir: &Path) -> PathBuf {
    data_dir.join(".state").join("mock_auth.json")
}

fn load_mock_auth_map(data_dir: &Path) -> HashMap<String, String> {
    let _g = mock_auth_lock().lock().unwrap_or_else(|e| e.into_inner());
    let fp = mock_auth_file(data_dir);
    fs::read_to_string(&fp)
        .ok()
        .and_then(|s| serde_json::from_str::<HashMap<String, String>>(&s).ok())
        .unwrap_or_default()
}

fn save_mock_auth_state(data_dir: &Path, target_id: &str, state: &str) {
    let _g = mock_auth_lock().lock().unwrap_or_else(|e| e.into_inner());
    let fp = mock_auth_file(data_dir);
    if let Some(parent) = fp.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let mut map = fs::read_to_string(&fp)
        .ok()
        .and_then(|s| serde_json::from_str::<HashMap<String, String>>(&s).ok())
        .unwrap_or_default();
    map.insert(target_id.to_string(), state.to_string());
    if let Ok(text) = serde_json::to_string_pretty(&map) {
        let _ = fs::write(&fp, format!("{}\n", text));
    }
}

pub fn redact_auth_text(data_dir: &Path, raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let gate = PrivacyGate::from_data_dir(data_dir);
    let mut cleaned = gate.sanitize_text(raw);
    let extra_patterns = [
        r"sk-[A-Za-z0-9_\-]{8,}",
        r"(?i)bearer\s+[A-Za-z0-9._\-]{8,}",
        r"AIza[A-Za-z0-9_\-]{12,}",
        r"gh[pou]_[A-Za-z0-9]{12,}",
        r"(?i)(?:access|refresh|id)_token\s*[:=]\s*['\x22]?[A-Za-z0-9._\-]{8,}['\x22]?",
    ];
    for pat in extra_patterns {
        if let Ok(re) = Regex::new(pat) {
            cleaned = re.replace_all(&cleaned, "[REDACTED_TOKEN]").into_owned();
        }
    }
    cleaned
}

fn resolve_cli_binary(data_dir: &Path, target: &AuthTarget) -> Option<PathBuf> {
    let overrides = load_env_overrides(data_dir);
    let tool_overrides = overrides.get("tool_paths").and_then(|v| v.as_object());
    let (dirs, _) = augmented_search_dirs(data_dir);

    // 1. Explicit tool_paths override for cli_tool or target_id
    for key in [target.cli_tool.as_str(), target.target_id.as_str()] {
        if let Some(p) = tool_overrides
            .and_then(|m| m.get(key))
            .and_then(|v| v.as_str())
        {
            let pb = PathBuf::from(p);
            if pb.is_file() {
                return Some(pb);
            }
        }
    }

    // 2. Direct CLI tool lookup in augmented PATH
    if let Some(found) = find_executable_in_dirs(&target.cli_tool, &dirs) {
        return Some(found);
    }

    // 3. Fallback to resolved ACP provider executable
    if let Some(prov) = &target.provider {
        if let Some(argv) = &prov.resolved_argv {
            if let Some(first) = argv.first() {
                let pb = PathBuf::from(first);
                if pb.is_file() {
                    return Some(pb);
                }
                if let Some(found) = find_executable_in_dirs(first, &dirs) {
                    return Some(found);
                }
            }
        }
    }

    None
}

fn extract_email_hint(raw: &str) -> Option<String> {
    let re = Regex::new(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}").ok()?;
    let m = re.find(raw)?;
    let email = m.as_str();
    // Mask local part partially for privacy hygiene while keeping recognizable hint
    if let Some((local, domain)) = email.split_once('@') {
        let chars: Vec<char> = local.chars().collect();
        if chars.len() <= 2 {
            return Some(format!("{}***@{}", chars.first().copied().unwrap_or('*'), domain));
        }
        return Some(format!("{}{}***@{}", chars[0], chars[1], domain));
    }
    None
}

async fn run_cli_status_probe(binary: &Path, args: &[&str]) -> Option<(bool, String)> {
    if args.is_empty() {
        return None;
    }
    let mut cmd = Command::new(binary);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("NO_COLOR", "1")
        .env("CI", "1");

    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd.spawn().ok()?;
    let output = tokio::time::timeout(
        Duration::from_millis(PROBE_TIMEOUT_MS),
        child.wait_with_output(),
    )
    .await
    .ok()?
    .ok()?;

    let mut combined = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !stderr.trim().is_empty() {
        if !combined.is_empty() {
            combined.push('\n');
        }
        combined.push_str(stderr.trim());
    }
    Some((output.status.success(), combined))
}

async fn probe_single_target(data_dir: &Path, target: AuthTarget) -> AuthProviderStatus {
    let checked_at = now_unix_f64();
    let login_command = if target.is_mock {
        "orlo mock-acp (builtin mock)".to_string()
    } else if let Some(spec) = target.spec {
        spec.login_command.to_string()
    } else {
        format!("{} login", target.cli_tool)
    };

    // Mock provider or isolated `--test-mode` sandbox: strictly deterministic, zero host leaks
    if target.is_mock || is_test_mode(data_dir) {
        let mock_map = load_mock_auth_map(data_dir);
        let override_state = mock_map
            .get(&target.target_id)
            .or_else(|| mock_map.get(&target.cli_tool))
            .map(String::as_str);

        if target.is_mock {
            let status_str = override_state.unwrap_or("mock_ready");
            return AuthProviderStatus {
                target_id: target.target_id,
                provider_id: target.provider_id,
                label: target.label,
                cli_tool: target.cli_tool,
                binary_found: true,
                binary_path: Some("builtin://mock-acp".to_string()),
                auth_status: status_str.to_string(),
                auth_method: "builtin_mock".to_string(),
                account_hint: "Built-in Mock ACP (zero-LLM)".to_string(),
                detail: "内置零 LLM Mock ACP 就绪，无需外部账号登录。".to_string(),
                login_command,
                can_launch: true,
                checked_at,
            };
        }

        let default_method = target
            .spec
            .map(|s| s.auth_method)
            .unwrap_or("cli_login")
            .to_string();

        return match override_state {
            Some("binary_missing") => AuthProviderStatus {
                target_id: target.target_id,
                provider_id: target.provider_id,
                label: target.label,
                cli_tool: target.cli_tool,
                binary_found: false,
                binary_path: None,
                auth_status: "binary_missing".to_string(),
                auth_method: default_method,
                account_hint: String::new(),
                detail: "Sandbox simulated missing CLI binary.".to_string(),
                login_command,
                can_launch: false,
                checked_at,
            },
            Some("authenticated") => {
                let bin_path = format!("sandbox://bin/{}", target.cli_tool);
                AuthProviderStatus {
                    target_id: target.target_id,
                    provider_id: target.provider_id,
                    label: target.label,
                    cli_tool: target.cli_tool,
                    binary_found: true,
                    binary_path: Some(bin_path),
                    auth_status: "authenticated".to_string(),
                    auth_method: default_method,
                    account_hint: "sandbox-user@mock.local".to_string(),
                    detail: "Sandbox mock login verified.".to_string(),
                    login_command,
                    can_launch: true,
                    checked_at,
                }
            }
            _ => {
                let bin_path = format!("sandbox://bin/{}", target.cli_tool);
                AuthProviderStatus {
                    target_id: target.target_id,
                    provider_id: target.provider_id,
                    label: target.label,
                    cli_tool: target.cli_tool,
                    binary_found: true,
                    binary_path: Some(bin_path),
                    auth_status: "unauthenticated".to_string(),
                    auth_method: default_method,
                    account_hint: String::new(),
                    detail: "Sandbox test mode: awaiting mock login launch.".to_string(),
                    login_command,
                    can_launch: true,
                    checked_at,
                }
            }
        };
    }

    // Real host probe
    let binary = resolve_cli_binary(data_dir, &target);
    let binary_found = binary.is_some();
    let binary_path = binary.as_ref().map(|p| norm_slash(p));

    if !binary_found {
        return AuthProviderStatus {
            target_id: target.target_id,
            provider_id: target.provider_id,
            label: target.label,
            cli_tool: target.cli_tool.clone(),
            binary_found: false,
            binary_path: None,
            auth_status: "binary_missing".to_string(),
            auth_method: target
                .spec
                .map(|s| s.auth_method)
                .unwrap_or("cli_login")
                .to_string(),
            account_hint: String::new(),
            detail: format!("未在 PATH 或环境覆盖中找到 `{}` 可执行文件。", target.cli_tool),
            login_command,
            can_launch: false,
            checked_at,
        };
    }

    let mut auth_status = "unknown".to_string();
    let mut auth_method = target
        .spec
        .map(|s| s.auth_method)
        .unwrap_or("cli_login")
        .to_string();
    let mut account_hint = String::new();
    let mut detail_parts: Vec<String> = Vec::new();

    // 1. Check configured env vars on process or provider entry (never expose values!)
    if let Some(spec) = target.spec {
        for var in spec.env_vars {
            let in_proc = std::env::var(var)
                .ok()
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false);
            let in_prov = target
                .provider
                .as_ref()
                .and_then(|p| p.env.get(*var))
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false);
            if in_proc || in_prov {
                auth_status = "authenticated".to_string();
                auth_method = "api_key".to_string();
                account_hint = format!("env:{} (set)", var);
                detail_parts.push(format!("检测到环境变量 {} 已配置", var));
                break;
            }
        }
    } else if let Some(prov) = &target.provider {
        if let Some(k) = prov.env.keys().find(|k| {
            let up = k.to_ascii_uppercase();
            (up.contains("API_KEY") || up.contains("TOKEN"))
                && !prov.env.get(*k).map(|v| v.trim().is_empty()).unwrap_or(true)
        }) {
            auth_status = "authenticated".to_string();
            auth_method = "api_key".to_string();
            account_hint = format!("provider env:{} (set)", k);
            detail_parts.push(format!("检测到 Provider 环境变量 {} 已配置", k));
        }
    }

    // 2. Check credential files under user home (existence & non-empty only; never return secrets)
    if let Some(spec) = target.spec {
        let home = PathBuf::from(user_home_dir());
        for rel in spec.cred_rel_paths {
            let p = home.join(rel);
            if let Ok(meta) = fs::metadata(&p) {
                if meta.is_file() && meta.len() > 2 {
                    if auth_status != "authenticated" {
                        auth_status = "authenticated".to_string();
                        if auth_method == "cli_login" {
                            auth_method = "config_file".to_string();
                        }
                    }
                    if account_hint.is_empty() {
                        account_hint = format!("config:~/{}", rel);
                    }
                    detail_parts.push(format!("检测到本地凭据文件 ~/{}", rel));
                    break;
                }
            }
        }
    }

    // 3. Optional bounded non-interactive CLI status command
    if let (Some(spec), Some(bin_path)) = (target.spec, binary.as_ref()) {
        if !spec.status_args.is_empty() {
            if let Some((ok, raw_out)) = run_cli_status_probe(bin_path, spec.status_args).await {
                let lower = raw_out.to_ascii_lowercase();
                let negative = lower.contains("not logged in")
                    || lower.contains("not authenticated")
                    || lower.contains("unauthenticated")
                    || lower.contains("no active login")
                    || lower.contains("please login")
                    || lower.contains("unauthorized")
                    || lower.contains("invalid token")
                    || lower.contains("expired");
                let positive = ok
                    && !negative
                    && (lower.contains("logged in")
                        || lower.contains("authenticated")
                        || lower.contains("active")
                        || lower.contains("account")
                        || lower.contains("@"));

                if positive {
                    auth_status = "authenticated".to_string();
                    if let Some(masked) = extract_email_hint(&raw_out) {
                        account_hint = masked;
                    }
                    let summary = raw_out
                        .lines()
                        .find(|l| !l.trim().is_empty())
                        .unwrap_or("CLI auth status OK")
                        .trim();
                    detail_parts.push(redact_auth_text(data_dir, summary));
                } else if negative {
                    if account_hint.starts_with("env:") {
                        // Env API key still valid even if CLI OAuth session isn't logged in
                        detail_parts.push("CLI OAuth 未登录，但 API Key 环境变量已配置".to_string());
                    } else {
                        auth_status = "unauthenticated".to_string();
                        account_hint.clear();
                        let summary = raw_out
                            .lines()
                            .find(|l| !l.trim().is_empty())
                            .unwrap_or("CLI reports unauthenticated")
                            .trim();
                        detail_parts.push(redact_auth_text(data_dir, summary));
                    }
                }
            }
        }
    }

    if detail_parts.is_empty() {
        detail_parts.push(if auth_status == "authenticated" {
            "本地登录凭据已就绪。".to_string()
        } else if auth_status == "unauthenticated" {
            format!("尚未登录，可点击「一键登录」执行 `{}`。", login_command)
        } else {
            format!(
                "已检测到 `{}`，未能自动确认登录态；可执行 `{}` 或点击「测试连接」验证。",
                target.cli_tool, login_command
            )
        });
    }

    let safe_hint = redact_auth_text(data_dir, &account_hint);
    let safe_detail = redact_auth_text(data_dir, &detail_parts.join(" · "));

    AuthProviderStatus {
        target_id: target.target_id,
        provider_id: target.provider_id,
        label: target.label,
        cli_tool: target.cli_tool,
        binary_found: true,
        binary_path,
        auth_status,
        auth_method,
        account_hint: safe_hint,
        detail: safe_detail,
        login_command,
        can_launch: true,
        checked_at,
    }
}

/// Probes all registered ACP providers and standalone CLI targets concurrently.
pub async fn list_auth_providers(data_dir: &Path) -> Value {
    let targets = build_auth_targets(data_dir);
    let mut set: JoinSet<(usize, AuthProviderStatus)> = JoinSet::new();

    for (idx, target) in targets.into_iter().enumerate() {
        let dir = data_dir.to_path_buf();
        set.spawn(async move {
            let st = probe_single_target(&dir, target).await;
            (idx, st)
        });
    }

    let mut collected: Vec<(usize, AuthProviderStatus)> = Vec::new();
    while let Some(res) = set.join_next().await {
        if let Ok(item) = res {
            collected.push(item);
        }
    }
    collected.sort_by_key(|(idx, _)| *idx);
    let providers: Vec<AuthProviderStatus> = collected.into_iter().map(|(_, s)| s).collect();

    json!({
        "providers": providers,
        "checked_at": now_unix_f64(),
        "test_mode": is_test_mode(data_dir),
    })
}

/// Returns cached auth provider probe status when fresh, bypassing cache in `--test-mode`
/// or when `force_refresh` is true.
pub async fn list_auth_providers_cached(data_dir: &Path, force_refresh: bool) -> Value {
    if is_test_mode(data_dir) {
        return list_auth_providers(data_dir).await;
    }
    let key = fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    let fp = auth_config_fingerprint(data_dir);
    if !force_refresh {
        if let Ok(guard) = auth_cache().lock() {
            if let Some(entry) = guard.get(&key) {
                if entry.fingerprint == fp && entry.cached_at.elapsed() < AUTH_CACHE_TTL {
                    return entry.value.clone();
                }
            }
        }
    }
    let value = list_auth_providers(data_dir).await;
    if let Ok(mut guard) = auth_cache().lock() {
        if guard.len() >= 16 {
            guard.retain(|_, v| v.cached_at.elapsed() < AUTH_CACHE_TTL);
        }
        guard.insert(
            key,
            CachedAuthEntry {
                fingerprint: fp,
                cached_at: Instant::now(),
                value: value.clone(),
            },
        );
    }
    value
}

/// Probes a single target by `provider_id` or `cli_tool` name.
pub async fn check_target_auth(
    data_dir: &Path,
    target_id: &str,
) -> Result<AuthProviderStatus, AuthError> {
    let target = resolve_target(data_dir, target_id)
        .ok_or_else(|| AuthError::NotFound(format!("Unknown auth target: {}", target_id)))?;
    let status = probe_single_target(data_dir, target).await;
    invalidate_auth_cache(Some(data_dir));
    Ok(status)
}

fn spawn_interactive_login_terminal(binary: &Path, login_args: &[&str]) -> Result<String, String> {
    // Defense in depth: login_args come strictly from static CliAuthSpec, never user shell input.
    for arg in login_args {
        if arg
            .chars()
            .any(|c| matches!(c, '&' | '|' | ';' | '<' | '>' | '`' | '$' | '\n' | '\r'))
        {
            return Err(format!("Unsafe character in login arg: {}", arg));
        }
    }

    let bin_str = binary.to_string_lossy().to_string();
    let args_joined = login_args.join(" ");
    let preview = if args_joined.is_empty() {
        bin_str.clone()
    } else {
        format!("{} {}", bin_str, args_joined)
    };

    #[cfg(target_os = "windows")]
    {
        let mut cmd_line = format!("\"{}\"", bin_str.replace('"', ""));
        for a in login_args {
            cmd_line.push(' ');
            cmd_line.push_str(a);
        }
        let mut cmd = std::process::Command::new("cmd");
        cmd.args(["/C", "start", "Orlo Login", "cmd", "/K", &cmd_line])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd.spawn()
            .map_err(|e| format!("Failed to spawn Windows login terminal: {}", e))?;
        return Ok(preview);
    }

    #[cfg(target_os = "macos")]
    {
        let escaped = preview.replace('\\', "\\\\").replace('"', "\\\"");
        let script = format!("tell application \"Terminal\" to do script \"{}\"", escaped);
        std::process::Command::new("osascript")
            .args(["-e", &script])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Failed to open macOS Terminal: {}", e))?;
        return Ok(preview);
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let mut argv_cmd: Vec<String> = vec![bin_str.clone()];
        argv_cmd.extend(login_args.iter().map(|s| s.to_string()));
        let terminals: &[(&str, &[&str])] = &[
            ("x-terminal-emulator", &["-e"]),
            ("gnome-terminal", &["--"]),
            ("xterm", &["-e"]),
        ];
        for (term, flag) in terminals {
            let mut c = std::process::Command::new(term);
            c.args(*flag)
                .args(&argv_cmd)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            if c.spawn().is_ok() {
                return Ok(preview);
            }
        }
        Err(format!(
            "No graphical terminal emulator available; please run manually: {}",
            preview
        ))
    }
}

/// Launches login flow for a registered target.
/// Never spawns OS terminals in `--test-mode` or for `mock-acp`.
pub async fn launch_login(
    data_dir: &Path,
    target_id: &str,
    _mode: Option<&str>,
) -> Result<LoginLaunchResult, AuthError> {
    let target = resolve_target(data_dir, target_id)
        .ok_or_else(|| AuthError::NotFound(format!("Unknown auth target: {}", target_id)))?;
    let current = probe_single_target(data_dir, target.clone()).await;

    if !current.binary_found {
        return Err(AuthError::BinaryMissing(format!(
            "CLI binary `{}` not found; install it or configure tool_paths in Settings -> Env.",
            current.cli_tool
        )));
    }

    if target.is_mock || is_test_mode(data_dir) {
        let next_state = if target.is_mock {
            "mock_ready"
        } else {
            "authenticated"
        };
        save_mock_auth_state(data_dir, &target.target_id, next_state);
        let updated = probe_single_target(data_dir, target.clone()).await;
        return Ok(LoginLaunchResult {
            ok: true,
            launched: true,
            mode: "mock".to_string(),
            target_id: updated.target_id.clone(),
            command_preview: updated.login_command.clone(),
            message: if target.is_mock {
                "内置 Mock ACP 已就绪（无需真实浏览器登录）。".to_string()
            } else {
                format!(
                    "已在隔离测试模式完成 `{}` 模拟登录（零外部弹窗）。",
                    updated.target_id
                )
            },
            oauth_url: None,
            status: Some(updated),
        });
    }

    let binary = resolve_cli_binary(data_dir, &target).ok_or_else(|| {
        AuthError::BinaryMissing(format!("CLI binary `{}` not found.", target.cli_tool))
    })?;
    let login_args: &[&str] = target
        .spec
        .map(|s| s.login_args)
        .unwrap_or(&["login"]);

    let preview = spawn_interactive_login_terminal(&binary, login_args)
        .map_err(AuthError::LaunchFailed)?;
    invalidate_auth_cache(Some(data_dir));

    Ok(LoginLaunchResult {
        ok: true,
        launched: true,
        mode: "terminal".to_string(),
        target_id: current.target_id.clone(),
        command_preview: redact_auth_text(data_dir, &preview),
        message: format!(
            "已在新终端窗口拉起登录命令：`{}`。完成后请点击「检查登录」刷新状态。",
            current.login_command
        ),
        oauth_url: None,
        status: Some(current),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_sandbox() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ade_auth_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::create_dir_all(dir.join("runs")).unwrap();
        fs::write(dir.join(".orlo-test-mode"), "1\n").unwrap();
        dir
    }

    #[tokio::test]
    async fn test_mode_auth_probe_and_mock_launch_roundtrip() {
        let dir = mk_sandbox();
        let listed = list_auth_providers(&dir).await;
        assert_eq!(listed["test_mode"], true);
        let arr = listed["providers"].as_array().unwrap();
        assert!(arr.iter().any(|p| p["target_id"] == "mock-acp" && p["auth_status"] == "mock_ready"));
        assert!(arr.iter().any(|p| p["target_id"] == "trae-acp" && p["auth_status"] == "unauthenticated"));

        // Launching login in test mode uses mock mode without spawning OS windows
        let res = launch_login(&dir, "traecli", None).await.unwrap();
        assert!(res.ok);
        assert!(res.launched);
        assert_eq!(res.mode, "mock");
        assert_eq!(res.target_id, "trae-acp");
        assert_eq!(res.status.as_ref().unwrap().auth_status, "authenticated");

        // Follow-up check reflects updated mock state
        let checked = check_target_auth(&dir, "trae-acp").await.unwrap();
        assert_eq!(checked.auth_status, "authenticated");

        // Unknown target returns NotFound
        assert!(matches!(
            launch_login(&dir, "nonexistent-cli-xyz", None).await,
            Err(AuthError::NotFound(_))
        ));

        // Simulated missing binary returns BinaryMissing
        save_mock_auth_state(&dir, "codex-acp", "binary_missing");
        assert!(matches!(
            launch_login(&dir, "codex-acp", None).await,
            Err(AuthError::BinaryMissing(_))
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn redacts_tokens_and_keys_in_auth_details() {
        let dir = mk_sandbox();
        let out = redact_auth_text(
            &dir,
            "Logged in with sk-proj1234567890abcdef and Bearer tok_secret_987654321 and api_key=MYSECRETKEY99",
        );
        assert!(!out.contains("sk-proj1234567890abcdef"), "got: {}", out);
        assert!(!out.contains("tok_secret_987654321"), "got: {}", out);
        assert!(!out.contains("MYSECRETKEY99"), "got: {}", out);
        let _ = fs::remove_dir_all(&dir);
    }
}
