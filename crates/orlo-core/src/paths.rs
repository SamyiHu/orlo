//! Shared data directory, workspace pointer, web dist, and path normalization helpers.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};

fn same_dir_path(a: &Path, b: &Path) -> bool {
    let ca = std::fs::canonicalize(a).unwrap_or_else(|_| a.to_path_buf());
    let cb = std::fs::canonicalize(b).unwrap_or_else(|_| b.to_path_buf());
    let na = norm_slash(&ca).trim_end_matches('/').to_string();
    let nb = norm_slash(&cb).trim_end_matches('/').to_string();
    #[cfg(target_os = "windows")]
    {
        na.eq_ignore_ascii_case(&nb)
    }
    #[cfg(not(target_os = "windows"))]
    {
        na == nb
    }
}

fn standalone_app_data_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var("LOCALAPPDATA")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(|local_app| PathBuf::from(local_app).join("Orlo"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

/// Returns `true` when `dir` is a packaged desktop install directory or the standalone
/// `%LOCALAPPDATA%\Orlo` fallback directory. Those directories may contain auto-seeded
/// `registry/` + `workflows/` folders, so they must NEVER be mistaken for a source repo
/// checkout (`cwd_repo_root`) that overrides `workspace_pointer.json`.
fn is_app_install_or_standalone_dir(dir: &Path) -> bool {
    if dir.join("orlo-desktop.exe").is_file()
        || dir.join("uninstall.exe").is_file()
        || dir.join("workflow-ade.exe").is_file()
        || dir.join("workspace_pointer.json").is_file()
    {
        return true;
    }
    if let Some(standalone) = standalone_app_data_dir() {
        if same_dir_path(dir, &standalone) {
            return true;
        }
    }
    false
}

fn looks_like_repo_root(dir: &Path) -> bool {
    if is_app_install_or_standalone_dir(dir) {
        return false;
    }
    dir.join("registry").is_dir() && dir.join("workflows").is_dir()
}

fn find_repo_root_upwards(start: &Path) -> Option<PathBuf> {
    let mut cur = Some(start);
    while let Some(dir) = cur {
        if looks_like_repo_root(dir) {
            return Some(dir.to_path_buf());
        }
        cur = dir.parent();
    }
    None
}

/// Resolution result for `data_dir`, exposing both the chosen path and *why* it was chosen
/// so `wf health`, `wf workspace show`, and Settings diagnostics can surface drift clearly.
#[derive(Debug, Clone, serde::Serialize)]
pub struct DataDirResolution {
    pub path: PathBuf,
    pub source: &'static str,
    pub pointer_file: Option<PathBuf>,
    pub pointer_configured: bool,
    pub warning: Option<String>,
}

/// Returns the canonical per-user pointer file path that lets Desktop and CLI launched
/// from any working directory share the exact same `data_dir`.
///
/// Honors `ORLO_POINTER_FILE` (used by tests and custom portable setups).
pub fn pointer_file_path() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("ORLO_POINTER_FILE")
        .or_else(|_| std::env::var("WORKFLOW_ADE_POINTER_FILE"))
    {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            let trimmed = local_app.trim();
            if !trimmed.is_empty() {
                return Some(
                    PathBuf::from(trimmed)
                        .join("Orlo")
                        .join("workspace_pointer.json"),
                );
            }
        }
        None
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                return Some(
                    PathBuf::from(trimmed)
                        .join("Orlo")
                        .join("workspace_pointer.json"),
                );
            }
        }
        let home = user_home_dir();
        if home != "." {
            return Some(
                PathBuf::from(home)
                    .join(".config")
                    .join("Orlo")
                    .join("workspace_pointer.json"),
            );
        }
        None
    }
}

fn legacy_pointer_file_path() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            let trimmed = local_app.trim();
            if !trimmed.is_empty() {
                return Some(
                    PathBuf::from(trimmed)
                        .join("WorkflowADE")
                        .join("workspace_pointer.json"),
                );
            }
        }
        None
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                return Some(
                    PathBuf::from(trimmed)
                        .join("WorkflowADE")
                        .join("workspace_pointer.json"),
                );
            }
        }
        let home = user_home_dir();
        if home != "." {
            return Some(
                PathBuf::from(home)
                    .join(".config")
                    .join("WorkflowADE")
                    .join("workspace_pointer.json"),
            );
        }
        None
    }
}

fn read_pointer_from_file(ptr_file: &Path) -> Option<(PathBuf, PathBuf)> {
    let raw = std::fs::read_to_string(ptr_file).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let target = val
        .get("data_dir")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let p = PathBuf::from(target);
    if p.is_dir() {
        Some((ptr_file.to_path_buf(), p))
    } else {
        None
    }
}

/// Reads the persisted workspace pointer if configured and pointing to an existing directory.
/// Falls back to legacy `WorkflowADE/workspace_pointer.json` when no custom env override is set
/// and `Orlo/workspace_pointer.json` does not exist yet.
/// Under `#[cfg(test)]`, skips the real user pointer unless `ORLO_POINTER_FILE` is set
/// so unit tests remain hermetic.
pub fn read_workspace_pointer() -> Option<(PathBuf, PathBuf)> {
    let has_env_override = std::env::var_os("ORLO_POINTER_FILE").is_some()
        || std::env::var_os("WORKFLOW_ADE_POINTER_FILE").is_some();
    if cfg!(test) && !has_env_override {
        return None;
    }
    if let Some(ptr_file) = pointer_file_path() {
        if let Some(found) = read_pointer_from_file(&ptr_file) {
            return Some(found);
        }
    }
    if !has_env_override {
        if let Some(legacy_ptr) = legacy_pointer_file_path() {
            if let Some(found) = read_pointer_from_file(&legacy_ptr) {
                return Some(found);
            }
        }
    }
    None
}

/// Persists `target_dir` into the global workspace pointer file so Desktop and CLI
/// resolve to the exact same `data_dir` regardless of launch directory.
pub fn write_workspace_pointer(target_dir: &Path) -> Result<PathBuf, String> {
    if !target_dir.is_dir() {
        return Err(format!(
            "target data_dir does not exist or is not a directory: {}",
            target_dir.display()
        ));
    }
    let ptr_file = pointer_file_path()
        .ok_or_else(|| "cannot determine workspace pointer file path on this platform".to_string())?;
    if let Some(parent) = ptr_file.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create pointer parent dir: {}", e))?;
    }
    let canon = std::fs::canonicalize(target_dir).unwrap_or_else(|_| target_dir.to_path_buf());
    let payload = json!({
        "data_dir": norm_slash(&canon),
        "updated_at": crate::settings::utc_now_iso(),
    });
    let text = serde_json::to_string_pretty(&payload).unwrap_or_default() + "\n";
    std::fs::write(&ptr_file, text)
        .map_err(|e| format!("failed to write workspace pointer file: {}", e))?;
    Ok(ptr_file)
}

/// Removes the persisted workspace pointer file if present.
pub fn clear_workspace_pointer() -> Result<bool, String> {
    let Some(ptr_file) = pointer_file_path() else {
        return Ok(false);
    };
    if !ptr_file.exists() {
        return Ok(false);
    }
    std::fs::remove_file(&ptr_file)
        .map_err(|e| format!("failed to remove workspace pointer file: {}", e))?;
    Ok(true)
}

/// Resolves the runtime data directory immediately at startup along with source metadata.
///
/// Priority (first hit wins):
/// 1. `ORLO_DATA_DIR` env var (explicit override / test sandbox)
/// 2. `ORLO_ROOT` env var (existing dir; written by `wf sync` into MCP configs)
/// 3. Current working directory walking upwards for a repo root (`registry/` + `workflows/`)
/// 4. Persisted global pointer file (`workspace_pointer.json`, set via `wf workspace use <dir>`)
/// 5. Dev/test builds ONLY (`debug_assertions` or `test`): `CARGO_MANIFEST_DIR` upwards
///    (intentionally excluded from `--release` binaries so packaged builds never bind to a dev checkout)
/// 6. `%LOCALAPPDATA%\Orlo` standalone app data dir (auto-seeded)
/// 7. Fallback: current directory
pub fn resolve_initial_data_dir_with_info() -> DataDirResolution {
    let cwd = std::env::current_dir().ok();
    resolve_data_dir_with_cwd(cwd.as_deref())
}

fn resolve_data_dir_with_cwd(cwd: Option<&Path>) -> DataDirResolution {
    let ptr_file = pointer_file_path();
    let ptr_target = read_workspace_pointer();
    let pointer_configured = ptr_target.is_some();

    if let Ok(env_dir) = std::env::var("ORLO_DATA_DIR")
        .or_else(|_| std::env::var("WORKFLOW_ADE_DATA_DIR"))
    {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return DataDirResolution {
                path: PathBuf::from(trimmed),
                source: "env:ORLO_DATA_DIR",
                pointer_file: ptr_file,
                pointer_configured,
                warning: None,
            };
        }
    }
    if let Ok(env_root) = std::env::var("ORLO_ROOT")
        .or_else(|_| std::env::var("WORKFLOW_ROOT"))
    {
        let trimmed = env_root.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_dir() {
                return DataDirResolution {
                    path: p,
                    source: "env:ORLO_ROOT",
                    pointer_file: ptr_file,
                    pointer_configured,
                    warning: None,
                };
            }
        }
    }

    // Walk up from current_dir (covers `wf.exe serve/run` invoked inside a repo checkout)
    if let Some(dir) = cwd {
        if let Some(root) = find_repo_root_upwards(dir) {
            return DataDirResolution {
                path: root,
                source: "cwd_repo_root",
                pointer_file: ptr_file,
                pointer_configured,
                warning: None,
            };
        }
    }

    // Explicit pinned workspace pointer (aligns Desktop shortcut + CLI run from external project dirs)
    if let Some((pf, target)) = ptr_target {
        return DataDirResolution {
            path: target,
            source: "pointer_file",
            pointer_file: Some(pf),
            pointer_configured: true,
            warning: None,
        };
    }

    // Dev/test builds only: walk up from compile-time CARGO_MANIFEST_DIR.
    // Release binaries MUST NOT silently point back to the build machine's source tree.
    #[cfg(any(debug_assertions, test))]
    {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        if let Some(root) = find_repo_root_upwards(&manifest_dir) {
            return DataDirResolution {
                path: root,
                source: "dev_cargo_manifest",
                pointer_file: ptr_file,
                pointer_configured,
                warning: None,
            };
        }
    }

    // Fallback to per-user app data dir for bundled desktop installs outside a repo checkout
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        let trimmed = local_app.trim();
        if !trimmed.is_empty() {
            let candidate = PathBuf::from(trimmed).join("Orlo");
            if !candidate.exists() {
                for sub in ["runs", "workflows", "registry", "knowledge"] {
                    let _ = std::fs::create_dir_all(candidate.join(sub));
                }
            }
            if candidate.is_dir() {
                seed_clean_user_data_dir(&candidate);
                return DataDirResolution {
                    path: candidate,
                    source: "local_app_data",
                    pointer_file: ptr_file,
                    pointer_configured: false,
                    warning: Some(
                        "Using fallback %LOCALAPPDATA%\\Orlo (no repo in cwd and no workspace pointer set). Run `orlo workspace use <repo_dir>` if you want Desktop and CLI to share a repo workspace."
                            .to_string(),
                    ),
                };
            }
        }
    }

    DataDirResolution {
        path: cwd
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from(".")),
        source: "cwd_fallback",
        pointer_file: ptr_file,
        pointer_configured,
        warning: Some("Fell back to current working directory as data_dir.".to_string()),
    }
}

/// Resolves the runtime data directory immediately at startup.
pub fn resolve_initial_data_dir() -> PathBuf {
    resolve_initial_data_dir_with_info().path
}

/// Prefers `desktop-tauri/dist` when present (Batch 9 layout), else falls back to `runtime/web/dist`.
pub fn get_web_dist_dir(data_dir: &Path) -> PathBuf {
    let tauri_dist = data_dir.join("desktop-tauri").join("dist");
    if tauri_dist.join("index.html").is_file() {
        return tauri_dist;
    }
    data_dir.join("runtime").join("web").join("dist")
}

/// Normalizes Windows backslashes to forward slashes and strips the `\\?\` canonical prefix.
pub fn norm_slash(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    s.strip_prefix("//?/").unwrap_or(&s).to_string()
}

pub fn user_home_dir() -> String {
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string())
}

/// Seeds clean standalone desktop installs (`%LOCALAPPDATA%\Orlo`) with generic default
/// ACP/CLI registry and a zero-LLM quickstart workflow when those files are missing.
pub fn seed_clean_user_data_dir(data_dir: &Path) {
    let reg_dir = data_dir.join("registry");
    let wf_dir = data_dir.join("workflows");
    let _ = std::fs::create_dir_all(&reg_dir);
    let _ = std::fs::create_dir_all(&wf_dir);
    let _ = std::fs::create_dir_all(data_dir.join("runs"));
    let _ = std::fs::create_dir_all(data_dir.join("knowledge"));

    let harnesses_path = reg_dir.join("harnesses.json");
    if !harnesses_path.is_file() {
        let default_json = crate::acp::default_harnesses_registry_json();
        if let Ok(pretty) = serde_json::to_string_pretty(&default_json) {
            let _ = std::fs::write(&harnesses_path, pretty);
        }
    }

    // Seed a single generic quickstart demo workflow only when `workflows/` has no `.graph.json` yet
    let has_any_graph = std::fs::read_dir(&wf_dir)
        .ok()
        .map(|rd| {
            rd.flatten().any(|e| {
                e.file_name()
                    .to_str()
                    .map(|n| n.ends_with(".graph.json"))
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false);
    if !has_any_graph {
        let demo_path = wf_dir.join("quickstart_demo.graph.json");
        let demo_json = crate::acp::default_quickstart_graph_json();
        if let Ok(pretty) = serde_json::to_string_pretty(&demo_json) {
            let _ = std::fs::write(&demo_path, pretty);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    struct EnvRestore(Vec<(&'static str, Option<String>)>);
    impl Drop for EnvRestore {
        fn drop(&mut self) {
            for (k, v) in &self.0 {
                match v {
                    Some(val) => std::env::set_var(k, val),
                    None => std::env::remove_var(k),
                }
            }
        }
    }

    #[test]
    fn workspace_pointer_write_read_clear_and_env_override() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _restore = EnvRestore(vec![
            ("ORLO_POINTER_FILE", std::env::var("ORLO_POINTER_FILE").ok()),
            ("ORLO_DATA_DIR", std::env::var("ORLO_DATA_DIR").ok()),
            ("ORLO_ROOT", std::env::var("ORLO_ROOT").ok()),
        ]);

        let tmp = std::env::temp_dir().join(format!("ade_ptr_{}", uuid::Uuid::new_v4().simple()));
        let target = tmp.join("pinned_repo");
        let ptr = tmp.join("pointer/workspace_pointer.json");
        std::fs::create_dir_all(target.join("registry")).unwrap();
        std::fs::create_dir_all(target.join("workflows")).unwrap();

        std::env::set_var("ORLO_POINTER_FILE", &ptr);
        std::env::remove_var("ORLO_DATA_DIR");
        std::env::remove_var("ORLO_ROOT");

        assert!(read_workspace_pointer().is_none());
        let written = write_workspace_pointer(&target).unwrap();
        assert_eq!(written, ptr);

        let (pf, read_target) = read_workspace_pointer().expect("pointer should read back");
        assert_eq!(pf, ptr);
        assert_eq!(
            norm_slash(&std::fs::canonicalize(&read_target).unwrap()),
            norm_slash(&std::fs::canonicalize(&target).unwrap())
        );

        // When launched from a non-repo cwd (e.g. Desktop shortcut or external FT folder),
        // pointer_file wins deterministically!
        let outside_cwd = tmp.join("some_external_project");
        std::fs::create_dir_all(&outside_cwd).unwrap();
        let ptr_res = resolve_data_dir_with_cwd(Some(&outside_cwd));
        assert_eq!(ptr_res.source, "pointer_file");
        assert_eq!(
            norm_slash(&std::fs::canonicalize(&ptr_res.path).unwrap()),
            norm_slash(&std::fs::canonicalize(&target).unwrap())
        );

        // Explicit ORLO_DATA_DIR still beats pointer_file
        let override_dir = tmp.join("env_override");
        std::fs::create_dir_all(&override_dir).unwrap();
        std::env::set_var("ORLO_DATA_DIR", &override_dir);
        let res = resolve_initial_data_dir_with_info();
        assert_eq!(res.source, "env:ORLO_DATA_DIR");
        assert_eq!(res.path, override_dir);
        assert!(res.pointer_configured);

        // Clear removes pointer cleanly
        assert_eq!(clear_workspace_pointer().unwrap(), true);
        assert!(read_workspace_pointer().is_none());
        assert_eq!(clear_workspace_pointer().unwrap(), false);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn pointer_file_beats_seeded_install_dir_cwd() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _restore = EnvRestore(vec![
            ("ORLO_POINTER_FILE", std::env::var("ORLO_POINTER_FILE").ok()),
            ("ORLO_DATA_DIR", std::env::var("ORLO_DATA_DIR").ok()),
            ("ORLO_ROOT", std::env::var("ORLO_ROOT").ok()),
        ]);

        let tmp = std::env::temp_dir().join(format!(
            "orlo_install_ptr_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let install_dir = tmp.join("Orlo");
        let pinned_repo = tmp.join("user_repo");
        std::fs::create_dir_all(pinned_repo.join("registry")).unwrap();
        std::fs::create_dir_all(pinned_repo.join("workflows")).unwrap();

        // Simulate first-run seeding inside NSIS install directory (%LOCALAPPDATA%\Orlo),
        // which creates registry/ + workflows/ alongside orlo-desktop.exe and workspace_pointer.json.
        seed_clean_user_data_dir(&install_dir);
        std::fs::write(install_dir.join("orlo-desktop.exe"), b"").unwrap();
        let ptr = install_dir.join("workspace_pointer.json");

        std::env::set_var("ORLO_POINTER_FILE", &ptr);
        std::env::remove_var("ORLO_DATA_DIR");
        std::env::remove_var("ORLO_ROOT");
        write_workspace_pointer(&pinned_repo).unwrap();

        // Launching Orlo desktop from its install dir MUST honor pointer_file instead of
        // mistaking the seeded install dir for a cwd_repo_root.
        assert!(!looks_like_repo_root(&install_dir));
        let res = resolve_data_dir_with_cwd(Some(&install_dir));
        assert_eq!(res.source, "pointer_file");
        assert_eq!(
            norm_slash(&std::fs::canonicalize(&res.path).unwrap()),
            norm_slash(&std::fs::canonicalize(&pinned_repo).unwrap())
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
