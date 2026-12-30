//! Pure-Rust GitHub Releases update checker, streaming downloader, SHA-256 verifier,
//! and detached installer launcher.
//!
//! Design invariants:
//! - Zero hardcoded private repository strings: default repository is resolved at compile time
//!   from `CARGO_PKG_REPOSITORY` (set in workspace `Cargo.toml`) with fallback to `SamyiHu/orlo`,
//!   and can be overridden by user settings.
//! - Works seamlessly for both public and private GitHub repositories:
//!   auth resolution order is `runs/update_auth.json` (never exposed in API/settings) ->
//!   `ORLO_GITHUB_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN` env -> lazy `gh auth token` fallback on
//!   401/403/404 responses. Cross-host redirects (e.g., `objects.githubusercontent.com`) strip
//!   the `Authorization` header so signed blob downloads never fail.
//! - Strict L2 human control: background checks may auto-download and verify the release package
//!   into `<data_dir>/runs/updates/<tag>/`, but installer execution NEVER runs automatically.
//! - On Windows, the installer is spawned with `CREATE_BREAKAWAY_FROM_JOB` so quitting Orlo
//!   never terminates the running installer via the host Win32 Job Object.

use crate::paths::norm_slash;
use crate::settings::{self, append_log_entry, utc_now_iso};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::AsyncWriteExt;
use tokio::sync::{broadcast, watch, RwLock};
use url::Url;

const DEFAULT_API_BASE: &str = "https://api.github.com";
const FALLBACK_REPO: &str = "SamyiHu/orlo";
const USER_AGENT_PREFIX: &str = "Orlo-Updater";
const MAX_REDIRECT_HOPS: usize = 6;
const MAX_CHECKSUM_FILE_BYTES: usize = 128 * 1024;
const PROGRESS_EMIT_INTERVAL_MS: u64 = 250;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateConfig {
    #[serde(default = "default_true")]
    pub auto_check: bool,
    #[serde(default = "default_true")]
    pub auto_download: bool,
    #[serde(default)]
    pub include_prerelease: bool,
    #[serde(default = "default_interval_hours")]
    pub check_interval_hours: u64,
    #[serde(default)]
    pub repo: String,
    #[serde(default = "default_preferred_asset")]
    pub preferred_asset: String,
    #[serde(default)]
    pub skipped_version: String,
    #[serde(default)]
    pub has_custom_token: bool,
}

fn default_true() -> bool {
    true
}

fn default_interval_hours() -> u64 {
    6
}

fn default_preferred_asset() -> String {
    "setup_exe".to_string()
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct UpdateConfigPatch {
    pub auto_check: Option<bool>,
    pub auto_download: Option<bool>,
    pub include_prerelease: Option<bool>,
    pub check_interval_hours: Option<u64>,
    pub repo: Option<String>,
    pub preferred_asset: Option<String>,
    pub skipped_version: Option<String>,
    /// `Some("")` clears custom token; `Some("ghp_...")` sets it; `None` keeps existing token.
    pub github_token: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct CheckUpdateOptions {
    #[serde(default)]
    pub auto_download: Option<bool>,
    #[serde(default)]
    pub ignore_skipped: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReleaseAssetInfo {
    pub id: Option<u64>,
    pub name: String,
    pub size: u64,
    pub content_type: String,
    pub api_url: String,
    pub browser_download_url: String,
    pub expected_sha256: Option<String>,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateStatusSnapshot {
    pub status: String,
    pub current_version: String,
    pub repo: String,
    pub default_repo: String,
    pub auth_source: String,
    pub latest_version: Option<String>,
    pub release_tag: Option<String>,
    pub release_name: Option<String>,
    pub release_notes: Option<String>,
    pub release_url: Option<String>,
    pub published_at: Option<String>,
    pub prerelease: bool,
    pub update_available: bool,
    pub skipped: bool,
    pub asset: Option<ReleaseAssetInfo>,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub progress_pct: f64,
    pub speed_bps: u64,
    pub downloaded_path: Option<String>,
    pub verified_sha256: Option<String>,
    pub checksum_verified: bool,
    pub last_checked_at: Option<String>,
    pub last_checked_unix: Option<i64>,
    pub error: Option<String>,
    pub config: UpdateConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct PersistedUpdateState {
    #[serde(default)]
    latest_version: Option<String>,
    #[serde(default)]
    release_tag: Option<String>,
    #[serde(default)]
    release_name: Option<String>,
    #[serde(default)]
    release_notes: Option<String>,
    #[serde(default)]
    release_url: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    asset: Option<ReleaseAssetInfo>,
    #[serde(default)]
    downloaded_path: Option<String>,
    #[serde(default)]
    verified_sha256: Option<String>,
    #[serde(default)]
    checksum_verified: bool,
    #[serde(default)]
    last_checked_at: Option<String>,
    #[serde(default)]
    last_checked_unix: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct UpdateAuthFile {
    #[serde(default)]
    github_token: String,
}

#[derive(Debug, Clone, Deserialize)]
struct GithubReleaseDto {
    #[serde(default)]
    tag_name: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    assets: Vec<GithubAssetDto>,
}

#[derive(Debug, Clone, Deserialize)]
struct GithubAssetDto {
    #[serde(default)]
    id: Option<u64>,
    #[serde(default)]
    name: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    content_type: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    browser_download_url: Option<String>,
    #[serde(default)]
    digest: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PreIdent {
    Num(u64),
    Alpha(String),
}

impl Ord for PreIdent {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (PreIdent::Num(a), PreIdent::Num(b)) => a.cmp(b),
            (PreIdent::Num(_), PreIdent::Alpha(_)) => Ordering::Less,
            (PreIdent::Alpha(_), PreIdent::Num(_)) => Ordering::Greater,
            (PreIdent::Alpha(a), PreIdent::Alpha(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PreIdent {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    prerelease: Vec<PreIdent>,
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| match (self.prerelease.is_empty(), other.prerelease.is_empty()) {
                (true, true) => Ordering::Equal,
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => {
                    for (a, b) in self.prerelease.iter().zip(other.prerelease.iter()) {
                        let c = a.cmp(b);
                        if c != Ordering::Equal {
                            return c;
                        }
                    }
                    self.prerelease.len().cmp(&other.prerelease.len())
                }
            })
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

pub fn parse_semver(raw: &str) -> Option<SemVer> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    if trimmed.is_empty() {
        return None;
    }
    let without_build = trimmed.split('+').next().unwrap_or(trimmed);
    let (core, pre_str) = match without_build.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    let mut prerelease = Vec::new();
    if let Some(ps) = pre_str {
        for seg in ps.split('.') {
            let s = seg.trim();
            if s.is_empty() {
                return None;
            }
            if s.chars().all(|c| c.is_ascii_digit()) {
                if let Ok(n) = s.parse::<u64>() {
                    prerelease.push(PreIdent::Num(n));
                    continue;
                }
            }
            prerelease.push(PreIdent::Alpha(s.to_ascii_lowercase()));
        }
    }
    Some(SemVer {
        major,
        minor,
        patch,
        prerelease,
    })
}

pub fn is_newer_version(current: &str, candidate: &str) -> bool {
    match (parse_semver(current), parse_semver(candidate)) {
        (Some(cur), Some(cand)) => cand > cur,
        _ => false,
    }
}

pub fn normalize_version_tag(raw: &str) -> String {
    raw.trim().trim_start_matches(['v', 'V']).to_string()
}

/// Parses a GitHub repository slug (`owner/repo`) from either a slug or a GitHub URL.
pub fn parse_github_repo(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let stripped = if let Some(rest) = s.strip_prefix("git@github.com:") {
        rest
    } else if let Some(rest) = s
        .strip_prefix("https://github.com/")
        .or_else(|| s.strip_prefix("http://github.com/"))
    {
        rest
    } else {
        s
    };
    let mut parts = stripped.split('/').filter(|p| !p.is_empty());
    let owner = parts.next()?.trim();
    let repo_raw = parts.next()?.trim();
    let repo = repo_raw.strip_suffix(".git").unwrap_or(repo_raw);
    let valid_part = |p: &str| {
        !p.is_empty()
            && p.len() <= 100
            && p != "."
            && p != ".."
            && p.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    if !valid_part(owner) || !valid_part(repo) {
        return None;
    }
    Some(format!("{}/{}", owner, repo))
}

pub fn default_github_repo() -> String {
    parse_github_repo(env!("CARGO_PKG_REPOSITORY")).unwrap_or_else(|| FALLBACK_REPO.to_string())
}

pub fn current_app_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

fn sanitize_path_segment(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." || trimmed.len() > 180 {
        return None;
    }
    if trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains(':')
        || trimmed.chars().any(|c| c.is_control())
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn parse_digest_sha256(digest: Option<&str>) -> Option<String> {
    let raw = digest?.trim();
    let hex = raw
        .strip_prefix("sha256:")
        .or_else(|| raw.strip_prefix("SHA256:"))
        .unwrap_or(raw)
        .trim();
    if hex.len() == 64 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(hex.to_ascii_lowercase())
    } else {
        None
    }
}

pub fn parse_sha256sums_for_file(text: &str, target_filename: &str) -> Option<String> {
    let target_low = target_filename.trim().to_ascii_lowercase();
    for line in text.lines() {
        let l = line.trim();
        if l.is_empty() || l.starts_with('#') {
            continue;
        }
        let mut parts = l.split_whitespace();
        let hash = parts.next().unwrap_or("");
        let name_raw = parts.next().unwrap_or("").trim_start_matches('*');
        if hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()) {
            let base = name_raw
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or(name_raw)
                .to_ascii_lowercase();
            if base == target_low {
                return Some(hash.to_ascii_lowercase());
            }
        }
    }
    None
}

fn is_checksum_or_meta_asset(name_low: &str) -> bool {
    name_low.contains("sha256")
        || name_low.contains("checksum")
        || name_low.ends_with(".sig")
        || name_low.ends_with(".asc")
        || name_low.ends_with(".txt")
        || name_low.ends_with(".json")
}

fn classify_asset_kind(name: &str, target_os: &str) -> Option<&'static str> {
    let low = name.trim().to_ascii_lowercase();
    if low.is_empty() || is_checksum_or_meta_asset(&low) {
        return None;
    }
    match target_os {
        "windows" => {
            if low.ends_with("-setup.exe")
                || low.ends_with("_setup.exe")
                || (low.ends_with(".exe") && low.contains("setup"))
            {
                Some("setup_exe")
            } else if low.ends_with(".msi") {
                Some("msi")
            } else if low.ends_with(".exe") {
                Some("cli_exe")
            } else if low.ends_with(".zip") && (low.contains("win") || low.contains("x64")) {
                Some("zip")
            } else {
                None
            }
        }
        "macos" => {
            if low.ends_with(".dmg") {
                Some("dmg")
            } else if low.ends_with(".app.tar.gz") {
                Some("app_tar_gz")
            } else if low.ends_with(".pkg") {
                Some("pkg")
            } else {
                None
            }
        }
        "linux" => {
            if low.ends_with(".appimage") {
                Some("appimage")
            } else if low.ends_with(".deb") {
                Some("deb")
            } else if low.ends_with(".rpm") {
                Some("rpm")
            } else if low.ends_with(".tar.gz") {
                Some("tar_gz")
            } else {
                None
            }
        }
        _ => None,
    }
}

pub fn select_release_asset_for_os(
    assets: &[ReleaseAssetInfo],
    target_os: &str,
    preferred_asset: &str,
) -> Option<ReleaseAssetInfo> {
    let priority: &[&str] = match target_os {
        "windows" => match preferred_asset {
            "msi" => &["msi", "setup_exe", "cli_exe", "zip"],
            "cli_exe" => &["cli_exe", "setup_exe", "msi", "zip"],
            _ => &["setup_exe", "msi", "cli_exe", "zip"],
        },
        "macos" => &["dmg", "pkg", "app_tar_gz"],
        "linux" => &["appimage", "deb", "rpm", "tar_gz"],
        _ => &[],
    };
    for wanted in priority {
        if let Some(found) = assets.iter().find(|a| a.kind == *wanted) {
            return Some(found.clone());
        }
    }
    None
}

fn bytes_to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{:02x}", b);
    }
    out
}

pub fn sha256_bytes_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    bytes_to_hex(hasher.finalize().as_slice())
}

fn sha256_file_hex(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|e| format!("Failed to open file: {}", e))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("Failed to read file: {}", e))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    Ok(bytes_to_hex(digest.as_slice()))
}

fn unix_now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn auth_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join("runs").join("update_auth.json")
}

fn state_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join("runs").join("update_state.json")
}

fn updates_root_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("runs").join("updates")
}

pub(crate) fn load_custom_token(data_dir: &Path) -> Option<String> {
    let text = fs::read_to_string(auth_file_path(data_dir)).ok()?;
    let parsed: UpdateAuthFile = serde_json::from_str(&text).ok()?;
    let tok = parsed.github_token.trim().to_string();
    if tok.is_empty() {
        None
    } else {
        Some(tok)
    }
}

fn save_custom_token(data_dir: &Path, token: &str) -> Result<(), String> {
    let path = auth_file_path(data_dir);
    let clean = token.trim();
    if clean.is_empty() {
        if path.exists() {
            let _ = fs::remove_file(&path);
        }
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create runs dir: {}", e))?;
    }
    let body = serde_json::to_string_pretty(&UpdateAuthFile {
        github_token: clean.to_string(),
    })
    .map_err(|e| e.to_string())?;
    fs::write(&path, format!("{}\n", body))
        .map_err(|e| format!("Failed to save update auth token: {}", e))
}

fn load_effective_config(data_dir: &Path) -> UpdateConfig {
    let raw = settings::load_update_config(data_dir);
    UpdateConfig {
        auto_check: raw.get("auto_check").and_then(|v| v.as_bool()).unwrap_or(true),
        auto_download: raw
            .get("auto_download")
            .and_then(|v| v.as_bool())
            .unwrap_or(true),
        include_prerelease: raw
            .get("include_prerelease")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        check_interval_hours: raw
            .get("check_interval_hours")
            .and_then(|v| v.as_u64())
            .unwrap_or(6)
            .clamp(1, 168),
        repo: raw
            .get("repo")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_string(),
        preferred_asset: raw
            .get("preferred_asset")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("setup_exe")
            .to_string(),
        skipped_version: raw
            .get("skipped_version")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_string(),
        has_custom_token: load_custom_token(data_dir).is_some(),
    }
}

fn resolve_target_repo(cfg: &UpdateConfig) -> String {
    if !cfg.repo.trim().is_empty() {
        if let Some(parsed) = parse_github_repo(&cfg.repo) {
            return parsed;
        }
    }
    default_github_repo()
}

fn load_persisted_state(data_dir: &Path) -> PersistedUpdateState {
    fs::read_to_string(state_file_path(data_dir))
        .ok()
        .and_then(|s| serde_json::from_str::<PersistedUpdateState>(&s).ok())
        .unwrap_or_default()
}

fn save_persisted_state(data_dir: &Path, snapshot: &UpdateStatusSnapshot) {
    let p = state_file_path(data_dir);
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let persisted = PersistedUpdateState {
        latest_version: snapshot.latest_version.clone(),
        release_tag: snapshot.release_tag.clone(),
        release_name: snapshot.release_name.clone(),
        release_notes: snapshot.release_notes.clone(),
        release_url: snapshot.release_url.clone(),
        published_at: snapshot.published_at.clone(),
        prerelease: snapshot.prerelease,
        asset: snapshot.asset.clone(),
        downloaded_path: snapshot.downloaded_path.clone(),
        verified_sha256: snapshot.verified_sha256.clone(),
        checksum_verified: snapshot.checksum_verified,
        last_checked_at: snapshot.last_checked_at.clone(),
        last_checked_unix: snapshot.last_checked_unix,
    };
    if let Ok(text) = serde_json::to_string_pretty(&persisted) {
        let _ = fs::write(&p, format!("{}\n", text));
    }
}

pub(crate) async fn probe_gh_cli_token() -> Option<String> {
    let mut cmd = tokio::process::Command::new("gh");
    cmd.args(["auth", "token"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = tokio::time::timeout(Duration::from_secs(4), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let tok = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if tok.is_empty() {
        None
    } else {
        Some(tok)
    }
}

fn cleanup_old_update_dirs(data_dir: &Path, keep_tag_dir: &str) {
    let root = updates_root_dir(data_dir);
    let Ok(entries) = fs::read_dir(&root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name == keep_tag_dir {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            let _ = fs::remove_dir_all(&path);
        } else {
            let _ = fs::remove_file(&path);
        }
    }
}

fn is_path_inside_updates_dir(data_dir: &Path, candidate: &Path) -> Result<PathBuf, String> {
    let root = updates_root_dir(data_dir);
    let canon_root = fs::canonicalize(&root)
        .map_err(|_| "更新包下载目录不存在，请先下载更新包".to_string())?;
    let canon_file = fs::canonicalize(candidate)
        .map_err(|_| "更新包文件不存在或已被移除，请重新下载".to_string())?;
    if !canon_file.starts_with(&canon_root) || !canon_file.is_file() {
        return Err("安全拦截：更新包路径不在受信任的下载目录内".to_string());
    }
    Ok(canon_file)
}

fn spawn_detached_installer(path: &Path, asset_kind: &str, silent: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if ext != "exe" && ext != "msi" {
            return Err(format!("不支持直接执行的更新包格式: .{}", ext));
        }

        let build_cmd = |flags: u32| -> std::process::Command {
            let mut cmd = if ext == "msi" {
                let mut c = std::process::Command::new("msiexec.exe");
                c.arg("/i").arg(path);
                if silent {
                    c.arg("/passive");
                }
                c
            } else {
                let mut c = std::process::Command::new(path);
                if silent && asset_kind == "setup_exe" {
                    c.arg("/S");
                }
                c
            };
            cmd.stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .creation_flags(flags);
            cmd
        };

        let breakaway_flags =
            CREATE_BREAKAWAY_FROM_JOB | DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
        match build_cmd(breakaway_flags).spawn() {
            Ok(_) => Ok(()),
            Err(_) => {
                // Fallback when running under a nested outer job object that disallows breakaway
                let fallback_flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
                build_cmd(fallback_flags)
                    .spawn()
                    .map(|_| ())
                    .map_err(|e| format!("无法启动安装程序: {}", e))
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        let _ = (asset_kind, silent);
        std::process::Command::new("open")
            .arg(path)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Failed to open installer: {}", e))
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let _ = (asset_kind, silent);
        std::process::Command::new("xdg-open")
            .arg(path)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Failed to open installer: {}", e))
    }
}

fn reveal_file_in_os(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(format!("/select,{}", path.to_string_lossy()))
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("无法打开资源管理器: {}", e))
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["-R"])
            .arg(path)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Failed to reveal file: {}", e))
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let dir = path.parent().unwrap_or(path);
        std::process::Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Failed to open directory: {}", e))
    }
}

pub struct UpdateManager {
    data_dir: PathBuf,
    events_tx: broadcast::Sender<Value>,
    current_version: String,
    api_base: String,
    allow_gh_cli: bool,
    state: Arc<RwLock<UpdateStatusSnapshot>>,
    download_cancel: Arc<StdMutex<Option<watch::Sender<bool>>>>,
    gh_token_cache: Arc<tokio::sync::Mutex<Option<Option<String>>>>,
}

impl UpdateManager {
    pub fn new(data_dir: PathBuf, events_tx: broadcast::Sender<Value>) -> Arc<Self> {
        let api_base = std::env::var("ORLO_UPDATE_API_BASE")
            .ok()
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_API_BASE.to_string());
        Self::new_with_options(
            data_dir,
            events_tx,
            current_app_version().to_string(),
            api_base,
            true,
        )
    }

    pub fn new_with_options(
        data_dir: PathBuf,
        events_tx: broadcast::Sender<Value>,
        current_version: String,
        api_base: String,
        allow_gh_cli: bool,
    ) -> Arc<Self> {
        let cfg = load_effective_config(&data_dir);
        let default_repo = default_github_repo();
        let repo = resolve_target_repo(&cfg);
        let persisted = load_persisted_state(&data_dir);

        let update_available = persisted
            .latest_version
            .as_deref()
            .map(|v| is_newer_version(&current_version, v))
            .unwrap_or(false);
        let skipped = update_available
            && persisted
                .latest_version
                .as_deref()
                .map(|v| !cfg.skipped_version.is_empty() && normalize_version_tag(v) == normalize_version_tag(&cfg.skipped_version))
                .unwrap_or(false);

        let mut downloaded_path = None;
        let mut verified_sha256 = None;
        let mut checksum_verified = false;
        let mut status = if persisted.last_checked_at.is_some() {
            if update_available {
                "available".to_string()
            } else {
                "up_to_date".to_string()
            }
        } else {
            "idle".to_string()
        };
        let mut downloaded_bytes = 0u64;
        let mut total_bytes = persisted.asset.as_ref().map(|a| a.size).unwrap_or(0);
        let mut progress_pct = 0.0f64;

        if update_available {
            if let Some(ref saved_path) = persisted.downloaded_path {
                let p = PathBuf::from(saved_path);
                if p.is_file() && is_path_inside_updates_dir(&data_dir, &p).is_ok() {
                    let meta_len = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
                    downloaded_path = Some(norm_slash(&p));
                    verified_sha256 = persisted.verified_sha256.clone();
                    checksum_verified = persisted.checksum_verified;
                    downloaded_bytes = meta_len;
                    if total_bytes == 0 {
                        total_bytes = meta_len;
                    }
                    progress_pct = 100.0;
                    status = "ready".to_string();
                }
            }
        }

        let initial = UpdateStatusSnapshot {
            status,
            current_version: current_version.clone(),
            repo,
            default_repo,
            auth_source: if cfg.has_custom_token {
                "token".to_string()
            } else if std::env::var("ORLO_GITHUB_TOKEN")
                .or_else(|_| std::env::var("GITHUB_TOKEN"))
                .or_else(|_| std::env::var("GH_TOKEN"))
                .ok()
                .filter(|s| !s.trim().is_empty())
                .is_some()
            {
                "env".to_string()
            } else {
                "none".to_string()
            },
            latest_version: persisted.latest_version,
            release_tag: persisted.release_tag,
            release_name: persisted.release_name,
            release_notes: persisted.release_notes,
            release_url: persisted.release_url,
            published_at: persisted.published_at,
            prerelease: persisted.prerelease,
            update_available,
            skipped,
            asset: persisted.asset,
            downloaded_bytes,
            total_bytes,
            progress_pct,
            speed_bps: 0,
            downloaded_path,
            verified_sha256,
            checksum_verified,
            last_checked_at: persisted.last_checked_at,
            last_checked_unix: persisted.last_checked_unix,
            error: None,
            config: cfg,
        };

        Arc::new(Self {
            data_dir,
            events_tx,
            current_version,
            api_base: api_base.trim_end_matches('/').to_string(),
            allow_gh_cli,
            state: Arc::new(RwLock::new(initial)),
            download_cancel: Arc::new(StdMutex::new(None)),
            gh_token_cache: Arc::new(tokio::sync::Mutex::new(None)),
        })
    }

    fn build_http_client(&self) -> Result<reqwest::Client, String> {
        reqwest::Client::builder()
            .user_agent(format!("{}/{}", USER_AGENT_PREFIX, self.current_version))
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| format!("Failed to initialize HTTP client: {}", e))
    }

    fn broadcast_snapshot(&self, snap: &UpdateStatusSnapshot) {
        if let Ok(val) = serde_json::to_value(snap) {
            let _ = self.events_tx.send(json!({
                "type": "app_update_state",
                "payload": val,
            }));
        }
    }

    pub async fn status(&self) -> UpdateStatusSnapshot {
        let cfg = load_effective_config(&self.data_dir);
        let mut st = self.state.write().await;
        st.config = cfg.clone();
        st.repo = resolve_target_repo(&cfg);
        st.skipped = st.update_available
            && st
                .latest_version
                .as_deref()
                .map(|v| {
                    !cfg.skipped_version.is_empty()
                        && normalize_version_tag(v) == normalize_version_tag(&cfg.skipped_version)
                })
                .unwrap_or(false);
        st.clone()
    }

    pub async fn update_config(&self, patch: UpdateConfigPatch) -> Result<UpdateStatusSnapshot, String> {
        if let Some(ref repo_raw) = patch.repo {
            let trimmed = repo_raw.trim();
            if !trimmed.is_empty() && parse_github_repo(trimmed).is_none() {
                return Err("仓库格式无效，请输入 owner/repo 或 GitHub 仓库链接".to_string());
            }
        }
        if let Some(ref tok) = patch.github_token {
            save_custom_token(&self.data_dir, tok)?;
        }

        let mut upd_patch = serde_json::Map::new();
        if let Some(v) = patch.auto_check {
            upd_patch.insert("auto_check".to_string(), json!(v));
        }
        if let Some(v) = patch.auto_download {
            upd_patch.insert("auto_download".to_string(), json!(v));
        }
        if let Some(v) = patch.include_prerelease {
            upd_patch.insert("include_prerelease".to_string(), json!(v));
        }
        if let Some(v) = patch.check_interval_hours {
            upd_patch.insert("check_interval_hours".to_string(), json!(v.clamp(1, 168)));
        }
        if let Some(ref v) = patch.repo {
            let norm = if v.trim().is_empty() {
                String::new()
            } else {
                parse_github_repo(v).unwrap_or_default()
            };
            upd_patch.insert("repo".to_string(), json!(norm));
        }
        if let Some(ref v) = patch.preferred_asset {
            upd_patch.insert("preferred_asset".to_string(), json!(v.trim()));
        }
        if let Some(ref v) = patch.skipped_version {
            upd_patch.insert("skipped_version".to_string(), json!(normalize_version_tag(v)));
        }
        if !upd_patch.is_empty() {
            settings::save_app_settings(&self.data_dir, &json!({ "update": upd_patch }));
        }

        let snap = self.status().await;
        self.broadcast_snapshot(&snap);
        Ok(snap)
    }

    async fn resolve_explicit_token(&self) -> (Option<String>, &'static str) {
        if let Some(tok) = load_custom_token(&self.data_dir) {
            return (Some(tok), "token");
        }
        for key in ["ORLO_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"] {
            if let Ok(val) = std::env::var(key) {
                let clean = val.trim().to_string();
                if !clean.is_empty() {
                    return (Some(clean), "env");
                }
            }
        }
        (None, "none")
    }

    async fn resolve_gh_cli_token(&self) -> Option<String> {
        if !self.allow_gh_cli {
            return None;
        }
        let mut guard = self.gh_token_cache.lock().await;
        if let Some(ref cached) = *guard {
            return cached.clone();
        }
        let probed = probe_gh_cli_token().await;
        *guard = Some(probed.clone());
        probed
    }

    async fn fetch_json_with_auth_fallback(
        &self,
        client: &reqwest::Client,
        url: &str,
    ) -> Result<(Value, &'static str), String> {
        let (explicit_tok, explicit_src) = self.resolve_explicit_token().await;
        let send_once = |tok: Option<&str>| {
            let mut req = client
                .get(url)
                .header("Accept", "application/vnd.github+json")
                .header("X-GitHub-Api-Version", "2022-11-28");
            if let Some(t) = tok {
                req = req.bearer_auth(t);
            }
            req.send()
        };

        let resp = send_once(explicit_tok.as_deref())
            .await
            .map_err(|e| format!("无法连接发布服务器: {}", e))?;

        let status = resp.status();
        if status.is_success() {
            let val: Value = resp
                .json()
                .await
                .map_err(|e| format!("解析发布信息失败: {}", e))?;
            return Ok((val, explicit_src));
        }

        // Private GitHub repos return 404/401/403 to unauthenticated requests.
        // Automatically retry with local `gh auth token` when no explicit token was configured.
        if explicit_tok.is_none() && matches!(status.as_u16(), 401 | 403 | 404) {
            if let Some(gh_tok) = self.resolve_gh_cli_token().await {
                let retry = send_once(Some(&gh_tok))
                    .await
                    .map_err(|e| format!("无法连接发布服务器: {}", e))?;
                if retry.status().is_success() {
                    let val: Value = retry
                        .json()
                        .await
                        .map_err(|e| format!("解析发布信息失败: {}", e))?;
                    return Ok((val, "gh_cli"));
                }
                let code = retry.status().as_u16();
                return Err(format!("GitHub Releases API 返回 HTTP {}", code));
            }
        }

        if status.as_u16() == 404 {
            return Err("未找到发布版本或仓库为私有（请登录 gh CLI 或在更新设置中填入 GitHub Token）".to_string());
        }
        if status.as_u16() == 403 {
            return Err("GitHub API 请求受限（HTTP 403），可配置 GitHub Token 提高额度".to_string());
        }
        Err(format!("GitHub Releases API 返回 HTTP {}", status.as_u16()))
    }

    async fn fetch_asset_response(
        &self,
        client: &reqwest::Client,
        primary_url: &str,
        accept: &str,
        token: Option<&str>,
    ) -> Result<reqwest::Response, String> {
        let primary_host = Url::parse(primary_url)
            .ok()
            .and_then(|u| u.host_str().map(str::to_ascii_lowercase));
        let mut current_url = primary_url.to_string();

        for hop in 0..=MAX_REDIRECT_HOPS {
            let cur_host = Url::parse(&current_url)
                .ok()
                .and_then(|u| u.host_str().map(str::to_ascii_lowercase));
            let same_origin_host = primary_host.is_some() && cur_host == primary_host;

            let mut req = client.get(&current_url);
            if hop == 0 || same_origin_host {
                req = req.header("Accept", accept);
                if let Some(t) = token {
                    req = req.bearer_auth(t);
                }
            }

            let resp = req
                .send()
                .await
                .map_err(|e| format!("下载请求失败: {}", e))?;
            let status = resp.status();
            if status.is_redirection() {
                let loc = resp
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| "重定向响应缺少 Location 头".to_string())?;
                let next_url = if loc.starts_with("http://") || loc.starts_with("https://") {
                    loc.to_string()
                } else {
                    Url::parse(&current_url)
                        .and_then(|base| base.join(loc))
                        .map(|u| u.to_string())
                        .map_err(|e| format!("无效的重定向地址: {}", e))?
                };
                current_url = next_url;
                continue;
            }
            if !status.is_success() {
                return Err(format!("下载更新包失败（HTTP {}）", status.as_u16()));
            }
            return Ok(resp);
        }

        Err("下载更新包重定向次数过多".to_string())
    }

    async fn resolve_download_token(&self, preferred_auth_source: &str) -> Option<String> {
        let (explicit, _) = self.resolve_explicit_token().await;
        if explicit.is_some() {
            return explicit;
        }
        if preferred_auth_source == "gh_cli" {
            return self.resolve_gh_cli_token().await;
        }
        None
    }

    async fn fetch_sha256_from_sums_asset(
        &self,
        client: &reqwest::Client,
        sums_asset: &GithubAssetDto,
        target_name: &str,
        token: Option<&str>,
    ) -> Option<String> {
        let primary = sums_asset
            .url
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or(sums_asset.browser_download_url.as_deref())?;
        let resp = self
            .fetch_asset_response(client, primary, "application/octet-stream", token)
            .await
            .ok()?;
        let bytes = resp.bytes().await.ok()?;
        if bytes.len() > MAX_CHECKSUM_FILE_BYTES {
            return None;
        }
        let text = String::from_utf8_lossy(&bytes);
        parse_sha256sums_for_file(&text, target_name)
    }

    pub async fn check_for_updates(
        self: &Arc<Self>,
        opts: CheckUpdateOptions,
    ) -> UpdateStatusSnapshot {
        let cfg = load_effective_config(&self.data_dir);
        let repo = resolve_target_repo(&cfg);
        let should_auto_download = opts.auto_download.unwrap_or(cfg.auto_download);
        let ignore_skipped = opts.ignore_skipped.unwrap_or(false);

        {
            let mut st = self.state.write().await;
            if st.status == "downloading" || st.status == "verifying" {
                return st.clone();
            }
            st.status = "checking".to_string();
            st.repo = repo.clone();
            st.config = cfg.clone();
            st.error = None;
            self.broadcast_snapshot(&st);
        }

        let client = match self.build_http_client() {
            Ok(c) => c,
            Err(err) => return self.record_error(err).await,
        };

        let endpoint = if cfg.include_prerelease {
            format!("{}/repos/{}/releases?per_page=10", self.api_base, repo)
        } else {
            format!("{}/repos/{}/releases/latest", self.api_base, repo)
        };

        let (payload, auth_src) = match self.fetch_json_with_auth_fallback(&client, &endpoint).await {
            Ok(v) => v,
            Err(err) => {
                append_log_entry(
                    &self.data_dir,
                    "WARNING",
                    "workflow.updater",
                    &format!("Update check failed for {}: {}", repo, err),
                );
                return self.record_error(err).await;
            }
        };

        let release: Option<GithubReleaseDto> = if cfg.include_prerelease {
            serde_json::from_value::<Vec<GithubReleaseDto>>(payload)
                .ok()
                .and_then(|list| list.into_iter().find(|r| !r.draft && !r.tag_name.trim().is_empty()))
        } else {
            serde_json::from_value::<GithubReleaseDto>(payload).ok()
        };

        let Some(rel) = release else {
            return self
                .record_error("无法解析 GitHub Release 响应数据".to_string())
                .await;
        };

        let now_iso = utc_now_iso();
        let now_unix = unix_now_secs();
        let latest_ver = normalize_version_tag(&rel.tag_name);
        let update_available = is_newer_version(&self.current_version, &latest_ver);
        let skipped = update_available
            && !cfg.skipped_version.is_empty()
            && normalize_version_tag(&cfg.skipped_version) == latest_ver;

        let target_os = std::env::consts::OS;
        let mapped_assets: Vec<ReleaseAssetInfo> = rel
            .assets
            .iter()
            .filter_map(|a| {
                let kind = classify_asset_kind(&a.name, target_os)?;
                Some(ReleaseAssetInfo {
                    id: a.id,
                    name: a.name.clone(),
                    size: a.size,
                    content_type: a
                        .content_type
                        .clone()
                        .unwrap_or_else(|| "application/octet-stream".to_string()),
                    api_url: a.url.clone().unwrap_or_default(),
                    browser_download_url: a.browser_download_url.clone().unwrap_or_default(),
                    expected_sha256: parse_digest_sha256(a.digest.as_deref()),
                    kind: kind.to_string(),
                })
            })
            .collect();

        let mut selected_asset =
            select_release_asset_for_os(&mapped_assets, target_os, &cfg.preferred_asset);

        // If the selected asset has no built-in GitHub `digest`, try SHA256SUMS.txt in the same release.
        if let Some(ref mut asset) = selected_asset {
            if asset.expected_sha256.is_none() {
                if let Some(sums) = rel.assets.iter().find(|a| {
                    let low = a.name.to_ascii_lowercase();
                    low == "sha256sums.txt" || (low.contains("sha256") && low.ends_with(".txt"))
                }) {
                    let dl_tok = self.resolve_download_token(auth_src).await;
                    asset.expected_sha256 = self
                        .fetch_sha256_from_sums_asset(&client, sums, &asset.name, dl_tok.as_deref())
                        .await;
                }
            }
        }

        // Check whether this exact release package is already downloaded & verified on disk.
        let mut ready_path: Option<String> = None;
        let mut verified_hash: Option<String> = None;
        let mut checksum_verified = false;
        let mut downloaded_bytes = 0u64;
        if update_available {
            if let Some(ref asset) = selected_asset {
                if let (Some(safe_tag), Some(safe_name)) = (
                    sanitize_path_segment(&rel.tag_name),
                    sanitize_path_segment(&asset.name),
                ) {
                    let candidate = updates_root_dir(&self.data_dir)
                        .join(&safe_tag)
                        .join(&safe_name);
                    if candidate.is_file() {
                        let meta_len = fs::metadata(&candidate).map(|m| m.len()).unwrap_or(0);
                        let valid = if let Some(ref expected) = asset.expected_sha256 {
                            let c = candidate.clone();
                            let exp = expected.clone();
                            match tokio::task::spawn_blocking(move || sha256_file_hex(&c)).await {
                                Ok(Ok(actual)) if actual.eq_ignore_ascii_case(&exp) => {
                                    verified_hash = Some(actual);
                                    checksum_verified = true;
                                    true
                                }
                                _ => false,
                            }
                        } else {
                            asset.size == 0 || meta_len == asset.size
                        };
                        if valid {
                            ready_path = Some(norm_slash(&candidate));
                            downloaded_bytes = meta_len;
                        }
                    }
                }
            }
        }

        let next_status = if !update_available {
            "up_to_date".to_string()
        } else if ready_path.is_some() {
            "ready".to_string()
        } else {
            "available".to_string()
        };
        let total_bytes = selected_asset.as_ref().map(|a| a.size).unwrap_or(0);
        let progress_pct = if ready_path.is_some() { 100.0 } else { 0.0 };

        let snap = {
            let mut st = self.state.write().await;
            st.status = next_status.clone();
            st.repo = repo.clone();
            st.auth_source = auth_src.to_string();
            st.latest_version = Some(latest_ver.clone());
            st.release_tag = Some(rel.tag_name.clone());
            st.release_name = rel
                .name
                .clone()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| Some(rel.tag_name.clone()));
            st.release_notes = rel.body.clone();
            st.release_url = rel.html_url.clone();
            st.published_at = rel.published_at.clone();
            st.prerelease = rel.prerelease;
            st.update_available = update_available;
            st.skipped = skipped;
            st.asset = selected_asset.clone();
            st.downloaded_bytes = downloaded_bytes;
            st.total_bytes = total_bytes;
            st.progress_pct = progress_pct;
            st.speed_bps = 0;
            st.downloaded_path = ready_path.clone();
            st.verified_sha256 = verified_hash;
            st.checksum_verified = checksum_verified;
            st.last_checked_at = Some(now_iso);
            st.last_checked_unix = Some(now_unix);
            st.error = None;
            st.config = cfg.clone();
            save_persisted_state(&self.data_dir, &st);
            self.broadcast_snapshot(&st);
            st.clone()
        };

        append_log_entry(
            &self.data_dir,
            "INFO",
            "workflow.updater",
            &format!(
                "Update check ok: repo={} current={} latest={} status={}",
                repo, self.current_version, latest_ver, snap.status
            ),
        );

        if update_available
            && ready_path.is_none()
            && selected_asset.is_some()
            && should_auto_download
            && (!skipped || ignore_skipped)
        {
            if let Ok(dl_snap) = self.start_download_background().await {
                return dl_snap;
            }
        }

        snap
    }

    async fn record_error(&self, err: String) -> UpdateStatusSnapshot {
        let mut st = self.state.write().await;
        st.status = "error".to_string();
        st.error = Some(err);
        st.speed_bps = 0;
        self.broadcast_snapshot(&st);
        st.clone()
    }

    /// Starts downloading the discovered release package in a background task and returns
    /// immediately with `status = "downloading"` (or `"ready"` if already cached).
    pub async fn start_download_background(
        self: &Arc<Self>,
    ) -> Result<UpdateStatusSnapshot, String> {
        let (tag, asset, auth_src) = {
            let mut st = self.state.write().await;
            if st.status == "downloading" || st.status == "verifying" {
                return Ok(st.clone());
            }
            if st.status == "ready" {
                if let Some(ref p) = st.downloaded_path {
                    if Path::new(p).is_file() {
                        return Ok(st.clone());
                    }
                }
            }
            if !st.update_available {
                return Err("当前已是最新版本，无需下载更新包".to_string());
            }
            let Some(asset) = st.asset.clone() else {
                return Err("该 Release 中未找到适配当前平台的安装包资产".to_string());
            };
            let tag = st
                .release_tag
                .clone()
                .or_else(|| st.latest_version.clone())
                .ok_or_else(|| "缺少目标发布版本号".to_string())?;
            st.status = "downloading".to_string();
            st.downloaded_bytes = 0;
            st.total_bytes = asset.size;
            st.progress_pct = 0.0;
            st.speed_bps = 0;
            st.error = None;
            self.broadcast_snapshot(&st);
            (tag, asset, st.auth_source.clone())
        };

        let (cancel_tx, cancel_rx) = watch::channel(false);
        {
            let mut guard = self
                .download_cancel
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(prev) = guard.replace(cancel_tx) {
                let _ = prev.send(true);
            }
        }

        let this = Arc::clone(self);
        tokio::spawn(async move {
            let _ = this.run_download_task(tag, asset, auth_src, cancel_rx).await;
        });

        Ok(self.status().await)
    }

    /// Runs the download synchronously to completion (used by deterministic tests and callers
    /// that want to await completion directly).
    pub async fn download_and_wait(self: &Arc<Self>) -> Result<UpdateStatusSnapshot, String> {
        let (tag, asset, auth_src) = {
            let mut st = self.state.write().await;
            if !st.update_available {
                return Err("当前已是最新版本，无需下载更新包".to_string());
            }
            let Some(asset) = st.asset.clone() else {
                return Err("该 Release 中未找到适配当前平台的安装包资产".to_string());
            };
            let tag = st
                .release_tag
                .clone()
                .or_else(|| st.latest_version.clone())
                .ok_or_else(|| "缺少目标发布版本号".to_string())?;
            st.status = "downloading".to_string();
            st.downloaded_bytes = 0;
            st.total_bytes = asset.size;
            st.progress_pct = 0.0;
            st.speed_bps = 0;
            st.error = None;
            self.broadcast_snapshot(&st);
            (tag, asset, st.auth_source.clone())
        };
        let (cancel_tx, cancel_rx) = watch::channel(false);
        {
            let mut guard = self
                .download_cancel
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            *guard = Some(cancel_tx);
        }
        self.run_download_task(tag, asset, auth_src, cancel_rx).await
    }

    async fn run_download_task(
        self: &Arc<Self>,
        tag: String,
        asset: ReleaseAssetInfo,
        auth_src: String,
        mut cancel_rx: watch::Receiver<bool>,
    ) -> Result<UpdateStatusSnapshot, String> {
        let safe_tag = sanitize_path_segment(&tag)
            .ok_or_else(|| "非法的 Release 标签名".to_string())?;
        let safe_name = sanitize_path_segment(&asset.name)
            .ok_or_else(|| "非法的更新包文件名".to_string())?;

        let target_dir = updates_root_dir(&self.data_dir).join(&safe_tag);
        if let Err(e) = fs::create_dir_all(&target_dir) {
            let msg = format!("无法创建更新缓存目录: {}", e);
            self.record_error(msg.clone()).await;
            return Err(msg);
        }

        let final_path = target_dir.join(&safe_name);
        let part_path = target_dir.join(format!("{}.part", safe_name));

        let client = match self.build_http_client() {
            Ok(c) => c,
            Err(e) => {
                self.record_error(e.clone()).await;
                return Err(e);
            }
        };

        let token = self.resolve_download_token(&auth_src).await;
        // Prefer GitHub Asset API URL (supports both public & private repos via Accept: octet-stream),
        // falling back to browser_download_url if api_url is absent.
        let primary_url = if !asset.api_url.trim().is_empty() {
            asset.api_url.as_str()
        } else {
            asset.browser_download_url.as_str()
        };
        if primary_url.is_empty() {
            let msg = "更新包缺少有效下载地址".to_string();
            self.record_error(msg.clone()).await;
            return Err(msg);
        }

        let resp = match self
            .fetch_asset_response(&client, primary_url, "application/octet-stream", token.as_deref())
            .await
        {
            Ok(r) => r,
            Err(e) => {
                self.record_error(e.clone()).await;
                return Err(e);
            }
        };

        let total_bytes = resp.content_length().unwrap_or(asset.size);
        let mut file = match tokio::fs::File::create(&part_path).await {
            Ok(f) => f,
            Err(e) => {
                let msg = format!("无法创建临时下载文件: {}", e);
                self.record_error(msg.clone()).await;
                return Err(msg);
            }
        };

        let mut stream = resp.bytes_stream();
        let mut hasher = Sha256::new();
        let mut downloaded: u64 = 0;
        let started_at = Instant::now();
        let mut last_emit = Instant::now();
        let mut last_pct_emitted = -1.0f64;

        loop {
            tokio::select! {
                _ = cancel_rx.changed() => {
                    if *cancel_rx.borrow() {
                        drop(file);
                        let _ = tokio::fs::remove_file(&part_path).await;
                        let mut st = self.state.write().await;
                        st.status = "available".to_string();
                        st.downloaded_bytes = 0;
                        st.progress_pct = 0.0;
                        st.speed_bps = 0;
                        st.error = None;
                        self.broadcast_snapshot(&st);
                        return Ok(st.clone());
                    }
                }
                next_chunk = stream.next() => {
                    match next_chunk {
                        Some(Ok(chunk)) => {
                            if let Err(e) = file.write_all(&chunk).await {
                                drop(file);
                                let _ = tokio::fs::remove_file(&part_path).await;
                                let msg = format!("写入更新包失败: {}", e);
                                self.record_error(msg.clone()).await;
                                return Err(msg);
                            }
                            hasher.update(&chunk);
                            downloaded += chunk.len() as u64;

                            let pct = if total_bytes > 0 {
                                ((downloaded as f64 / total_bytes as f64) * 100.0).min(100.0)
                            } else {
                                0.0
                            };
                            let elapsed_ms = last_emit.elapsed().as_millis() as u64;
                            if elapsed_ms >= PROGRESS_EMIT_INTERVAL_MS || (pct - last_pct_emitted).abs() >= 2.0 {
                                last_emit = Instant::now();
                                last_pct_emitted = pct;
                                let total_secs = started_at.elapsed().as_secs_f64().max(0.05);
                                let speed = (downloaded as f64 / total_secs) as u64;
                                let mut st = self.state.write().await;
                                st.status = "downloading".to_string();
                                st.downloaded_bytes = downloaded;
                                st.total_bytes = total_bytes.max(downloaded);
                                st.progress_pct = (pct * 10.0).round() / 10.0;
                                st.speed_bps = speed;
                                self.broadcast_snapshot(&st);
                            }
                        }
                        Some(Err(e)) => {
                            drop(file);
                            let _ = tokio::fs::remove_file(&part_path).await;
                            let msg = format!("下载流中断: {}", e);
                            self.record_error(msg.clone()).await;
                            return Err(msg);
                        }
                        None => break,
                    }
                }
            }
        }

        if let Err(e) = file.flush().await {
            drop(file);
            let _ = tokio::fs::remove_file(&part_path).await;
            let msg = format!("刷新下载缓存失败: {}", e);
            self.record_error(msg.clone()).await;
            return Err(msg);
        }
        drop(file);

        {
            let mut st = self.state.write().await;
            st.status = "verifying".to_string();
            st.downloaded_bytes = downloaded;
            st.total_bytes = total_bytes.max(downloaded);
            st.progress_pct = 100.0;
            st.speed_bps = 0;
            self.broadcast_snapshot(&st);
        }

        let actual_sha256 = bytes_to_hex(hasher.finalize().as_slice());
        let checksum_verified = if let Some(ref expected) = asset.expected_sha256 {
            if !actual_sha256.eq_ignore_ascii_case(expected) {
                let _ = tokio::fs::remove_file(&part_path).await;
                let msg = format!(
                    "SHA-256 校验失败，已删除损坏文件（预期 {}，实际 {}）",
                    &expected[..expected.len().min(12)],
                    &actual_sha256[..12]
                );
                append_log_entry(&self.data_dir, "ERROR", "workflow.updater", &msg);
                self.record_error(msg.clone()).await;
                return Err(msg);
            }
            true
        } else {
            false
        };

        if final_path.exists() {
            let _ = tokio::fs::remove_file(&final_path).await;
        }
        if let Err(e) = tokio::fs::rename(&part_path, &final_path).await {
            let _ = tokio::fs::remove_file(&part_path).await;
            let msg = format!("保存更新包失败: {}", e);
            self.record_error(msg.clone()).await;
            return Err(msg);
        }

        cleanup_old_update_dirs(&self.data_dir, &safe_tag);

        let final_norm = norm_slash(&final_path);
        let snap = {
            let mut st = self.state.write().await;
            st.status = "ready".to_string();
            st.downloaded_bytes = downloaded;
            st.total_bytes = total_bytes.max(downloaded);
            st.progress_pct = 100.0;
            st.speed_bps = 0;
            st.downloaded_path = Some(final_norm.clone());
            st.verified_sha256 = Some(actual_sha256);
            st.checksum_verified = checksum_verified;
            st.error = None;
            save_persisted_state(&self.data_dir, &st);
            self.broadcast_snapshot(&st);
            st.clone()
        };

        append_log_entry(
            &self.data_dir,
            "INFO",
            "workflow.updater",
            &format!(
                "Downloaded update package {} ({} bytes, sha256_verified={})",
                final_norm, downloaded, checksum_verified
            ),
        );

        Ok(snap)
    }

    pub async fn cancel_download(&self) -> UpdateStatusSnapshot {
        let tx = {
            self.download_cancel
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
        };
        if let Some(sender) = tx {
            let _ = sender.send(true);
        }
        let mut st = self.state.write().await;
        if st.status == "downloading" {
            st.status = "available".to_string();
            st.downloaded_bytes = 0;
            st.progress_pct = 0.0;
            st.speed_bps = 0;
            self.broadcast_snapshot(&st);
        }
        st.clone()
    }

    pub async fn install_downloaded(&self, silent: bool) -> Result<Value, String> {
        let (path_str, expected_sha, asset_kind) = {
            let st = self.state.read().await;
            let p = st
                .downloaded_path
                .clone()
                .ok_or_else(|| "尚未下载更新包，请先下载后再安装".to_string())?;
            let exp = st.asset.as_ref().and_then(|a| a.expected_sha256.clone());
            let kind = st
                .asset
                .as_ref()
                .map(|a| a.kind.clone())
                .unwrap_or_else(|| "setup_exe".to_string());
            (p, exp, kind)
        };

        let canon = is_path_inside_updates_dir(&self.data_dir, Path::new(&path_str))?;
        if let Some(exp) = expected_sha {
            let check_path = canon.clone();
            let actual = tokio::task::spawn_blocking(move || sha256_file_hex(&check_path))
                .await
                .map_err(|e| e.to_string())??;
            if !actual.eq_ignore_ascii_case(&exp) {
                return Err("安装前 SHA-256 复核失败，文件可能已被篡改，请重新下载".to_string());
            }
        }

        let launch_path = canon.clone();
        let launch_kind = asset_kind.clone();
        tokio::task::spawn_blocking(move || spawn_detached_installer(&launch_path, &launch_kind, silent))
            .await
            .map_err(|e| e.to_string())??;

        let should_quit_desktop = matches!(
            asset_kind.as_str(),
            "setup_exe" | "msi" | "dmg" | "pkg" | "appimage"
        );
        {
            let mut st = self.state.write().await;
            st.status = "installing".to_string();
            self.broadcast_snapshot(&st);
        }
        append_log_entry(
            &self.data_dir,
            "INFO",
            "workflow.updater",
            &format!("Launched update installer: {}", norm_slash(&canon)),
        );

        Ok(json!({
            "ok": true,
            "launched": true,
            "path": norm_slash(&canon),
            "asset_kind": asset_kind,
            "should_quit_desktop": should_quit_desktop,
        }))
    }

    pub async fn reveal_downloaded(&self) -> Result<Value, String> {
        let path_str = {
            let st = self.state.read().await;
            st.downloaded_path
                .clone()
                .ok_or_else(|| "尚未下载更新包".to_string())?
        };
        let canon = is_path_inside_updates_dir(&self.data_dir, Path::new(&path_str))?;
        let target = canon.clone();
        tokio::task::spawn_blocking(move || reveal_file_in_os(&target))
            .await
            .map_err(|e| e.to_string())??;
        Ok(json!({ "ok": true, "path": norm_slash(&canon) }))
    }

    /// Background periodic check & auto-download loop (skipped under `--test-mode` and `cfg!(test)`).
    pub async fn run_background_loop(
        self: Arc<Self>,
        mut shutdown_rx: watch::Receiver<bool>,
    ) {
        // Let startup settle for 8s before first background check.
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    return;
                }
            }
            _ = tokio::time::sleep(Duration::from_secs(8)) => {}
        }

        let mut ticker = tokio::time::interval(Duration::from_secs(300));
        loop {
            let cfg = load_effective_config(&self.data_dir);
            if cfg.auto_check {
                let last_unix = self.state.read().await.last_checked_unix.unwrap_or(0);
                let interval_secs = (cfg.check_interval_hours.clamp(1, 168) * 3600) as i64;
                if unix_now_secs().saturating_sub(last_unix) >= interval_secs {
                    let _ = self
                        .check_for_updates(CheckUpdateOptions {
                            auto_download: Some(cfg.auto_download),
                            ignore_skipped: Some(false),
                        })
                        .await;
                }
            }

            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                _ = ticker.tick() => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_parsing_and_ordering() {
        assert!(is_newer_version("2.0.19", "v2.0.20"));
        assert!(is_newer_version("2.0.19", "2.1.0"));
        assert!(is_newer_version("2.0.19-rc.1", "2.0.19"));
        assert!(is_newer_version("2.0.19-rc.1", "2.0.19-rc.2"));
        assert!(!is_newer_version("2.0.19", "2.0.19"));
        assert!(!is_newer_version("2.0.19", "2.0.18"));
        assert!(!is_newer_version("2.0.19", "2.0.19-rc.9"));
        assert!(!is_newer_version("2.0.19", "not-a-version"));
    }

    #[test]
    fn parse_github_repo_accepts_slug_and_urls_rejects_bad_input() {
        assert_eq!(
            parse_github_repo("SamyiHu/orlo"),
            Some("SamyiHu/orlo".to_string())
        );
        assert_eq!(
            parse_github_repo("https://github.com/SamyiHu/orlo.git"),
            Some("SamyiHu/orlo".to_string())
        );
        assert_eq!(
            parse_github_repo("git@github.com:SamyiHu/orlo.git"),
            Some("SamyiHu/orlo".to_string())
        );
        assert_eq!(parse_github_repo("../evil/repo"), None);
        assert_eq!(parse_github_repo("only-one-part"), None);
        assert_eq!(parse_github_repo(""), None);
    }

    #[test]
    fn select_windows_assets_respects_preference_and_ignores_checksums() {
        let raw_names = [
            "SHA256SUMS.txt",
            "Orlo_2.0.20_x64-setup.exe",
            "Orlo_2.0.20_x64_en-US.msi",
            "orlo-v2.0.20-windows-x64.exe",
        ];
        let assets: Vec<ReleaseAssetInfo> = raw_names
            .iter()
            .filter_map(|name| {
                let kind = classify_asset_kind(name, "windows")?;
                Some(ReleaseAssetInfo {
                    id: Some(1),
                    name: name.to_string(),
                    size: 1024,
                    content_type: "application/octet-stream".to_string(),
                    api_url: String::new(),
                    browser_download_url: String::new(),
                    expected_sha256: None,
                    kind: kind.to_string(),
                })
            })
            .collect();

        assert_eq!(assets.len(), 3);
        assert_eq!(
            select_release_asset_for_os(&assets, "windows", "setup_exe")
                .map(|a| a.name),
            Some("Orlo_2.0.20_x64-setup.exe".to_string())
        );
        assert_eq!(
            select_release_asset_for_os(&assets, "windows", "msi")
                .map(|a| a.name),
            Some("Orlo_2.0.20_x64_en-US.msi".to_string())
        );
        assert_eq!(
            select_release_asset_for_os(&assets, "windows", "cli_exe")
                .map(|a| a.name),
            Some("orlo-v2.0.20-windows-x64.exe".to_string())
        );
    }

    #[test]
    fn parse_sha256sums_handles_standard_and_binary_marker() {
        let hash_a = "a".repeat(64);
        let hash_b = "b".repeat(64);
        let sums = format!(
            "{}  Orlo_2.0.20_x64-setup.exe\n{} *dist/Orlo_2.0.20_x64_en-US.msi\n",
            hash_a, hash_b
        );
        assert_eq!(
            parse_sha256sums_for_file(&sums, "Orlo_2.0.20_x64-setup.exe"),
            Some(hash_a)
        );
        assert_eq!(
            parse_sha256sums_for_file(&sums, "Orlo_2.0.20_x64_en-US.msi"),
            Some(hash_b)
        );
        assert_eq!(parse_sha256sums_for_file(&sums, "missing.exe"), None);
    }
}
