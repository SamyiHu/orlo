//! Orlo pure-Rust standalone CLI (`orlo.exe`).
//!
//! Zero Python required. Calls `init_process_guard()` at startup so any spawned ACP/shell child
//! processes are automatically terminated by the OS if `orlo.exe` exits or crashes.

use orlo_core::bots::BotManager;
use orlo_core::engine::RunEngine;
use orlo_core::harness_evo::{self, EvolveMode, EvolveOptions};
use orlo_core::ir::{self, CreateWorkflowInput};
use orlo_core::mcp_stdio;
use orlo_core::orchestrator::OrchestratorManager;
use orlo_core::paths::{
    clear_workspace_pointer, norm_slash, resolve_initial_data_dir_with_info,
    write_workspace_pointer,
};
use orlo_core::process_guard::init_process_guard;
use orlo_core::program::{self, ConveneBoardInput, DispatchProgramOpts, ProgramCreateInput};
use orlo_core::settings::NotifierManager;
use orlo_core::store::{self, RunRecord};
use orlo_core::supervisor::SupervisorManager;
use orlo_core::swarm::SwarmEngine;
use orlo_core::workspace::{add_readonly_root, remove_readonly_root, TrustedWorkspaceRoots};
use orlo_core::{git, mcp, mock_acp, sync, workflows};
use orlo_server::{
    bind_sync, is_loopback_upstream, start_on_listener, ServerConfig, StaticUpstream,
    UpstreamTarget,
};
use serde_json::{json, Map, Value};
use std::fs;
use std::io::{self, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::broadcast;

fn copy_dir_recursive_shallow(src: &Path, dst: &Path, skip_names: &[&str]) {
    if !src.is_dir() {
        return;
    }
    let _ = fs::create_dir_all(dst);
    let Ok(rd) = fs::read_dir(src) else {
        return;
    };
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if skip_names.iter().any(|s| s.eq_ignore_ascii_case(&name)) {
            continue;
        }
        let sp = entry.path();
        let dp = dst.join(&name);
        if sp.is_dir() {
            copy_dir_recursive_shallow(&sp, &dp, skip_names);
        } else if sp.is_file() {
            let _ = fs::copy(&sp, &dp);
        }
    }
}

/// Prepares a completely isolated sandbox `data_dir` under the OS temp folder so
/// `orlo serve --test-mode` NEVER reads or writes the user's real `runs/runtime.db`
/// or `registry/local.overrides.json`.
fn prepare_test_mode_sandbox(source_root: &Path) -> Result<PathBuf, String> {
    let ts_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let sandbox = std::env::temp_dir().join(format!(
        "orlo-test-mode-{}-{}",
        std::process::id(),
        ts_ms
    ));
    fs::create_dir_all(sandbox.join("runs"))
        .map_err(|e| format!("Failed to create test sandbox runs dir: {}", e))?;
    fs::create_dir_all(sandbox.join("registry"))
        .map_err(|e| format!("Failed to create test sandbox registry dir: {}", e))?;
    let _ = fs::write(sandbox.join(".orlo-test-mode"), "1\n");

    // Copy read-only template definitions without touching user local overrides or runtime DB
    copy_dir_recursive_shallow(&source_root.join("workflows"), &sandbox.join("workflows"), &[]);
    copy_dir_recursive_shallow(&source_root.join("knowledge"), &sandbox.join("knowledge"), &[]);
    copy_dir_recursive_shallow(&source_root.join("plugins"), &sandbox.join("plugins"), &[]);
    copy_dir_recursive_shallow(
        &source_root.join("registry"),
        &sandbox.join("registry"),
        &["local.overrides.json"],
    );

    // Seed two clean isolated sample directories inside the temp sandbox
    let sample_git = sandbox.join("sample-projects").join("demo-git-repo");
    let sample_plain = sandbox.join("sample-projects").join("demo-plain-folder");
    let _ = fs::create_dir_all(&sample_git);
    let _ = fs::write(sample_git.join("README.md"), "# Demo Git Repo (Test Mode)\n");
    let init_ok = std::process::Command::new("git")
        .args(["init"])
        .current_dir(&sample_git)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    if init_ok {
        let _ = std::process::Command::new("git")
            .args(["checkout", "-B", "main"])
            .current_dir(&sample_git)
            .output();
        let _ = std::process::Command::new("git")
            .args(["config", "user.email", "demo@orlo.local"])
            .current_dir(&sample_git)
            .output();
        let _ = std::process::Command::new("git")
            .args(["config", "user.name", "Orlo Demo"])
            .current_dir(&sample_git)
            .output();
        let _ = std::process::Command::new("git")
            .args(["add", "README.md"])
            .current_dir(&sample_git)
            .output();
        let _ = std::process::Command::new("git")
            .args(["commit", "-m", "Initial demo commit"])
            .current_dir(&sample_git)
            .output();
    } else {
        let _ = fs::create_dir_all(sample_git.join(".git"));
        let _ = fs::write(sample_git.join(".git").join("HEAD"), "ref: refs/heads/main\n");
    }
    let _ = fs::create_dir_all(&sample_plain);
    let _ = fs::write(sample_plain.join("notes.txt"), "Demo plain folder (Test Mode)\n");

    let overrides = json!({
        "projects": [
            {
                "id": "demo-git-repo",
                "name": "Demo Git Repo",
                "description": "Isolated test-mode sample git repository",
                "path": sample_git.to_string_lossy().replace('\\', "/"),
                "default_branch": "main",
                "quick_actions": []
            },
            {
                "id": "demo-plain-folder",
                "name": "Demo Plain Folder",
                "description": "Isolated test-mode non-git folder",
                "path": sample_plain.to_string_lossy().replace('\\', "/"),
                "default_branch": "main",
                "quick_actions": []
            }
        ]
    });
    let _ = fs::write(
        sandbox.join("registry").join("local.overrides.json"),
        serde_json::to_string_pretty(&overrides).unwrap_or_else(|_| "{}".to_string()),
    );
    Ok(sandbox)
}

fn next_flag_val(args: &[String], i: &mut usize, flag: &str) -> String {
    if *i + 1 >= args.len() {
        eprintln!("Missing value for {}", flag);
        std::process::exit(2);
    }
    *i += 1;
    args[*i].clone()
}

fn parse_kv_pairs(pairs: &[String]) -> Result<Map<String, Value>, String> {
    let mut out = Map::new();
    for item in pairs {
        let Some((k, v)) = item.split_once('=') else {
            return Err(format!("Expected key=value, got: {}", item));
        };
        let parsed = serde_json::from_str::<Value>(v).unwrap_or_else(|_| Value::String(v.to_string()));
        out.insert(k.to_string(), parsed);
    }
    Ok(out)
}

fn print_run(run: &RunRecord) {
    println!("Run ID   : {}", run.run_id);
    println!("Workflow : {}", run.workflow_id);
    println!("Status   : {}", run.status);
    println!("Summary  : {}", run.summary);
    println!("Steps    :");
    for s in &run.steps {
        let dur = s
            .duration_ms
            .map(|d| format!("{}ms", d))
            .unwrap_or_else(|| "-".to_string());
        println!("  - [{}] {} ({}, {})", s.risk, s.step_id, s.status, dur);
        if let Some(ref err) = s.error {
            println!("      error: {}", err);
        }
    }
    if run.suspend_info.is_object()
        && !run
            .suspend_info
            .as_object()
            .map(|m| m.is_empty())
            .unwrap_or(true)
    {
        println!("Suspend  :");
        println!("  {}", run.suspend_info);
    }
    if !run.artifacts.is_empty() {
        println!("Artifacts:");
        for a in &run.artifacts {
            println!("  - {} -> {}", a.name, a.path);
        }
    }
}

fn build_engine(root: PathBuf) -> (Arc<RunEngine>, Arc<SupervisorManager>, Arc<BotManager>) {
    build_engine_with_readonly_roots(root, Vec::new())
}

fn build_engine_with_readonly_roots(
    root: PathBuf,
    extra_readonly_roots: Vec<PathBuf>,
) -> (Arc<RunEngine>, Arc<SupervisorManager>, Arc<BotManager>) {
    let (tx, _) = broadcast::channel(64);
    let sup = SupervisorManager::new(root.clone(), tx.clone());
    let swarm = Arc::new(SwarmEngine::new());
    let notifier = Arc::new(NotifierManager::new(root.clone()));
    let engine = RunEngine::new_with_readonly_roots(
        root.clone(),
        Arc::clone(&sup),
        swarm,
        tx.clone(),
        extra_readonly_roots,
    );
    let bots = BotManager::new(root, Arc::clone(&engine), Arc::clone(&sup), notifier, tx);
    (engine, sup, bots)
}

fn extract_root_and_args(raw: Vec<String>) -> (Option<PathBuf>, Vec<String>) {
    let mut root: Option<PathBuf> = None;
    let mut rest: Vec<String> = Vec::new();
    let mut i = 1;
    while i < raw.len() {
        if raw[i] == "--root" && i + 1 < raw.len() {
            root = Some(PathBuf::from(&raw[i + 1]));
            i += 2;
            continue;
        }
        rest.push(raw[i].clone());
        i += 1;
    }
    (root, rest)
}

fn confirm_interactive(prompt: &str) -> bool {
    print!("{} [y/N]: ", prompt);
    let _ = io::stdout().flush();
    let mut line = String::new();
    if io::stdin().read_line(&mut line).is_err() {
        return false;
    }
    matches!(line.trim().to_ascii_lowercase().as_str(), "y" | "yes")
}

#[tokio::main]
async fn main() {
    let _ = init_process_guard();
    let raw: Vec<String> = std::env::args().collect();
    let (global_root, args) = extract_root_and_args(raw);
    let cmd = args.first().map(String::as_str).unwrap_or("help");
    let sub = if args.len() > 1 { &args[1..] } else { &[] };
    let resolved_info = resolve_initial_data_dir_with_info();
    let (data_dir, data_dir_source) = match global_root {
        Some(r) => (r, "cli_root"),
        None => (resolved_info.path.clone(), resolved_info.source),
    };

    match cmd {
        "health" => {
            let trusted = TrustedWorkspaceRoots::load(&data_dir, &[]);
            println!(
                "{}",
                json!({
                    "status": "ok",
                    "engine": "rust-native",
                    "data_dir": norm_slash(&data_dir),
                    "data_dir_exists": data_dir.is_dir(),
                    "data_dir_source": data_dir_source,
                    "pointer_file": resolved_info.pointer_file.as_deref().map(norm_slash),
                    "pointer_configured": resolved_info.pointer_configured,
                    "warning": if data_dir_source == "cli_root" { None } else { resolved_info.warning.clone() },
                    "cwd": std::env::current_dir().ok().map(|p| norm_slash(&p)),
                    "env": {
                        "WORKFLOW_ADE_DATA_DIR": std::env::var("WORKFLOW_ADE_DATA_DIR").ok(),
                        "ORLO_ROOT": std::env::var("ORLO_ROOT").ok(),
                        "ORLO_ALLOWED_READONLY_ROOTS": std::env::var("ORLO_ALLOWED_READONLY_ROOTS").ok(),
                    },
                    "workspace_policy_enforced": true,
                    "trusted_readonly_roots": trusted.readonly_roots.iter().map(|p| norm_slash(p)).collect::<Vec<_>>(),
                    "trusted_writable_roots": trusted.writable_roots.iter().map(|p| norm_slash(p)).collect::<Vec<_>>(),
                })
            );
        }
        "workspace" => {
            let action = sub.first().map(String::as_str).unwrap_or("show");
            match action {
                "show" => {
                    let trusted = TrustedWorkspaceRoots::load(&data_dir, &[]);
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&json!({
                            "data_dir": norm_slash(&data_dir),
                            "data_dir_source": data_dir_source,
                            "pointer_file": resolved_info.pointer_file.as_deref().map(norm_slash),
                            "pointer_configured": resolved_info.pointer_configured,
                            "warning": if data_dir_source == "cli_root" { None } else { resolved_info.warning.clone() },
                            "trusted_readonly_roots": trusted.readonly_roots.iter().map(|p| norm_slash(p)).collect::<Vec<_>>(),
                            "trusted_writable_roots": trusted.writable_roots.iter().map(|p| norm_slash(p)).collect::<Vec<_>>(),
                        }))
                        .unwrap_or_default()
                    );
                }
                "use" => {
                    let Some(target) = sub.get(1) else {
                        eprintln!("Usage: orlo workspace use <dir>");
                        std::process::exit(2);
                    };
                    match write_workspace_pointer(Path::new(target)) {
                        Ok(pf) => {
                            println!(
                                "{}",
                                serde_json::to_string_pretty(&json!({
                                    "ok": true,
                                    "data_dir": norm_slash(&fs::canonicalize(target).unwrap_or_else(|_| PathBuf::from(target))),
                                    "pointer_file": norm_slash(&pf),
                                }))
                                .unwrap_or_default()
                            );
                        }
                        Err(e) => {
                            eprintln!("Error: {}", e);
                            std::process::exit(1);
                        }
                    }
                }
                "clear" => match clear_workspace_pointer() {
                    Ok(removed) => {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&json!({
                                "ok": true,
                                "removed": removed,
                            }))
                            .unwrap_or_default()
                        );
                    }
                    Err(e) => {
                        eprintln!("Error: {}", e);
                        std::process::exit(1);
                    }
                },
                "allow-read" => {
                    let Some(target) = sub.get(1) else {
                        eprintln!("Usage: orlo workspace allow-read <dir>");
                        std::process::exit(2);
                    };
                    match add_readonly_root(&data_dir, target) {
                        Ok(res) => println!("{}", serde_json::to_string_pretty(&res).unwrap_or_default()),
                        Err(e) => {
                            eprintln!("Error: {}", e);
                            std::process::exit(1);
                        }
                    }
                }
                "revoke-read" => {
                    let Some(target) = sub.get(1) else {
                        eprintln!("Usage: orlo workspace revoke-read <dir>");
                        std::process::exit(2);
                    };
                    match remove_readonly_root(&data_dir, target) {
                        Ok(res) => println!("{}", serde_json::to_string_pretty(&res).unwrap_or_default()),
                        Err(e) => {
                            eprintln!("Error: {}", e);
                            std::process::exit(1);
                        }
                    }
                }
                _ => {
                    eprintln!("Usage: orlo workspace <show | use <dir> | clear | allow-read <dir> | revoke-read <dir>>");
                    std::process::exit(2);
                }
            }
        }
        "mock-acp" => {
            mock_acp::serve_stdio().await;
        }
        "mcp" => {
            mcp_stdio::serve_stdio(data_dir).await;
        }
        "sync" => {
            let mut target = "all".to_string();
            let mut dry_run = false;
            let mut i = 0;
            while i < sub.len() {
                match sub[i].as_str() {
                    "--target" => target = next_flag_val(sub, &mut i, "--target"),
                    "--dry-run" => dry_run = true,
                    other => {
                        eprintln!("Unknown flag: {}", other);
                        std::process::exit(2);
                    }
                }
                i += 1;
            }
            let report = sync::sync_harnesses(&data_dir, &target, dry_run);
            println!("{}", serde_json::to_string_pretty(&report).unwrap_or_default());
        }
        "list" => {
            let as_json = sub.iter().any(|s| s == "--json");
            let wfs = ir::list_workflows_metadata(&data_dir);
            if as_json {
                println!("{}", serde_json::to_string_pretty(&wfs).unwrap_or_else(|_| "[]".into()));
                return;
            }
            println!("Workflows:");
            for w in &wfs {
                let id = w["id"].as_str().unwrap_or("");
                let ver = w["version"].as_str().unwrap_or("");
                let name = w["name"].as_str().unwrap_or("");
                let desc = w["description"].as_str().unwrap_or("");
                let steps_desc = w["steps"]
                    .as_array()
                    .map(|arr| {
                        arr.iter()
                            .map(|s| {
                                format!(
                                    "{}[{}]",
                                    s["id"].as_str().unwrap_or(""),
                                    s["risk"].as_str().unwrap_or("L0")
                                )
                            })
                            .collect::<Vec<_>>()
                            .join(" -> ")
                    })
                    .unwrap_or_default();
                println!("  - {} (v{}): {}", id, ver, name);
                if !desc.is_empty() {
                    println!("      {}", desc);
                }
                println!("      Steps: {}", steps_desc);
            }
            let tools = mcp::load_tools_merged(&data_dir);
            if !tools.is_empty() {
                println!("\nRegistered Tools:");
                for (tid, tcfg) in &tools {
                    let desc = tcfg.get("description").and_then(|v| v.as_str()).unwrap_or("");
                    let url = tcfg.get("web_url").and_then(|v| v.as_str()).unwrap_or("-");
                    println!("  - {}: {} (web={})", tid, desc, url);
                }
            }
        }
        "new" => {
            let Some(wid) = sub.first().cloned() else {
                eprintln!("Usage: orlo new <workflow_id> [--name <name>] [--description <desc>] [--tool <id>] [--overwrite]");
                std::process::exit(2);
            };
            let mut name = wid.clone();
            let mut description = String::new();
            let mut tools_used = Vec::new();
            let mut overwrite = false;
            let mut i = 1;
            while i < sub.len() {
                match sub[i].as_str() {
                    "--name" => name = next_flag_val(sub, &mut i, "--name"),
                    "--description" => description = next_flag_val(sub, &mut i, "--description"),
                    "--tool" => tools_used.push(next_flag_val(sub, &mut i, "--tool")),
                    "--overwrite" => overwrite = true,
                    other => {
                        eprintln!("Unknown flag: {}", other);
                        std::process::exit(2);
                    }
                }
                i += 1;
            }
            match ir::scaffold_workflow(
                &data_dir,
                CreateWorkflowInput {
                    workflow_id: wid,
                    name,
                    description,
                    steps: Vec::new(),
                    tools_used,
                    overwrite,
                },
            ) {
                Ok(res) => {
                    println!("Created workflow: {}", res["file_path"].as_str().unwrap_or(""));
                    println!("Run immediately: orlo run {}", res["workflow_id"].as_str().unwrap_or(""));
                }
                Err(e) => {
                    eprintln!("Error: {}", e.message);
                    std::process::exit(1);
                }
            }
        }
        "run" => {
            let Some(wid) = sub.first().cloned() else {
                eprintln!("Usage: orlo run <workflow_id> [-p k=v] [--params-json <json>] [--allow-read <dir>] [--json]");
                std::process::exit(2);
            };
            let mut kv_pairs = Vec::new();
            let mut params_json: Option<String> = None;
            let mut allow_read_dirs: Vec<PathBuf> = Vec::new();
            let mut as_json = false;
            let mut i = 1;
            while i < sub.len() {
                match sub[i].as_str() {
                    "-p" | "--param" => kv_pairs.push(next_flag_val(sub, &mut i, "-p")),
                    "--params-json" => params_json = Some(next_flag_val(sub, &mut i, "--params-json")),
                    "--allow-read" => allow_read_dirs.push(PathBuf::from(next_flag_val(sub, &mut i, "--allow-read"))),
                    "--json" => as_json = true,
                    other => {
                        eprintln!("Unknown flag: {}", other);
                        std::process::exit(2);
                    }
                }
                i += 1;
            }
            let mut params = Map::new();
            if let Some(raw_json) = params_json {
                match serde_json::from_str::<Value>(&raw_json) {
                    Ok(Value::Object(m)) => params.extend(m),
                    _ => {
                        eprintln!("--params-json must be a JSON object");
                        std::process::exit(2);
                    }
                }
            }
            match parse_kv_pairs(&kv_pairs) {
                Ok(m) => params.extend(m),
                Err(e) => {
                    eprintln!("{}", e);
                    std::process::exit(2);
                }
            }
            let (engine, _sup, _bots) = build_engine_with_readonly_roots(data_dir, allow_read_dirs);
            let p_opt = if params.is_empty() { None } else { Some(Value::Object(params)) };
            match engine.start_and_execute(&wid, p_opt, "cli").await {
                Ok(run) => {
                    if as_json {
                        println!("{}", serde_json::to_string_pretty(&run).unwrap_or_default());
                    } else {
                        print_run(&run);
                        if run.status == "WAITING_HUMAN" {
                            println!("\n[L2 Gate] Review and run: orlo approve {}", run.run_id);
                        } else if run.status == "WAITING_AI" {
                            println!("\n[WAITING_AI] Inspect or retry: orlo retry {} -p key=value", run.run_id);
                        }
                    }
                    if !matches!(run.status.as_str(), "SUCCEEDED" | "WAITING_HUMAN" | "WAITING_AI") {
                        std::process::exit(1);
                    }
                }
                Err(e) => {
                    eprintln!("Error: {}", e.message);
                    std::process::exit(1);
                }
            }
        }
        "runs" => {
            let mut limit = 15usize;
            let mut status: Option<String> = None;
            let mut as_json = false;
            let mut i = 0;
            while i < sub.len() {
                match sub[i].as_str() {
                    "--limit" => {
                        limit = next_flag_val(sub, &mut i, "--limit").parse().unwrap_or(15);
                    }
                    "--status" => status = Some(next_flag_val(sub, &mut i, "--status")),
                    "--json" => as_json = true,
                    other => {
                        eprintln!("Unknown flag: {}", other);
                        std::process::exit(2);
                    }
                }
                i += 1;
            }
            let runs = store::list_runs(&data_dir, limit, status.as_deref()).unwrap_or_default();
            if as_json {
                println!("{}", serde_json::to_string_pretty(&runs).unwrap_or_else(|_| "[]".into()));
            } else {
                for r in runs {
                    println!("{} | {:22} | {:13} | {}", r.run_id, r.workflow_id, r.status, r.summary);
                }
            }
        }
        "inspect" => {
            let Some(rid) = sub.first().cloned() else {
                eprintln!("Usage: orlo inspect <run_id> [--ai-view] [--json]");
                std::process::exit(2);
            };
            let ai_view = sub.iter().any(|s| s == "--ai-view");
            let as_json = sub.iter().any(|s| s == "--json") || ai_view;
            let (engine, _, _) = build_engine(data_dir.clone());
            match store::get_run(&data_dir, &rid) {
                Ok(Some(run)) => {
                    if ai_view {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&engine.build_ai_view(&run))
                                .unwrap_or_default()
                        );
                    } else if as_json {
                        println!("{}", serde_json::to_string_pretty(&run).unwrap_or_default());
                    } else {
                        print_run(&run);
                    }
                }
                Ok(None) => {
                    eprintln!("Run not found: {}", rid);
                    std::process::exit(1);
                }
                Err(e) => {
                    eprintln!("Error: {}", e);
                    std::process::exit(1);
                }
            }
        }
        "approve" => {
            let Some(rid) = sub.first().cloned() else {
                eprintln!("Usage: orlo approve <run_id> [--reject] [--note <text>] [--yes]");
                std::process::exit(2);
            };
            let mut reject = false;
            let mut yes = false;
            let mut note = String::new();
            let mut i = 1;
            while i < sub.len() {
                match sub[i].as_str() {
                    "--reject" => reject = true,
                    "--yes" | "-y" => yes = true,
                    "--note" => note = next_flag_val(sub, &mut i, "--note"),
                    other => {
                        eprintln!("Unknown flag: {}", other);
                        std::process::exit(2);
                    }
                }
                i += 1;
            }
            let action = if reject { "reject" } else { "approve" };
            if !yes && !confirm_interactive(&format!("Confirm L2 human {} for run '{}'", action, rid)) {
                eprintln!("Aborted (pass --yes to skip interactive prompt).");
                std::process::exit(1);
            }
            let (engine, _, _) = build_engine(data_dir);
            match engine
                .approve_human_gate(&rid, !reject, Some(action), &note, None, "human")
                .await
            {
                Ok(run) => print_run(&run),
                Err(e) => {
                    eprintln!("Error: {}", e.message);
                    std::process::exit(1);
                }
            }
        }
        "retry" => {
            let Some(rid) = sub.first().cloned() else {
                eprintln!("Usage: orlo retry <run_id> [-p k=v] [--patch-json <json>] [--diagnosis <text>]");
                std::process::exit(2);
            };
            let mut kv_pairs = Vec::new();
            let mut patch_json: Option<String> = None;
            let mut diagnosis = String::new();
            let mut i = 1;
            while i < sub.len() {
                match sub[i].as_str() {
                    "-p" | "--param" => kv_pairs.push(next_flag_val(sub, &mut i, "-p")),
                    "--patch-json" => patch_json = Some(next_flag_val(sub, &mut i, "--patch-json")),
                    "--diagnosis" => diagnosis = next_flag_val(sub, &mut i, "--diagnosis"),
                    other => {
                        eprintln!("Unknown flag: {}", other);
                        std::process::exit(2);
                    }
                }
                i += 1;
            }
            let mut patch = Map::new();
            if let Some(raw_json) = patch_json {
                if let Ok(Value::Object(m)) = serde_json::from_str::<Value>(&raw_json) {
                    patch.extend(m);
                }
            }
            match parse_kv_pairs(&kv_pairs) {
                Ok(m) => patch.extend(m),
                Err(e) => {
                    eprintln!("{}", e);
                    std::process::exit(2);
                }
            }
            let (engine, _, _) = build_engine(data_dir);
            let p_opt = if patch.is_empty() { None } else { Some(patch) };
            match engine.resume_retry(&rid, p_opt, &diagnosis, "human_cli").await {
                Ok(run) => print_run(&run),
                Err(e) => {
                    eprintln!("Error: {}", e.message);
                    std::process::exit(1);
                }
            }
        }
        "locks" => {
            let locks = store::list_locks(&data_dir).unwrap_or_default();
            if locks.is_empty() {
                println!("No active hardware/resource locks.");
            } else {
                for lk in locks {
                    println!(
                        "{} | run={} | step={} | expires={}",
                        lk.resource, lk.owner_run_id, lk.step_id, lk.expires_at
                    );
                }
            }
        }
        "proposals" => {
            let mut status: Option<String> = None;
            let mut i = 0;
            while i < sub.len() {
                if sub[i] == "--status" {
                    status = Some(next_flag_val(sub, &mut i, "--status"));
                }
                i += 1;
            }
            let props = store::list_proposals_typed(&data_dir, status.as_deref()).unwrap_or_default();
            if props.is_empty() {
                println!("No evolution proposals.");
            } else {
                for p in props {
                    println!(
                        "{} | {:8} | {:13} | {} -> {}",
                        p.proposal_id, p.status, p.kind, p.title, p.target_file
                    );
                }
            }
        }
        "proposal-review" => {
            let Some(pid) = sub.first().cloned() else {
                eprintln!("Usage: orlo proposal-review <proposal_id> (--accept|--reject) [--note <text>]");
                std::process::exit(2);
            };
            let accept = sub.iter().any(|s| s == "--accept");
            let reject = sub.iter().any(|s| s == "--reject");
            if accept == reject {
                eprintln!("Specify exactly one of --accept or --reject");
                std::process::exit(2);
            }
            let mut note = String::new();
            let mut i = 1;
            while i < sub.len() {
                if sub[i] == "--note" {
                    note = next_flag_val(sub, &mut i, "--note");
                }
                i += 1;
            }
            let (engine, _, _) = build_engine(data_dir);
            match engine.evolution.review_proposal(&pid, accept, &note, "human") {
                Ok(p) => println!("Proposal {} -> {} ({})", p.proposal_id, p.status, p.target_file),
                Err(e) => {
                    eprintln!("Error: {}", e);
                    std::process::exit(1);
                }
            }
        }
        "bots" => {
            let (_engine, _sup, bots) = build_engine(data_dir);
            let list = bots.list_bots();
            if list.is_empty() {
                println!("No bots configured under workflows/*.bot.json.");
            } else {
                for b in list {
                    let st = if b["effective_enabled"].as_bool().unwrap_or(false) {
                        "ENABLED"
                    } else {
                        "DISABLED"
                    };
                    println!(
                        "  - {} [{}] trigger={} target={} last={}",
                        b["id"].as_str().unwrap_or(""),
                        st,
                        b["trigger"]["kind"].as_str().unwrap_or(""),
                        b["target"]["kind"].as_str().unwrap_or(""),
                        b["last_triggered_at"].as_str().unwrap_or("-")
                    );
                }
            }
        }
        "doctor" => {
            let as_json = sub.iter().any(|s| s == "--json");
            let (_engine, sup, bots) = build_engine(data_dir.clone());
            let ov = workflows::get_native_overview(&data_dir);
            let provs = sup.list_providers();
            let projs = git::load_projects_registry(&data_dir);
            let bots_list = bots.list_bots();
            let locks = store::list_locks(&data_dir).unwrap_or_default();
            let waiting = store::count_waiting_human_runs(&data_dir);
            let pending_props = store::count_pending_proposals(&data_dir);
            let trusted = TrustedWorkspaceRoots::load(&data_dir, &[]);
            let report = json!({
                "engine": "rust-native",
                "root_dir": data_dir.to_string_lossy(),
                "data_dir_source": data_dir_source,
                "db_path": data_dir.join("runs").join("runtime.db").to_string_lossy(),
                "overrides_exists": data_dir.join("registry").join("local.overrides.json").is_file(),
                "trusted_readonly_roots": trusted.readonly_roots.iter().map(|p| norm_slash(p)).collect::<Vec<_>>(),
                "trusted_writable_roots": trusted.writable_roots.iter().map(|p| norm_slash(p)).collect::<Vec<_>>(),
                "workflows_count": ov["workflows"].as_array().map(|a| a.len()).unwrap_or(0),
                "plugins": ov["plugins"],
                "acp_providers": provs["providers"],
                "projects_count": projs.len(),
                "bots_count": bots_list.len(),
                "active_locks": locks,
                "waiting_human_runs": waiting,
                "pending_proposals": pending_props,
            });
            if as_json {
                println!("{}", serde_json::to_string_pretty(&report).unwrap_or_default());
            } else {
                println!("Workflow Doctor (pure Rust) @ {}", report["root_dir"].as_str().unwrap_or(""));
                println!("  DB            : {}", report["db_path"].as_str().unwrap_or(""));
                println!(
                    "  Overrides     : {}",
                    if report["overrides_exists"].as_bool().unwrap_or(false) {
                        "present"
                    } else {
                        "missing (using defaults/mock)"
                    }
                );
                println!(
                    "  Workflows     : {} | Bots: {} | Projects: {}",
                    report["workflows_count"], report["bots_count"], report["projects_count"]
                );
                println!(
                    "  Pending Inbox : waiting_human={}, proposals={}, locks={}",
                    waiting,
                    pending_props,
                    locks.len()
                );
                if let Some(arr) = report["plugins"].as_array() {
                    println!("  Plugins       :");
                    for pl in arr {
                        println!(
                            "    - {}: {}",
                            pl["id"].as_str().or_else(|| pl["tool_id"].as_str()).unwrap_or(""),
                            pl["live_status"].as_str().or_else(|| pl["status"].as_str()).unwrap_or("unknown")
                        );
                    }
                }
                if let Some(arr) = report["acp_providers"].as_array() {
                    println!("  ACP Providers :");
                    for pr in arr {
                        println!(
                            "    - {}: {}",
                            pr["provider_id"].as_str().unwrap_or(""),
                            if pr["available"].as_bool().unwrap_or(false) {
                                "available"
                            } else {
                                "unavailable"
                            }
                        );
                    }
                }
            }
        }
        "serve" => {
            let mut host = "127.0.0.1".to_string();
            let mut port: u16 = 8765;
            let mut token: Option<String> = std::env::var("WF_ACCESS_TOKEN").ok();
            let mut proxy_upstream: Option<String> = None;
            let mut proxy_token: Option<String> = None;
            let mut test_mode = false;
            let mut i = 0;
            while i < sub.len() {
                match sub[i].as_str() {
                    "--host" => host = next_flag_val(sub, &mut i, "--host"),
                    "--port" => {
                        let p = next_flag_val(sub, &mut i, "--port");
                        port = p.parse().unwrap_or_else(|_| {
                            eprintln!("Invalid port: {}", p);
                            std::process::exit(2);
                        });
                    }
                    "--token" => token = Some(next_flag_val(sub, &mut i, "--token")),
                    "--proxy-upstream" => {
                        proxy_upstream = Some(next_flag_val(sub, &mut i, "--proxy-upstream"));
                    }
                    "--proxy-token" => {
                        proxy_token = Some(next_flag_val(sub, &mut i, "--proxy-token"));
                    }
                    "--test-mode" => {
                        test_mode = true;
                    }
                    other => {
                        eprintln!("Unknown flag: {}", other);
                        std::process::exit(2);
                    }
                }
                i += 1;
            }
            let (effective_data_dir, web_dist_override, cleanup_sandbox) = if test_mode {
                let sandbox = prepare_test_mode_sandbox(&data_dir).unwrap_or_else(|e| {
                    eprintln!("Failed to initialize --test-mode sandbox: {}", e);
                    std::process::exit(1);
                });
                let dist_candidate = data_dir.join("desktop-tauri").join("dist");
                let web_dist = if dist_candidate.is_dir() {
                    Some(dist_candidate)
                } else {
                    None
                };
                (sandbox.clone(), web_dist, Some(sandbox))
            } else {
                (data_dir.clone(), None, None)
            };
            let is_loopback_bind = matches!(host.trim(), "127.0.0.1" | "localhost" | "::1");
            let token_non_empty = token.as_deref().map(|t| !t.trim().is_empty()).unwrap_or(false);
            if !is_loopback_bind && !token_non_empty {
                eprintln!(
                    "Refusing to bind non-loopback host '{}' without --token / WF_ACCESS_TOKEN",
                    host
                );
                std::process::exit(2);
            }
            if let Some(up_url) = proxy_upstream.as_deref().filter(|u| !u.trim().is_empty()) {
                if !is_loopback_upstream(up_url) {
                    eprintln!(
                        "Refusing non-loopback --proxy-upstream URL '{}': only loopback HTTP allowed",
                        up_url
                    );
                    std::process::exit(2);
                }
            }
            let addr: SocketAddr = format!("{}:{}", host, port).parse().unwrap_or_else(|e| {
                eprintln!("Invalid bind address {}:{}: {}", host, port, e);
                std::process::exit(2);
            });
            let (std_listener, bound) = bind_sync(addr).unwrap_or_else(|e| {
                eprintln!("Failed to bind {}: {}", addr, e);
                std::process::exit(1);
            });
            let upstream_target = proxy_upstream
                .filter(|u| !u.trim().is_empty())
                .map(|base_url| UpstreamTarget {
                    base_url,
                    token: proxy_token.filter(|t| !t.trim().is_empty()),
                });
            let handle = start_on_listener(
                std_listener,
                ServerConfig {
                    data_dir: effective_data_dir.clone(),
                    access_token: token,
                    upstream: Arc::new(StaticUpstream(upstream_target)),
                    web_dist_dir: web_dist_override,
                    acp_manager: None,
                    supervisor: None,
                },
            )
            .await
            .unwrap_or_else(|e| {
                eprintln!("Failed to start orlo-server: {}", e);
                std::process::exit(1);
            });
            println!(
                "ADE_RUST_READY {}",
                json!({
                    "port": bound.port(),
                    "base_url": handle.base_url(),
                    "data_dir": effective_data_dir.to_string_lossy(),
                    "engine": "rust-native",
                    "test_mode": test_mode,
                })
            );
            let _ = io::stdout().flush();
            let _ = tokio::signal::ctrl_c().await;
            handle.shutdown().await;
            if let Some(sb) = cleanup_sandbox {
                let _ = fs::remove_dir_all(&sb);
            }
        }
        "evolve" => {
            let Some(run_id) = sub.first() else {
                eprintln!("Usage: orlo evolve <run_id> [--mode parallel|sequential] [--k 1] [--provider <id>] [--dry-run] [--json]");
                std::process::exit(2);
            };
            let mut mode = EvolveMode::Parallel;
            let mut k: usize = 1;
            let mut provider_id: Option<String> = None;
            let mut dry_run = false;
            let mut as_json = false;
            let mut i = 1;
            while i < sub.len() {
                match sub[i].as_str() {
                    "--mode" => mode = EvolveMode::from_str_lossy(&next_flag_val(sub, &mut i, "--mode")),
                    "--k" => {
                        let raw_k = next_flag_val(sub, &mut i, "--k");
                        k = raw_k.parse::<usize>().unwrap_or(1);
                    }
                    "--provider" => provider_id = Some(next_flag_val(sub, &mut i, "--provider")),
                    "--dry-run" => dry_run = true,
                    "--json" => as_json = true,
                    other => {
                        eprintln!("Unknown flag for evolve: {}", other);
                        std::process::exit(2);
                    }
                }
                i += 1;
            }
            let (engine, _sup, _bots) = build_engine(data_dir.clone());
            let opts = EvolveOptions {
                mode,
                k,
                provider_id,
                dry_run,
                ..Default::default()
            };
            match harness_evo::evolve_run(&engine, run_id, opts).await {
                Ok(res) => {
                    if as_json {
                        println!("{}", serde_json::to_string_pretty(&res).unwrap_or_default());
                    } else {
                        let l = &res.ledger;
                        println!("Harness² Evolution Ledger : {}", l.ledger_id);
                        println!("Source Run / Workflow     : {} / {}", l.source_run_id, l.workflow_id);
                        println!(
                            "Mode / k / DryRun         : {} / k={} / dry_run={}",
                            l.mode, l.k, l.dry_run
                        );
                        println!("Base -> Final Hash        : {} -> {}", &l.base_hash[..10.min(l.base_hash.len())], &l.final_hash[..10.min(l.final_hash.len())]);
                        println!("Kept Base / Model Calls   : {} / {}", l.kept_base, res.model_calls);
                        println!("Comparison (4-Column):");
                        let c = &l.comparison;
                        println!(
                            "  Base      : status={} steps={}/{} score={:.1} dur={}ms",
                            c.base.metrics.status, c.base.metrics.succeeded_steps, c.base.metrics.total_steps, c.base.score, c.base.metrics.duration_ms
                        );
                        if let Some(ref inv) = c.invariant {
                            println!(
                                "  Invariant : status={} steps={}/{} score={:.1} fell_back={}",
                                inv.metrics.status, inv.metrics.succeeded_steps, inv.metrics.total_steps, inv.score, inv.fell_back
                            );
                        }
                        if let Some(ref dom) = c.domain {
                            println!(
                                "  Domain    : status={} steps={}/{} score={:.1} fell_back={}",
                                dom.metrics.status, dom.metrics.succeeded_steps, dom.metrics.total_steps, dom.score, dom.fell_back
                            );
                        }
                        println!(
                            "  Composed  : status={} steps={}/{} score={:.1} kept_base={}",
                            c.composed.metrics.status, c.composed.metrics.succeeded_steps, c.composed.metrics.total_steps, c.composed.score, c.composed.kept_base
                        );
                        if let Some(ref pid) = l.proposal_id {
                            println!("Queued L2 Proposal        : {} (approve via Web UI or `wf proposal-review {} --accept`)", pid, pid);
                        }
                    }
                }
                Err(e) => {
                    eprintln!("Evolve failed: {}", e);
                    std::process::exit(1);
                }
            }
        }
        "program" => {
            let subcmd = sub.first().map(String::as_str).unwrap_or("list");
            let as_json = sub.iter().any(|a| a == "--json");
            match subcmd {
                "list" => match program::list_programs(&data_dir, 50) {
                    Ok(items) => {
                        if as_json {
                            println!("{}", serde_json::to_string_pretty(&items).unwrap_or_default());
                        } else if items.is_empty() {
                            println!("No programs found.");
                        } else {
                            for p in items {
                                println!(
                                    "{} | {} | {} | units={}/{} | boards={}",
                                    p["program_id"].as_str().unwrap_or(""),
                                    p["status"].as_str().unwrap_or(""),
                                    p["title"].as_str().unwrap_or(""),
                                    p["succeeded_units"].as_i64().unwrap_or(0),
                                    p["total_units"].as_i64().unwrap_or(0),
                                    p["pending_board_reviews"].as_i64().unwrap_or(0),
                                );
                            }
                        }
                    }
                    Err(e) => {
                        eprintln!("Failed to list programs: {}", e);
                        std::process::exit(1);
                    }
                },
                "create" => {
                    let mut title = String::new();
                    let mut goal = String::new();
                    let mut project_ids: Vec<String> = Vec::new();
                    let mut workflow_id: Option<String> = None;
                    let mut cross_iface = false;
                    let mut i = 1;
                    while i < sub.len() {
                        match sub[i].as_str() {
                            "--title" => title = next_flag_val(sub, &mut i, "--title"),
                            "--goal" => goal = next_flag_val(sub, &mut i, "--goal"),
                            "--projects" => {
                                let raw = next_flag_val(sub, &mut i, "--projects");
                                project_ids.extend(raw.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()));
                            }
                            "--workflow" => workflow_id = Some(next_flag_val(sub, &mut i, "--workflow")),
                            "--cross-interface" => cross_iface = true,
                            "--json" => {}
                            _ => {}
                        }
                        i += 1;
                    }
                    let input = ProgramCreateInput {
                        title,
                        goal,
                        project_ids,
                        workflow_id,
                        cross_interface_change: cross_iface,
                        ..Default::default()
                    };
                    match program::create_program(&data_dir, input) {
                        Ok(detail) => {
                            if as_json {
                                println!("{}", serde_json::to_string_pretty(&detail).unwrap_or_default());
                            } else {
                                println!(
                                    "Created program {} ({}) with {} units.",
                                    detail.program.program_id,
                                    detail.program.title,
                                    detail.units.len()
                                );
                            }
                        }
                        Err(e) => {
                            eprintln!("Create program failed: {}", e);
                            std::process::exit(1);
                        }
                    }
                }
                "inspect" => {
                    let Some(pid) = sub.get(1) else {
                        eprintln!("Usage: orlo program inspect <program_id> [--json]");
                        std::process::exit(2);
                    };
                    match program::get_program_detail(&data_dir, pid) {
                        Ok(Some(detail)) => {
                            if as_json {
                                println!("{}", serde_json::to_string_pretty(&detail).unwrap_or_default());
                            } else {
                                println!(
                                    "Program {} [{}] - {}",
                                    detail.program.program_id, detail.program.status, detail.program.title
                                );
                                for row in &detail.l0_matrix {
                                    println!(
                                        "  - {} ({}) [{}] slices={} mode={} green={}",
                                        row.project_name,
                                        row.project_id,
                                        row.status,
                                        row.slice_progress,
                                        row.access_mode,
                                        row.collapsed_green
                                    );
                                }
                            }
                        }
                        Ok(None) => {
                            eprintln!("Program not found: {}", pid);
                            std::process::exit(1);
                        }
                        Err(e) => {
                            eprintln!("Inspect program failed: {}", e);
                            std::process::exit(1);
                        }
                    }
                }
                "dispatch" => {
                    let Some(pid) = sub.get(1) else {
                        eprintln!("Usage: orlo program dispatch <program_id> [--provider <id>] [--json]");
                        std::process::exit(2);
                    };
                    let mut provider_id: Option<String> = None;
                    let mut i = 2;
                    while i < sub.len() {
                        if sub[i] == "--provider" {
                            provider_id = Some(next_flag_val(sub, &mut i, "--provider"));
                        }
                        i += 1;
                    }
                    let (engine, sup, _bots) = build_engine(data_dir.clone());
                    let orch = OrchestratorManager::new(data_dir.clone(), Arc::clone(&sup));
                    match program::dispatch_program(
                        &engine,
                        &orch,
                        pid,
                        DispatchProgramOpts {
                            provider_id,
                            ..Default::default()
                        },
                    )
                    .await
                    {
                        Ok(detail) => {
                            if as_json {
                                println!("{}", serde_json::to_string_pretty(&detail).unwrap_or_default());
                            } else {
                                println!(
                                    "Dispatched {} -> status={} | {}",
                                    detail.program.program_id, detail.program.status, detail.program.summary
                                );
                            }
                        }
                        Err(e) => {
                            eprintln!("Dispatch program failed: {}", e);
                            std::process::exit(1);
                        }
                    }
                }
                "board" => {
                    let Some(pid) = sub.get(1) else {
                        eprintln!("Usage: orlo program board <program_id> --topic <text> [--cross-interface] [--provider <id>] [--json]");
                        std::process::exit(2);
                    };
                    let mut topic = "跨子项目技术方案联席评审".to_string();
                    let mut cross_iface = false;
                    let mut provider_id: Option<String> = None;
                    let mut i = 2;
                    while i < sub.len() {
                        match sub[i].as_str() {
                            "--topic" => topic = next_flag_val(sub, &mut i, "--topic"),
                            "--cross-interface" => cross_iface = true,
                            "--provider" => provider_id = Some(next_flag_val(sub, &mut i, "--provider")),
                            _ => {}
                        }
                        i += 1;
                    }
                    let (_engine, sup, _bots) = build_engine(data_dir.clone());
                    let orch = OrchestratorManager::new(data_dir.clone(), Arc::clone(&sup));
                    match program::convene_board_review(
                        &data_dir,
                        &orch,
                        pid,
                        ConveneBoardInput {
                            topic,
                            cross_project_interface: cross_iface,
                            provider_id,
                            ..Default::default()
                        },
                    )
                    .await
                    {
                        Ok(rec) => {
                            if as_json {
                                println!("{}", serde_json::to_string_pretty(&rec).unwrap_or_default());
                            } else {
                                println!(
                                    "Board {} [{}] rounds={} tokens={} | {}",
                                    rec.review_id, rec.status, rec.rounds_run, rec.token_cost, rec.decision_summary
                                );
                            }
                        }
                        Err(e) => {
                            eprintln!("Board review failed: {}", e);
                            std::process::exit(1);
                        }
                    }
                }
                "decide" => {
                    let (Some(pid), Some(rid)) = (sub.get(1), sub.get(2)) else {
                        eprintln!("Usage: orlo program decide <program_id> <review_id> [--option option_a] [--approve|--reject] [--note <text>] [--json]");
                        std::process::exit(2);
                    };
                    let mut opt: Option<String> = None;
                    let mut approve = true;
                    let mut note = String::new();
                    let mut i = 3;
                    while i < sub.len() {
                        match sub[i].as_str() {
                            "--option" => opt = Some(next_flag_val(sub, &mut i, "--option")),
                            "--approve" => approve = true,
                            "--reject" => approve = false,
                            "--note" => note = next_flag_val(sub, &mut i, "--note"),
                            _ => {}
                        }
                        i += 1;
                    }
                    match program::decide_board_review(&data_dir, pid, rid, opt.as_deref(), approve, &note, "human") {
                        Ok(rec) => {
                            if as_json {
                                println!("{}", serde_json::to_string_pretty(&rec).unwrap_or_default());
                            } else {
                                println!("Board {} -> {} ({})", rec.review_id, rec.status, rec.decision_summary);
                            }
                        }
                        Err(e) => {
                            eprintln!("Decide board failed: {}", e);
                            std::process::exit(1);
                        }
                    }
                }
                _ => {
                    eprintln!("Usage: orlo program <list|create|inspect|dispatch|board|decide> ...");
                    std::process::exit(2);
                }
            }
        }
        "eval" => {
            let sub = &args[1..];
            let as_json = sub.iter().any(|a| a == "--json");
            let subcmd = sub.first().map(|s| s.as_str()).unwrap_or("list");
            match subcmd {
                "list" => {
                    let suites = orlo_core::eval::list_eval_suites(&data_dir);
                    if as_json {
                        println!("{}", serde_json::to_string_pretty(&suites).unwrap_or_default());
                    } else {
                        for s in suites {
                            println!("- {} ({} cases): {}", s.id, s.cases.len(), s.name);
                        }
                    }
                }
                "reports" => {
                    let reps = orlo_core::eval::list_eval_reports(&data_dir, 20);
                    if as_json {
                        println!("{}", serde_json::to_string_pretty(&reps).unwrap_or_default());
                    } else {
                        for r in reps {
                            println!(
                                "- {} [{}] pass={}/{} ({:.1}%) avg={}ms cost/pass={:.1}tok",
                                r.report_id, r.suite_id, r.passed_cases, r.total_cases, r.pass_rate_pct, r.avg_duration_ms, r.cost_per_success_tokens
                            );
                        }
                    }
                }
                "run" => {
                    let suite_id = sub
                        .get(1)
                        .filter(|s| !s.starts_with("--"))
                        .map(|s| s.as_str())
                        .unwrap_or("builtin_ade_smoke");
                    let mut provider_override: Option<String> = None;
                    let mut i = 1;
                    while i < sub.len() {
                        if sub[i] == "--provider" {
                            provider_override = Some(next_flag_val(sub, &mut i, "--provider"));
                        }
                        i += 1;
                    }
                    match orlo_core::eval::run_eval_suite(&data_dir, suite_id, provider_override.as_deref()).await {
                        Ok(rep) => {
                            if as_json {
                                println!("{}", serde_json::to_string_pretty(&rep).unwrap_or_default());
                            } else {
                                println!(
                                    "Eval Report {} ({}) -> {}/{} passed ({:.1}%), avg={}ms, cost/success={:.1} tokens, tool_acc={:.1}%",
                                    rep.report_id,
                                    rep.suite_id,
                                    rep.passed_cases,
                                    rep.total_cases,
                                    rep.pass_rate_pct,
                                    rep.avg_duration_ms,
                                    rep.cost_per_success_tokens,
                                    rep.tool_accuracy_pct
                                );
                                for c in &rep.results {
                                    println!(
                                        "  - [{}] {} ({}ms, {} tok): {}",
                                        if c.passed { "PASS" } else { "FAIL" },
                                        c.case_id,
                                        c.duration_ms,
                                        c.tokens_used,
                                        if c.failure_reasons.is_empty() {
                                            c.observed_status.clone()
                                        } else {
                                            c.failure_reasons.join("; ")
                                        }
                                    );
                                }
                            }
                            if rep.passed_cases < rep.total_cases {
                                std::process::exit(1);
                            }
                        }
                        Err(e) => {
                            eprintln!("Eval failed: {}", e);
                            std::process::exit(1);
                        }
                    }
                }
                _ => {
                    eprintln!("Usage: orlo eval <list|run [suite_id]|reports> [--provider <id>] [--json]");
                    std::process::exit(2);
                }
            }
        }
        _ => {
            println!("Orlo Pure-Rust CLI (orlo)");
            println!("Usage: orlo [--root <dir>] <command> [args]");
            println!("Commands: health | workspace | list | new | run | runs | inspect | evolve | eval | program | approve | retry | locks | proposals | proposal-review | bots | doctor | sync | serve | mcp | mock-acp");
        }
    }
}
