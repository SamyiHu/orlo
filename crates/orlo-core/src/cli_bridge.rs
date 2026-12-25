//! Direct CLI-to-ACP v1 in-process bridge (`transport = "cli"`).
//!
//! Allows ANY headless CLI tool (e.g., `claude -p`, `codex exec`, `gemini -p`, `codebuddy -p`,
//! `traecli`, or custom local binaries/scripts) to participate in Orlo through the exact
//! same ACP v1 duplex stream interface as native ACP servers (`initialize`, `session/new`,
//! `session/prompt`, `session/set_config_option`, `session/cancel`, `session/close`).

use crate::acp::{expand_vars, ResolvedAcpProvider};
use crate::settings::augmented_search_dirs;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{watch, Mutex};

const MAX_HISTORY_TURNS: usize = 10;
const MAX_HISTORY_CHARS: usize = 16_000;
const MAX_ARG_PROMPT_BYTES: usize = 6_000;

struct CliSessionState {
    cwd: PathBuf,
    selected_model: Option<String>,
    history: Vec<(String, String)>,
    cancel_tx: Option<watch::Sender<bool>>,
}

fn build_config_options(spec: &ResolvedAcpProvider, selected_model: Option<&str>) -> Value {
    if spec.models.is_empty() {
        return json!([]);
    }
    let current = selected_model
        .filter(|m| !m.is_empty())
        .map(String::from)
        .or_else(|| spec.default_model.clone().filter(|m| !m.is_empty()))
        .or_else(|| spec.models.first().cloned())
        .unwrap_or_default();
    let opts: Vec<Value> = spec
        .models
        .iter()
        .map(|m| json!({ "value": m, "name": m }))
        .collect();
    json!([{
        "id": "model",
        "name": "Model",
        "category": "model",
        "type": "select",
        "currentValue": current,
        "options": opts,
    }])
}

fn extract_prompt_text(params: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(arr) = params.get("prompt").and_then(|v| v.as_array()) {
        for block in arr {
            if let Some(t) = block.get("text").and_then(|v| v.as_str()) {
                if !t.is_empty() {
                    parts.push(t.to_string());
                }
            }
        }
    } else if let Some(s) = params.get("prompt").and_then(|v| v.as_str()) {
        parts.push(s.to_string());
    }
    parts.join("\n")
}

fn build_effective_prompt(history: &[(String, String)], user_text: &str, include_history: bool) -> String {
    if !include_history || history.is_empty() {
        return user_text.to_string();
    }
    let mut turns_buf = Vec::new();
    let mut total_chars = 0usize;
    for (u, a) in history.iter().rev().take(MAX_HISTORY_TURNS) {
        let block = format!("User: {}\nAssistant: {}", u.trim(), a.trim());
        total_chars += block.len();
        if total_chars > MAX_HISTORY_CHARS && !turns_buf.is_empty() {
            break;
        }
        turns_buf.push(block);
    }
    turns_buf.reverse();
    format!(
        "[Conversation History]\n{}\n\n[Current Request]\n{}",
        turns_buf.join("\n---\n"),
        user_text
    )
}

fn build_cli_invocation(
    spec: &ResolvedAcpProvider,
    base_argv: &[String],
    cwd: &Path,
    selected_model: Option<&str>,
    effective_prompt: &str,
) -> (Vec<String>, bool) {
    let cwd_str = cwd.to_string_lossy().to_string();
    let model_str = selected_model.unwrap_or("").trim().to_string();
    let mode = spec.prompt_mode.trim().to_lowercase();

    let has_prompt_placeholder = base_argv.iter().skip(1).any(|a| a.contains("{{prompt}}"));
    let has_model_placeholder = base_argv.iter().skip(1).any(|a| a.contains("{{model}}"));

    // Determine whether prompt travels in argv or stdin.
    let use_arg = match mode.as_str() {
        "stdin" => false,
        "arg" => true,
        _ => has_prompt_placeholder && effective_prompt.len() <= MAX_ARG_PROMPT_BYTES,
    };

    let mut final_argv: Vec<String> = Vec::with_capacity(base_argv.len() + 4);
    if let Some(first) = base_argv.first() {
        final_argv.push(first.clone());
    }

    let mut prompt_injected_in_arg = false;
    for raw_arg in base_argv.iter().skip(1) {
        if raw_arg.contains("{{prompt}}") {
            if use_arg {
                let mut replaced = raw_arg.replace("{{prompt}}", effective_prompt);
                replaced = replaced.replace("{{cwd}}", &cwd_str);
                replaced = replaced.replace("{{model}}", &model_str);
                final_argv.push(replaced);
                prompt_injected_in_arg = true;
            } else {
                // Skip pure `{{prompt}}` placeholder when falling back to stdin; if embedded in a flag like
                // `--prompt={{prompt}}`, still fall back cleanly by omitting only bare `{{prompt}}`.
                if raw_arg.trim() != "{{prompt}}" {
                    let replaced = raw_arg
                        .replace("{{prompt}}", "")
                        .replace("{{cwd}}", &cwd_str)
                        .replace("{{model}}", &model_str);
                    if !replaced.is_empty() {
                        final_argv.push(replaced);
                    }
                }
            }
            continue;
        }
        let replaced = raw_arg
            .replace("{{cwd}}", &cwd_str)
            .replace("{{model}}", &model_str);
        final_argv.push(replaced);
    }

    if !model_str.is_empty() && !has_model_placeholder {
        if let Some(flag) = spec
            .model_flag
            .as_deref()
            .map(str::trim)
            .filter(|f| !f.is_empty())
        {
            final_argv.push(flag.to_string());
            final_argv.push(model_str);
        }
    }

    if mode == "arg" && !prompt_injected_in_arg {
        final_argv.push(effective_prompt.to_string());
        prompt_injected_in_arg = true;
    }

    (final_argv, prompt_injected_in_arg)
}

fn build_augmented_path_env(data_dir: &Path, extra_env: &HashMap<String, String>) -> HashMap<String, String> {
    let mut env = extra_env.clone();
    let (dirs, _) = augmented_search_dirs(data_dir);
    if !dirs.is_empty() && !env.contains_key("PATH") && !env.contains_key("Path") {
        if let Ok(joined) = std::env::join_paths(&dirs) {
            env.insert("PATH".to_string(), joined.to_string_lossy().to_string());
        }
    }
    env
}

/// Parses one NDJSON line emitted by CLIs supporting `--output-format stream-json`
/// (e.g. Claude Code, CodeBuddy, OpenAI/Codex-style wrappers).
fn parse_stream_json_line(line: &str) -> (Option<String>, Option<(String, String)>) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return (None, None);
    }
    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        // Non-JSON diagnostic or plain output line: preserve as text stream so nothing is dropped.
        return (Some(format!("{}\n", line)), None);
    };
    let ev_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
    match ev_type {
        "content_block_delta" => {
            if let Some(txt) = val
                .get("delta")
                .and_then(|d| d.get("text"))
                .and_then(|v| v.as_str())
            {
                return (Some(txt.to_string()), None);
            }
            (None, None)
        }
        "assistant" => {
            let mut texts = Vec::new();
            let mut tool_evt = None;
            if let Some(blocks) = val
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_array())
            {
                for blk in blocks {
                    let btype = blk.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    if btype == "text" {
                        if let Some(t) = blk.get("text").and_then(|v| v.as_str()) {
                            texts.push(t.to_string());
                        }
                    } else if btype == "tool_use" {
                        let name = blk
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("tool")
                            .to_string();
                        let id = blk
                            .get("id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("cli_tool")
                            .to_string();
                        tool_evt = Some((id, name));
                    }
                }
            } else if let Some(t) = val.get("text").and_then(|v| v.as_str()) {
                texts.push(t.to_string());
            }
            let joined = if texts.is_empty() {
                None
            } else {
                Some(texts.join(""))
            };
            (joined, tool_evt)
        }
        "text" | "message" | "chunk" => {
            let txt = val
                .get("text")
                .or_else(|| val.get("content"))
                .and_then(|v| v.as_str())
                .map(String::from);
            (txt, None)
        }
        "result" => {
            // Claude Code emits final `{ type: "result", result: "..." }` after assistant chunks.
            // Return only if caller hasn't received text yet (handled by caller via fallback check).
            let res_txt = val.get("result").and_then(|v| v.as_str()).map(String::from);
            (res_txt.map(|s| format!("\u{0000}RESULT:{}", s)), None)
        }
        "system" | "init" | "user" | "tool_result" => (None, None),
        _ => {
            if let Some(t) = val.get("delta").and_then(|v| v.as_str()) {
                return (Some(t.to_string()), None);
            }
            (None, None)
        }
    }
}

async fn write_json_line<W: AsyncWrite + Unpin>(writer: &Arc<Mutex<W>>, val: &Value) -> bool {
    let Ok(mut line) = serde_json::to_string(val) else {
        return false;
    };
    line.push('\n');
    let mut w = writer.lock().await;
    if w.write_all(line.as_bytes()).await.is_err() {
        return false;
    }
    w.flush().await.is_ok()
}

/// Zero-token health probe for `transport = "cli"` providers: verifies executable exists and runs
/// `version_args` (defaults to `["--version"]`) with a tight timeout.
pub async fn probe_cli_provider(spec: &ResolvedAcpProvider, data_dir: &Path) -> Value {
    let t0 = Instant::now();
    let Some(base_argv) = spec.resolved_argv.clone() else {
        return json!({
            "ok": false,
            "provider_id": spec.provider_id,
            "transport": "cli",
            "error": format!("命令不可用或未在 PATH 中找到: {}", spec.command),
            "latency_ms": t0.elapsed().as_millis() as u64,
            "engine": "rust-native",
        });
    };

    // Build probe argv: keep executable (and unwrapped script if any from `.cmd`), replace user args with version_args.
    let probe_args: Vec<String> = if spec.version_args.is_empty() {
        vec!["--version".to_string()]
    } else {
        spec.version_args.clone()
    };

    // `resolved_argv` = `[resolved_cmd_or_node, (optional unwrapped script), ...spec.args]`
    let prefix_len = base_argv.len().saturating_sub(spec.args.len());
    let mut probe_argv: Vec<String> = base_argv.iter().take(prefix_len.max(1)).cloned().collect();
    probe_argv.extend(probe_args.iter().map(|a| expand_vars(a, data_dir)));

    let env = build_augmented_path_env(data_dir, &spec.env);
    let mut cmd = Command::new(&probe_argv[0]);
    cmd.args(&probe_argv[1..])
        .current_dir(data_dir)
        .envs(&env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let timeout = Duration::from_secs(spec.startup_timeout_sec.clamp(3, 30));
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return json!({
                "ok": false,
                "provider_id": spec.provider_id,
                "transport": "cli",
                "error": format!("CLI 启动失败: {}", e),
                "latency_ms": t0.elapsed().as_millis() as u64,
                "engine": "rust-native",
            });
        }
    };

    let mut out_handle = child.stdout.take();
    let mut err_handle = child.stderr.take();
    let wait_res = tokio::time::timeout(timeout, async {
        let out_fut = async {
            let mut buf = Vec::new();
            if let Some(ref mut s) = out_handle {
                let _ = s.read_to_end(&mut buf).await;
            }
            String::from_utf8_lossy(&buf).trim().to_string()
        };
        let err_fut = async {
            let mut buf = Vec::new();
            if let Some(ref mut s) = err_handle {
                let _ = s.read_to_end(&mut buf).await;
            }
            String::from_utf8_lossy(&buf).trim().to_string()
        };
        let (stdout_s, stderr_s) = tokio::join!(out_fut, err_fut);
        let status = child.wait().await;
        (status, stdout_s, stderr_s)
    })
    .await;

    let version_str = match wait_res {
        Ok((Ok(status), stdout_s, stderr_s)) => {
            let first_line = stdout_s
                .lines()
                .chain(stderr_s.lines())
                .map(str::trim)
                .find(|l| !l.is_empty())
                .unwrap_or("")
                .chars()
                .take(80)
                .collect::<String>();
            if status.success() || !first_line.is_empty() {
                if first_line.is_empty() {
                    "cli-ready".to_string()
                } else {
                    first_line
                }
            } else {
                // Binary exists and spawned cleanly even if `--version` isn't supported by custom script
                "cli-executable".to_string()
            }
        }
        Ok((Err(e), _, _)) => {
            return json!({
                "ok": false,
                "provider_id": spec.provider_id,
                "transport": "cli",
                "error": format!("等待 CLI 探测退出失败: {}", e),
                "latency_ms": t0.elapsed().as_millis() as u64,
                "engine": "rust-native",
            });
        }
        Err(_) => {
            let _ = child.kill().await;
            // Some custom interactive binaries ignore `--version`; executable itself exists.
            "cli-executable (version probe timed out)".to_string()
        }
    };

    let cfg_opts = build_config_options(spec, spec.default_model.as_deref());
    let opts_summary: Vec<Value> = cfg_opts
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|o| {
            let id = o.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let cat = o.get("category").and_then(|v| v.as_str());
            if id == "model" || cat == Some("model") {
                crate::acp::record_provider_model_option(&spec.provider_id, o.clone());
            }
            json!({
                "id": o.get("id"),
                "name": o.get("name"),
                "category": o.get("category"),
                "type": o.get("type"),
                "currentValue": o.get("currentValue"),
                "options": o.get("options"),
            })
        })
        .collect();

    json!({
        "ok": true,
        "provider_id": spec.provider_id,
        "transport": "cli",
        "latency_ms": t0.elapsed().as_millis() as u64,
        "agent_info": {
            "name": spec.label,
            "title": spec.label,
            "version": version_str,
        },
        "config_options": opts_summary,
        "supports_resume": false,
        "pooled": false,
        "engine": "rust-native",
    })
}

/// Runs the in-process ACP v1 JSON-RPC loop bridging requests to direct CLI subprocess invocations.
pub async fn serve_io<R, W>(
    read: R,
    write: W,
    spec: ResolvedAcpProvider,
    data_dir: PathBuf,
    default_cwd: PathBuf,
) where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let writer = Arc::new(Mutex::new(write));
    let sessions: Arc<Mutex<HashMap<String, CliSessionState>>> = Arc::new(Mutex::new(HashMap::new()));
    let mut lines = BufReader::new(read).lines();

    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let method = msg
            .get("method")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let req_id = msg.get("id").cloned();
        let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

        match method.as_str() {
            "initialize" => {
                if let Some(id) = req_id {
                    let _ = write_json_line(
                        &writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "protocolVersion": 1,
                                "agentCapabilities": {
                                    "loadSession": false,
                                    "promptCapabilities": { "image": false }
                                },
                                "agentInfo": {
                                    "name": spec.label,
                                    "title": spec.label,
                                    "version": "cli-bridge"
                                }
                            }
                        }),
                    )
                    .await;
                }
            }
            "session/new" => {
                let sid = format!("cli_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
                let cwd = params
                    .get("cwd")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(PathBuf::from)
                    .filter(|p| p.is_dir())
                    .unwrap_or_else(|| default_cwd.clone());
                let initial_model = spec
                    .default_model
                    .clone()
                    .filter(|m| !m.is_empty())
                    .or_else(|| spec.models.first().cloned());
                let cfg_opts = build_config_options(&spec, initial_model.as_deref());
                sessions.lock().await.insert(
                    sid.clone(),
                    CliSessionState {
                        cwd,
                        selected_model: initial_model,
                        history: Vec::new(),
                        cancel_tx: None,
                    },
                );
                if let Some(id) = req_id {
                    let _ = write_json_line(
                        &writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "sessionId": sid,
                                "configOptions": cfg_opts,
                            }
                        }),
                    )
                    .await;
                }
            }
            "session/set_config_option" => {
                let sid = params
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let cid = params.get("configId").and_then(|v| v.as_str()).unwrap_or("");
                let val = params.get("value").and_then(|v| v.as_str()).unwrap_or("");
                let cfg_opts = {
                    let mut map = sessions.lock().await;
                    if let Some(st) = map.get_mut(&sid) {
                        if cid == "model" {
                            st.selected_model = if val.trim().is_empty() {
                                None
                            } else {
                                Some(val.trim().to_string())
                            };
                        }
                        build_config_options(&spec, st.selected_model.as_deref())
                    } else {
                        build_config_options(&spec, None)
                    }
                };
                if let Some(id) = req_id {
                    let _ = write_json_line(
                        &writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "configOptions": cfg_opts
                            }
                        }),
                    )
                    .await;
                }
            }
            "session/cancel" => {
                let sid = params
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let map = sessions.lock().await;
                if let Some(st) = map.get(sid) {
                    if let Some(tx) = &st.cancel_tx {
                        let _ = tx.send(true);
                    }
                }
            }
            "session/close" => {
                let sid = params
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if let Some(st) = sessions.lock().await.remove(sid) {
                    if let Some(tx) = st.cancel_tx {
                        let _ = tx.send(true);
                    }
                }
                if let Some(id) = req_id {
                    let _ = write_json_line(
                        &writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {}
                        }),
                    )
                    .await;
                }
            }
            "session/prompt" => {
                let sid = params
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let user_text = extract_prompt_text(&params);

                // Spawn prompt execution as a separate task so `session/cancel` can be received concurrently!
                let writer_c = Arc::clone(&writer);
                let sessions_c = Arc::clone(&sessions);
                let spec_c = spec.clone();
                let data_dir_c = data_dir.clone();
                let default_cwd_c = default_cwd.clone();

                tokio::spawn(async move {
                    let (cwd, selected_model, history, mut cancel_rx) = {
                        let mut map = sessions_c.lock().await;
                        let st = map.entry(sid.clone()).or_insert_with(|| CliSessionState {
                            cwd: default_cwd_c.clone(),
                            selected_model: spec_c.default_model.clone(),
                            history: Vec::new(),
                            cancel_tx: None,
                        });
                        let (tx, rx) = watch::channel(false);
                        st.cancel_tx = Some(tx);
                        (st.cwd.clone(), st.selected_model.clone(), st.history.clone(), rx)
                    };

                    let Some(base_argv) = spec_c.resolved_argv.clone() else {
                        if let Some(id) = req_id {
                            let _ = write_json_line(
                                &writer_c,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "error": {
                                        "code": -32000,
                                        "message": format!("CLI 命令不可用: {}", spec_c.command)
                                    }
                                }),
                            )
                            .await;
                        }
                        return;
                    };

                    let effective_prompt =
                        build_effective_prompt(&history, &user_text, spec_c.multi_turn_history);
                    let (final_argv, used_prompt_arg) = build_cli_invocation(
                        &spec_c,
                        &base_argv,
                        &cwd,
                        selected_model.as_deref(),
                        &effective_prompt,
                    );

                    let env = build_augmented_path_env(&data_dir_c, &spec_c.env);
                    let mut cmd = Command::new(&final_argv[0]);
                    cmd.args(&final_argv[1..])
                        .current_dir(&cwd)
                        .envs(&env)
                        .stdin(if used_prompt_arg {
                            Stdio::null()
                        } else {
                            Stdio::piped()
                        })
                        .stdout(Stdio::piped())
                        .stderr(Stdio::piped());
                    #[cfg(target_os = "windows")]
                    {
                        const CREATE_NO_WINDOW: u32 = 0x08000000;
                        cmd.creation_flags(CREATE_NO_WINDOW);
                    }

                    let mut child = match cmd.spawn() {
                        Ok(c) => c,
                        Err(e) => {
                            if let Some(id) = req_id {
                                let _ = write_json_line(
                                    &writer_c,
                                    &json!({
                                        "jsonrpc": "2.0",
                                        "id": id,
                                        "error": {
                                            "code": -32000,
                                            "message": format!("启动 CLI 进程失败: {}", e)
                                        }
                                    }),
                                )
                                .await;
                            }
                            return;
                        }
                    };

                    // Pipe prompt via stdin when not passed in argv
                    if !used_prompt_arg {
                        if let Some(mut stdin) = child.stdin.take() {
                            let payload = format!("{}\n", effective_prompt);
                            let _ = stdin.write_all(payload.as_bytes()).await;
                            let _ = stdin.shutdown().await;
                        }
                    }

                    let stdout = child.stdout.take();
                    let stderr = child.stderr.take();

                    let stderr_task = tokio::spawn(async move {
                        let mut buf = Vec::new();
                        if let Some(mut s) = stderr {
                            let _ = s.read_to_end(&mut buf).await;
                        }
                        let text = String::from_utf8_lossy(&buf).to_string();
                        if text.len() > 4096 {
                            text[text.len() - 4096..].to_string()
                        } else {
                            text
                        }
                    });

                    let is_stream_json = spec_c.output_format.eq_ignore_ascii_case("stream_json")
                        || spec_c.output_format.eq_ignore_ascii_case("stream-json");
                    let writer_out = Arc::clone(&writer_c);
                    let sid_out = sid.clone();

                    let stdout_task = tokio::spawn(async move {
                        let mut collected = String::new();
                        let mut result_fallback: Option<String> = None;
                        if let Some(s) = stdout {
                            let mut reader = BufReader::new(s);
                            let mut raw_buf: Vec<u8> = Vec::new();
                            loop {
                                raw_buf.clear();
                                match reader.read_until(b'\n', &mut raw_buf).await {
                                    Ok(0) => break,
                                    Ok(_) => {
                                        let chunk = String::from_utf8_lossy(&raw_buf).to_string();
                                        if is_stream_json {
                                            let (maybe_text, maybe_tool) = parse_stream_json_line(&chunk);
                                            if let Some((tc_id, tc_name)) = maybe_tool {
                                                let _ = write_json_line(
                                                    &writer_out,
                                                    &json!({
                                                        "jsonrpc": "2.0",
                                                        "method": "session/update",
                                                        "params": {
                                                            "sessionId": sid_out,
                                                            "update": {
                                                                "sessionUpdate": "tool_call",
                                                                "toolCallId": tc_id,
                                                                "title": tc_name,
                                                                "status": "in_progress"
                                                            }
                                                        }
                                                    }),
                                                )
                                                .await;
                                            }
                                            if let Some(txt) = maybe_text {
                                                if let Some(rest) = txt.strip_prefix("\u{0000}RESULT:") {
                                                    result_fallback = Some(rest.to_string());
                                                } else if !txt.is_empty() {
                                                    collected.push_str(&txt);
                                                    let _ = write_json_line(
                                                        &writer_out,
                                                        &json!({
                                                            "jsonrpc": "2.0",
                                                            "method": "session/update",
                                                            "params": {
                                                                "sessionId": sid_out,
                                                                "update": {
                                                                    "sessionUpdate": "agent_message_chunk",
                                                                    "content": { "type": "text", "text": txt }
                                                                }
                                                            }
                                                        }),
                                                    )
                                                    .await;
                                                }
                                            }
                                        } else {
                                            collected.push_str(&chunk);
                                            let _ = write_json_line(
                                                &writer_out,
                                                &json!({
                                                    "jsonrpc": "2.0",
                                                    "method": "session/update",
                                                    "params": {
                                                        "sessionId": sid_out,
                                                        "update": {
                                                            "sessionUpdate": "agent_message_chunk",
                                                            "content": { "type": "text", "text": chunk }
                                                        }
                                                    }
                                                }),
                                            )
                                            .await;
                                        }
                                    }
                                    Err(_) => break,
                                }
                            }
                        }
                        if collected.trim().is_empty() {
                            if let Some(res_txt) = result_fallback {
                                if !res_txt.is_empty() {
                                    collected.push_str(&res_txt);
                                    let _ = write_json_line(
                                        &writer_out,
                                        &json!({
                                            "jsonrpc": "2.0",
                                            "method": "session/update",
                                            "params": {
                                                "sessionId": sid_out,
                                                "update": {
                                                    "sessionUpdate": "agent_message_chunk",
                                                    "content": { "type": "text", "text": res_txt }
                                                }
                                            }
                                        }),
                                    )
                                    .await;
                                }
                            }
                        }
                        collected
                    });

                    let cancelled = tokio::select! {
                        status = child.wait() => {
                            let _ = status;
                            false
                        }
                        _ = cancel_rx.changed() => {
                            let _ = child.kill().await;
                            let _ = child.wait().await;
                            true
                        }
                    };

                    let exit_code = child.try_wait().ok().flatten().and_then(|s| s.code());
                    let assistant_text = stdout_task.await.unwrap_or_default();
                    let stderr_text = stderr_task.await.unwrap_or_default();

                    {
                        let mut map = sessions_c.lock().await;
                        if let Some(st) = map.get_mut(&sid) {
                            st.cancel_tx = None;
                            if !cancelled && !assistant_text.trim().is_empty() {
                                st.history.push((user_text.clone(), assistant_text.trim().to_string()));
                                if st.history.len() > MAX_HISTORY_TURNS {
                                    let excess = st.history.len() - MAX_HISTORY_TURNS;
                                    st.history.drain(0..excess);
                                }
                            }
                        }
                    }

                    if let Some(id) = req_id {
                        if cancelled {
                            let _ = write_json_line(
                                &writer_c,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": { "stopReason": "cancelled" }
                                }),
                            )
                            .await;
                        } else if exit_code.unwrap_or(0) != 0 && assistant_text.trim().is_empty() {
                            let detail = stderr_text.trim();
                            let msg = if detail.is_empty() {
                                format!(
                                    "CLI 进程非零退出 (exit={:?})",
                                    exit_code
                                )
                            } else {
                                format!(
                                    "CLI 进程非零退出 (exit={:?}): {}",
                                    exit_code,
                                    detail.chars().take(600).collect::<String>()
                                )
                            };
                            let _ = write_json_line(
                                &writer_c,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "error": {
                                        "code": -32000,
                                        "message": msg
                                    }
                                }),
                            )
                            .await;
                        } else {
                            let _ = write_json_line(
                                &writer_c,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": { "stopReason": "end_turn" }
                                }),
                            )
                            .await;
                        }
                    }
                });
            }
            _ => {
                if let Some(id) = req_id {
                    let _ = write_json_line(
                        &writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": {
                                "code": -32601,
                                "message": format!("Method not supported by CLI bridge: {}", method)
                            }
                        }),
                    )
                    .await;
                }
            }
        }
    }
}
