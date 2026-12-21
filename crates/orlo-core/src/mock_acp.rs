//! Built-in zero-LLM Rust Mock ACP v1 JSON-RPC 2.0 server (`orlo mock-acp` and in-process duplex).

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{oneshot, Mutex};

struct MockSession {
    model: String,
    effort: String,
    tokens: u64,
    history: Vec<String>,
    cancel_flag: Arc<AtomicBool>,
}

struct MockState {
    sessions: HashMap<String, MockSession>,
    archived: HashMap<String, MockSession>,
    pending: HashMap<u64, oneshot::Sender<Value>>,
    next_req_id: u64,
}

fn default_config_options(model: &str, effort: &str) -> Value {
    json!([
        {
            "id": "model",
            "name": "Model",
            "category": "model",
            "type": "select",
            "currentValue": model,
            "options": [
                { "value": "mock-fast", "name": "Mock Fast (Rust Built-in Zero-LLM)" },
                { "value": "mock-deep", "name": "Mock Deep Diagnostic (Rust)" }
            ]
        },
        {
            "id": "reasoning_effort",
            "name": "Reasoning",
            "category": "thought_level",
            "type": "select",
            "currentValue": effort,
            "options": [
                { "value": "low", "name": "Low" },
                { "value": "medium", "name": "Medium" },
                { "value": "high", "name": "High" }
            ]
        }
    ])
}

fn extract_prompt_text(prompt_blocks: Option<&Value>) -> String {
    let Some(arr) = prompt_blocks.and_then(|v| v.as_array()) else {
        return String::new();
    };
    let mut parts = Vec::new();
    for blk in arr {
        if blk.get("type").and_then(|t| t.as_str()) == Some("text") {
            if let Some(txt) = blk.get("text").and_then(|t| t.as_str()) {
                parts.push(txt.to_string());
            }
        }
    }
    parts.join("\n")
}

async fn send_json<W: AsyncWrite + Unpin + Send>(writer: &Arc<Mutex<W>>, payload: &Value) {
    let line = format!("{}\n", payload);
    let mut w = writer.lock().await;
    let _ = w.write_all(line.as_bytes()).await;
    let _ = w.flush().await;
}

async fn send_update<W: AsyncWrite + Unpin + Send>(
    writer: &Arc<Mutex<W>>,
    session_id: &str,
    update: Value,
) {
    send_json(
        writer,
        &json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": session_id,
                "update": update
            }
        }),
    )
    .await;
}

async fn call_client_permission<W: AsyncWrite + Unpin + Send>(
    state: &Arc<Mutex<MockState>>,
    writer: &Arc<Mutex<W>>,
    session_id: &str,
    tool_call_id: &str,
    title: &str,
    kind: &str,
    raw_input: Value,
    cancel_flag: &Arc<AtomicBool>,
) -> Value {
    let (req_id, rx) = {
        let mut st = state.lock().await;
        let id = st.next_req_id;
        st.next_req_id += 1;
        let (tx, rx) = oneshot::channel();
        st.pending.insert(id, tx);
        (id, rx)
    };

    send_json(
        writer,
        &json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": "session/request_permission",
            "params": {
                "sessionId": session_id,
                "toolCall": {
                    "toolCallId": tool_call_id,
                    "title": title,
                    "kind": kind,
                    "rawInput": raw_input
                },
                "options": [
                    { "optionId": "allow_once", "name": "允许一次", "kind": "allow_once" },
                    { "optionId": "allow_always", "name": "本会话始终允许", "kind": "allow_always" },
                    { "optionId": "reject_once", "name": "拒绝", "kind": "reject_once" }
                ]
            }
        }),
    )
    .await;

    let waited = tokio::time::timeout(Duration::from_secs(30), async {
        tokio::pin!(rx);
        loop {
            if cancel_flag.load(Ordering::Relaxed) {
                return json!({ "outcome": { "outcome": "cancelled" } });
            }
            tokio::select! {
                res = &mut rx => {
                    return res.unwrap_or_else(|_| json!({ "outcome": { "outcome": "cancelled" } }));
                }
                _ = tokio::time::sleep(Duration::from_millis(50)) => {}
            }
        }
    })
    .await;

    if waited.is_err() {
        let mut st = state.lock().await;
        st.pending.remove(&req_id);
        return json!({ "outcome": { "outcome": "cancelled" } });
    }
    waited.unwrap()
}

async fn handle_prompt<W: AsyncWrite + Unpin + Send + 'static>(
    state: Arc<Mutex<MockState>>,
    writer: Arc<Mutex<W>>,
    rpc_id: Value,
    params: Value,
) {
    let sid = params
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let image_count = params
        .get("prompt")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|b| b.get("type").and_then(|t| t.as_str()) == Some("image"))
                .count()
        })
        .unwrap_or(0);

    let (cancel_flag, full_text, model_name) = {
        let mut st = state.lock().await;
        let Some(sess) = st.sessions.get_mut(&sid) else {
            send_json(
                &writer,
                &json!({
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "error": { "code": -32001, "message": format!("Unknown session: {}", sid) }
                }),
            )
            .await;
            return;
        };
        sess.cancel_flag.store(false, Ordering::Relaxed);
        let text = extract_prompt_text(params.get("prompt"));
        let user_text = text
            .split_once("操作员消息：\n")
            .map(|(_, t)| t.to_string())
            .unwrap_or_else(|| text.clone());
        sess.history.push(user_text);
        sess.tokens += (text.len() as u64 / 4).max(32);
        (sess.cancel_flag.clone(), text, sess.model.clone())
    };

    let user_text = full_text
        .split_once("操作员消息：\n")
        .map(|(_, t)| t)
        .unwrap_or(&full_text);
    let lower_user = user_text.to_lowercase();

    // 1. Slow cancellable turn
    if lower_user.contains("slow_cancel") {
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": "Running slow turn (cancellable)..." }
            }),
        )
        .await;
        for _ in 0..40 {
            if cancel_flag.load(Ordering::Relaxed) {
                send_update(
                    &writer,
                    &sid,
                    json!({
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "已响应取消指令并中断当前回合。" }
                    }),
                )
                .await;
                send_json(
                    &writer,
                    &json!({ "jsonrpc": "2.0", "id": rpc_id, "result": { "stopReason": "cancelled" } }),
                )
                .await;
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    send_update(
        &writer,
        &sid,
        json!({
            "sessionUpdate": "agent_thought_chunk",
            "content": { "type": "text", "text": format!("[rust-mock:{}] Analyzing user request.", model_name) }
        }),
    )
    .await;

    let mut reply_parts: Vec<String> = Vec::new();

    // 2. Permission scenarios (storm > sensitive > safe_read > other_read > exec > edit/permission)
    let triggers_storm = lower_user.contains("perm_storm");
    let triggers_sensitive = !triggers_storm && (lower_user.contains("runs/runtime.db") || lower_user.contains("敏感"));
    let triggers_safe_read = !triggers_storm && !triggers_sensitive && lower_user.contains("safe_read");
    let triggers_other_read = !triggers_storm && !triggers_sensitive && !triggers_safe_read && lower_user.contains("other_read");
    let triggers_exec = !triggers_storm && !triggers_sensitive && !triggers_safe_read && !triggers_other_read && lower_user.contains("exec_cmd");
    let triggers_edit = !triggers_storm
        && !triggers_sensitive
        && !triggers_safe_read
        && !triggers_other_read
        && !triggers_exec
        && (lower_user.contains("permission") || lower_user.contains("edit"));

    if triggers_storm {
        let mut decisions: Vec<String> = Vec::new();
        for idx in 1..=5 {
            let tc_id = format!("tc_storm_{}_{}", idx, &uuid::Uuid::new_v4().simple().to_string()[..5]);
            let title = "run_build_cmd".to_string();
            let raw_input = json!({ "command": "cargo build --release", "attempt": idx });
            send_update(
                &writer,
                &sid,
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": tc_id,
                    "title": title,
                    "kind": "execute",
                    "rawInput": raw_input,
                    "status": "pending"
                }),
            )
            .await;
            let perm_res = call_client_permission(
                &state,
                &writer,
                &sid,
                &tc_id,
                &title,
                "execute",
                raw_input,
                &cancel_flag,
            )
            .await;
            let outcome = perm_res.get("outcome").cloned().unwrap_or_else(|| json!({}));
            let decision = outcome
                .get("optionId")
                .and_then(|v| v.as_str())
                .or_else(|| outcome.get("outcome").and_then(|v| v.as_str()))
                .unwrap_or("cancelled")
                .to_string();
            decisions.push(decision.clone());
            let status = if decision == "allow_once" || decision == "allow_always" {
                "completed"
            } else {
                "failed"
            };
            send_update(
                &writer,
                &sid,
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": tc_id,
                    "status": status,
                    "rawOutput": format!("storm attempt {}: {}", idx, decision)
                }),
            )
            .await;
        }
        reply_parts.push(format!("权限风暴测试完成：decisions={:?}。", decisions));
    }

    if triggers_sensitive || triggers_safe_read || triggers_other_read || triggers_exec || triggers_edit {
        let (tc_id, title, kind, raw_input) = if triggers_sensitive {
            (
                format!("tc_sens_{}", &uuid::Uuid::new_v4().simple().to_string()[..6]),
                "read runs/runtime.db".to_string(),
                "read",
                json!({ "path": "runs/runtime.db" }),
            )
        } else if triggers_safe_read {
            (
                format!("tc_safe_{}", &uuid::Uuid::new_v4().simple().to_string()[..6]),
                "read_file README.md".to_string(),
                "read",
                json!({ "path": "README.md" }),
            )
        } else if triggers_other_read {
            (
                format!("tc_other_read_{}", &uuid::Uuid::new_v4().simple().to_string()[..6]),
                "read_file Cargo.toml".to_string(),
                "other",
                json!({ "path": "Cargo.toml" }),
            )
        } else if triggers_exec {
            (
                format!("tc_exec_{}", &uuid::Uuid::new_v4().simple().to_string()[..6]),
                "execute cargo test".to_string(),
                "execute",
                json!({ "command": "cargo test" }),
            )
        } else {
            (
                format!("tc_edit_{}", &uuid::Uuid::new_v4().simple().to_string()[..6]),
                "edit main.c".to_string(),
                "edit",
                json!({ "path": "main.c", "patch": "// mock edit" }),
            )
        };

        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": tc_id,
                "title": title,
                "kind": kind,
                "rawInput": raw_input,
                "status": "pending"
            }),
        )
        .await;

        let perm_res = call_client_permission(
            &state,
            &writer,
            &sid,
            &tc_id,
            &title,
            kind,
            raw_input,
            &cancel_flag,
        )
        .await;

        let outcome = perm_res.get("outcome").cloned().unwrap_or_else(|| json!({}));
        let decision = outcome
            .get("optionId")
            .and_then(|v| v.as_str())
            .or_else(|| outcome.get("outcome").and_then(|v| v.as_str()))
            .unwrap_or("cancelled");
        let status = if decision == "allow_once" || decision == "allow_always" {
            "completed"
        } else {
            "failed"
        };

        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": tc_id,
                "status": status,
                "rawOutput": format!("permission decision: {}", decision)
            }),
        )
        .await;
        reply_parts.push(format!("权限请求 `{}` 处理结果：`{}`。", title, decision));
    }

    // 2b. Echo full prompt context for deterministic handoff/switch verification
    if lower_user.contains("echo_context") {
        let preview: String = full_text.chars().take(1800).collect();
        reply_parts.push(format!(
            "[CTX_ECHO chars={}]\n{}",
            full_text.chars().count(),
            preview
        ));
    }

    // 3. Patch suggestion scenario
    if lower_user.contains("patch") || lower_user.contains("baud") || lower_user.contains("波特率") {
        reply_parts.push(
            "建议调整波特率参数后重试：\n```wf_param_patch\n{\"param_patch\": {\"baud_rate\": 115200}, \"diagnosis\": \"Mock suggested baud rate patch\"}\n```"
                .to_string(),
        );
    }

    // 4. Studio Copilot GraphIR patch scenario & Batch 8 Graph execution scenarios
    let lower_full = full_text.to_lowercase();
    let run_id = regex::Regex::new(r"run_\d+_\d+_[a-z0-9]+")
        .ok()
        .and_then(|re| re.find(&full_text).map(|m| m.as_str().to_string()))
        .unwrap_or_else(|| "run_unknown".to_string());

    if lower_full.contains("wf_route_decision") {
        let mut handles: Vec<String> = Vec::new();
        if let Ok(re) = regex::Regex::new(r"AVAILABLE_ROUTES_JSON\s*=\s*(\[.*\])") {
            if let Some(cap) = re.captures(&full_text) {
                if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&cap[1]) {
                    for r in arr {
                        if let Some(h) = r.get("handle").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                            handles.push(h.to_string());
                        }
                    }
                }
            }
        }
        let mut chosen = handles.first().cloned().unwrap_or_else(|| "default".to_string());
        if (lower_full.contains("\"quick_mode\": true") || lower_full.contains("quick_mode=true")) && handles.len() > 1 {
            chosen = handles.last().cloned().unwrap_or(chosen);
        }
        for h in &handles {
            let hl = h.to_ascii_lowercase();
            if lower_full.contains(&format!("force_branch={}", hl))
                || lower_full.contains(&format!("\"force_branch\": \"{}\"", hl))
            {
                chosen = h.clone();
                break;
            }
        }
        let dynamic_tasks = json!([
            { "id": "SYS", "name": "系统控制与时钟 (SYS)", "chapter": "Ch.2" },
            { "id": "UART0", "name": "通用异步串口 (UART0)", "chapter": "Ch.8" },
            { "id": "ADC0", "name": "高精度模数转换 (ADC0)", "chapter": "Ch.11" }
        ]);
        let decision = json!({
            "branch": chosen,
            "rationale": format!("AI 综合评估输入规格与上下文后，决策进入 `{}` 分支并拆解 3 个并行子任务。", chosen),
            "dynamic_tasks": dynamic_tasks,
        });
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": format!("Evaluating semantic routes {:?} -> selecting `{}`.", handles, chosen) }
            }),
        )
        .await;
        reply_parts.clear();
        reply_parts.push(format!(
            "已完成语义路由与任务规划，选定分支 `{}`。\n\n```wf_route_decision\n{}\n```",
            chosen,
            serde_json::to_string_pretty(&decision).unwrap_or_default()
        ));
    } else if lower_full.contains("wf_heal_action") {
        let heal = if lower_full.contains("force_escalate") {
            json!({
                "action": "escalate",
                "param_patch": {},
                "diagnosis": "检测到不可自动修复的硬件/规格冲突，升级人工处理。"
            })
        } else {
            json!({
                "action": "patch_inputs",
                "param_patch": { "simulate_script_error": false, "auto_healed": true },
                "diagnosis": "AI 诊断发现脚本校验因模拟异常标志失败，已自动修正输入参数并触发重跑验证。"
            })
        };
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": format!("Diagnosing deterministic step failure for {}...", run_id) }
            }),
        )
        .await;
        reply_parts.clear();
        reply_parts.push(format!(
            "{}\n\n```wf_heal_action\n{}\n```",
            heal["diagnosis"].as_str().unwrap_or(""),
            serde_json::to_string_pretty(&heal).unwrap_or_default()
        ));
    } else if lower_full.contains("wf_gate_brief") {
        let brief = json!({
            "summary": "AI 预审完成：所有并行章节产物均已通过结构校验；如确认参数与关键结果无误，可直接批准放行。",
            "risk_assessment": "low",
            "recommended_decision": "approve",
            "recommended_note": "AI 预审通过：并行提取与校验结果一致，建议放行生成交付物。",
            "recommended_edits": {},
            "findings": [
                { "item": "并行提取完整性", "severity": "info", "recommendation": "3 个核心模块均已产出有效中间表" },
                { "item": "基址与位域一致性", "severity": "low", "recommendation": "与基线匹配，未发现阻断级冲突" }
            ]
        });
        reply_parts.clear();
        reply_parts.push(format!(
            "已为人工确认门生成结构化预审简报（仅提供决策建议，需由操作员最终裁决）。\n\n```wf_gate_brief\n{}\n```",
            serde_json::to_string_pretty(&brief).unwrap_or_default()
        ));
    } else if lower_full.contains("wf_node_outputs") {
        let out_dir = regex::Regex::new(r"OUTPUT_DIR\s*=\s*([^\r\n]+)")
            .ok()
            .and_then(|re| re.captures(&full_text).map(|c| c[1].trim().to_string()))
            .unwrap_or_else(|| ".".to_string());
        let contract: Value = regex::Regex::new(r"OUTPUT_CONTRACT_JSON\s*=\s*(\{.*\})")
            .ok()
            .and_then(|re| re.captures(&full_text))
            .and_then(|c| serde_json::from_str(&c[1]).ok())
            .unwrap_or_else(|| json!({}));
        let rework_note = regex::Regex::new(r"REWORK_FEEDBACK\s*:\s*([^\r\n]+)")
            .ok()
            .and_then(|re| re.captures(&full_text).map(|c| c[1].trim().to_string()))
            .unwrap_or_default();
        let _ = std::fs::create_dir_all(&out_dir);
        let mut produced = serde_json::Map::new();
        if let Some(cmap) = contract.as_object() {
            for (key, spec) in cmap {
                let stype = spec
                    .get("type")
                    .and_then(|v| v.as_str())
                    .unwrap_or("string");
                match stype {
                    "file_path" | "artifact_ref" | "report_ref" => {
                        let ext = spec
                            .get("accept")
                            .and_then(|v| v.as_array())
                            .and_then(|a| a.first())
                            .and_then(|v| v.as_str())
                            .unwrap_or(".json");
                        let fpath = std::path::PathBuf::from(&out_dir).join(format!("{}{}", key, ext));
                        let stub = json!({
                            "generated_by": "mock-acp-rust",
                            "key": key,
                            "rework_feedback": rework_note,
                        });
                        let _ = std::fs::write(&fpath, serde_json::to_string_pretty(&stub).unwrap_or_default());
                        produced.insert(
                            key.clone(),
                            json!(fpath.to_string_lossy().replace('\\', "/")),
                        );
                    }
                    "number" => {
                        produced.insert(key.clone(), json!(if rework_note.is_empty() { 18 } else { 19 }));
                    }
                    "boolean" => {
                        produced.insert(key.clone(), json!(true));
                    }
                    "json" => {
                        produced.insert(
                            key.clone(),
                            json!({ "ok": true, "rework_applied": !rework_note.is_empty() }),
                        );
                    }
                    _ => {
                        produced.insert(
                            key.clone(),
                            json!(if rework_note.is_empty() {
                                "mock_ok".to_string()
                            } else {
                                format!("reworked: {}", rework_note)
                            }),
                        );
                    }
                }
            }
        }
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": format!("Executing skill node contract for {} (rework={}).", run_id, !rework_note.is_empty()) }
            }),
        )
        .await;
        reply_parts.clear();
        let note_suffix = if rework_note.is_empty() {
            String::new()
        } else {
            format!("（已按打回批注修订：{}）", rework_note)
        };
        reply_parts.push(format!(
            "已完成 Skill 节点任务{}。\n\n```wf_node_outputs\n{}\n```",
            note_suffix,
            serde_json::to_string_pretty(&Value::Object(produced)).unwrap_or_default()
        ));
    } else if lower_full.contains("wf_tracker_action") {
        let msg = if lower_full.contains("[milestone:") {
            let milestone = regex::Regex::new(r"\[MILESTONE:([^\]]+)\]")
                .ok()
                .and_then(|re| re.captures(&full_text).map(|c| c[1].to_string()))
                .unwrap_or_else(|| "update".to_string());
            let mut m = format!(
                "【全流程盯盘播报 · {}】已同步 `{}` 最新进展。\n- 上游节点状态与脱敏产出已完整保留在当前 Harness 会话中。",
                milestone, run_id
            );
            if lower_full.contains("waiting_human") {
                let gate_id = regex::Regex::new(r#"current_step_id["']?\s*[:=]\s*["']?([a-zA-Z0-9_-]+)"#)
                    .ok()
                    .and_then(|re| re.captures(&full_text).map(|c| c[1].to_string()))
                    .unwrap_or_else(|| "gate_final_review".to_string());
                let act = json!({ "action": "open_gate", "step_id": gate_id, "label": format!("打开审核门 ({})", gate_id) });
                m.push_str(&format!(
                    "\n\n```wf_tracker_action\n{}\n```",
                    serde_json::to_string_pretty(&act).unwrap_or_default()
                ));
            }
            m
        } else if user_text.contains("复盘") || lower_user.contains("post_mortem") || user_text.contains("总结") {
            format!(
                "### 全流程运行复盘（{}）\n- 本次跟踪由同一 Harness 会话全程记忆。\n- 关键观察：并行扇出压缩了单模块耗时；确定性脚本配合 AI 自愈化解了异常；L2 门禁前的 AI 预审缩短了人工核对时间。",
                run_id
            )
        } else if user_text.contains("重跑") || lower_user.contains("rerun") {
            let act = json!({ "action": "rerun_from_step", "step_id": "verify_and_diff", "note": "AI 监工建议从此步重跑" });
            format!(
                "已定位到核验阶段，你可以点击下方动作卡直接从 `verify_and_diff` 断点重跑：\n\n```wf_tracker_action\n{}\n```",
                serde_json::to_string_pretty(&act).unwrap_or_default()
            )
        } else {
            format!(
                "【全流程 AI 监工 · {}】我正持有本运行的连续 Harness 会话。\n收到你的询问：「{}」。",
                run_id,
                user_text.chars().take(100).collect::<String>()
            )
        };
        reply_parts.clear();
        reply_parts.push(msg);
    } else if lower_full.contains("wf_graph_patch") {
        let (reply_text, patch_obj) = if user_text.contains("扇出") || lower_user.contains("foreach") {
            (
                "已按你的要求在画布中新增「AI 并行扇出分析 (`foreach`)」节点并整理布局，你可以点击应用直接生效。",
                json!({
                    "ops": [
                        {
                            "op": "add_node",
                            "node": {
                                "id": "ai_parallel_fanout",
                                "kind": "foreach",
                                "name": "AI 并行扇出分析",
                                "description": "动态并行处理子任务并聚合结果",
                                "risk": "L1",
                                "inputs": {},
                                "input_ports": [],
                                "outputs": [{ "key": "results", "label": "聚合结果", "type": "json" }],
                                "config": {
                                    "items": [
                                        { "id": "unit_a", "name": "子任务 A" },
                                        { "id": "unit_b", "name": "子任务 B" }
                                    ],
                                    "max_concurrency": 3,
                                    "worker_kind": "agent_skill",
                                    "provider_id": "mock-acp",
                                    "prompt_template": "处理并行单元 {{item.name}} 并输出结构化结果。"
                                }
                            }
                        },
                        { "op": "auto_layout" }
                    ]
                }),
            )
        } else if user_text.contains("自愈") || lower_user.contains("self_heal") {
            (
                "已为脚本节点开启 AI 自动自愈闭环（失败后最多自动诊断改参重试 2 轮）。",
                json!({
                    "ops": [{
                        "op": "update_node",
                        "node_id": "stage0_scan",
                        "patch": {
                            "config": {
                                "self_heal": {
                                    "enabled": true,
                                    "provider_id": "mock-acp",
                                    "max_rounds": 2,
                                    "auto_retry": true
                                }
                            }
                        }
                    }]
                }),
            )
        } else if user_text.contains("路由") || user_text.contains("规划") || lower_user.contains("router") {
            (
                "已新增「AI 动态规划路由 (`agent_router`)」节点并自动排版。",
                json!({
                    "ops": [
                        {
                            "op": "add_node",
                            "node": {
                                "id": "ai_dynamic_router",
                                "kind": "agent_router",
                                "name": "AI 动态规划路由",
                                "description": "由 AI 研判上下文后动态决策分支与子任务列表",
                                "risk": "L0",
                                "inputs": {},
                                "input_ports": [],
                                "outputs": [
                                    { "key": "branch", "label": "决策分支", "type": "string" },
                                    { "key": "dynamic_tasks", "label": "动态子任务", "type": "json" }
                                ],
                                "config": {
                                    "provider_id": "mock-acp",
                                    "prompt_template": "研判当前输入并决策走标准流程还是深度排查分支。",
                                    "routes": [
                                        { "handle": "standard", "label": "标准流", "description": "常规路径" },
                                        { "handle": "deep_check", "label": "深度排查", "description": "异常上下文时触发" }
                                    ],
                                    "default_handle": "standard"
                                }
                            }
                        },
                        { "op": "auto_layout" }
                    ]
                }),
            )
        } else {
            let snippet: String = user_text.chars().take(120).collect();
            (
                "已根据你的描述生成画布变更建议（新增 AI 复核节点并自动排版），请点击下方按钮应用到画布。",
                json!({
                    "ops": [
                        {
                            "op": "add_node",
                            "node": {
                                "id": "ai_review_helper",
                                "kind": "agent_skill",
                                "name": "AI 质量复核助手",
                                "description": "根据上下文补充 AI 深度复核与总结",
                                "risk": "L1",
                                "inputs": {},
                                "input_ports": [],
                                "outputs": [{ "key": "review_md", "label": "复核报告", "type": "report_ref" }],
                                "config": {
                                    "provider_id": "mock-acp",
                                    "supervision_mode": "dev",
                                    "permission_policy": "ask_all",
                                    "exec_mode": "supervised",
                                    "skills": [],
                                    "prompt_template": format!("根据用户指令执行质量复核：{}", snippet),
                                    "output_contract": {
                                        "review_md": { "type": "report_ref", "required": true, "must_exist": true, "accept": [".md"] }
                                    }
                                }
                            }
                        },
                        { "op": "auto_layout" }
                    ]
                }),
            )
        };
        reply_parts.clear();
        reply_parts.push(format!(
            "{}\n\n```wf_graph_patch\n{}\n```",
            reply_text,
            serde_json::to_string_pretty(&patch_obj).unwrap_or_default()
        ));
    }

    if reply_parts.is_empty() {
        let img_suffix = if image_count > 0 {
            format!("（已接收 {} 张图片）", image_count)
        } else {
            String::new()
        };
        reply_parts.push(format!(
            "[Rust Mock ACP / {}] 已收到指令：{}{}",
            model_name,
            user_text.trim().chars().take(200).collect::<String>(),
            img_suffix
        ));
    } else if image_count > 0 {
        reply_parts.push(format!("（已接收 {} 张图片）", image_count));
    }

    let final_msg = reply_parts.join("\n\n");
    send_update(
        &writer,
        &sid,
        json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": final_msg }
        }),
    )
    .await;

    let (used_tokens, turn_count) = {
        let mut st = state.lock().await;
        if let Some(sess) = st.sessions.get_mut(&sid) {
            sess.tokens += 480;
            (sess.tokens, sess.history.len() as u64)
        } else {
            (480, 1)
        }
    };
    let turn_input = 1000 + turn_count * 600;
    let turn_cached = if turn_count > 1 {
        (turn_input * 86) / 100
    } else {
        (turn_input * 45) / 100
    };
    let turn_output = 120u64;
    send_update(
        &writer,
        &sid,
        json!({
            "sessionUpdate": "usage_update",
            "used": used_tokens,
            "size": 128000
        }),
    )
    .await;

    let stop_reason = if cancel_flag.load(Ordering::Relaxed) {
        "cancelled"
    } else {
        "end_turn"
    };
    send_json(
        &writer,
        &json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": {
                "stopReason": stop_reason,
                "usage": {
                    "inputTokens": turn_input,
                    "cachedReadTokens": turn_cached,
                    "outputTokens": turn_output,
                    "totalTokens": turn_input + turn_output
                }
            }
        }),
    )
    .await;
}

/// Serves the built-in Mock ACP v1 protocol over any async reader/writer pair (stdio or duplex).
pub async fn serve_io<R, W>(reader: R, writer: W)
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let state = Arc::new(Mutex::new(MockState {
        sessions: HashMap::new(),
        archived: HashMap::new(),
        pending: HashMap::new(),
        next_req_id: 9000,
    }));
    let writer = Arc::new(Mutex::new(writer));
    let mut lines = BufReader::new(reader).lines();

    while let Ok(Some(raw)) = lines.next_line().await {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if !msg.is_object() {
            continue;
        }

        let has_id = msg.get("id").map(|v| !v.is_null()).unwrap_or(false);
        let method = msg.get("method").and_then(|v| v.as_str()).map(String::from);

        // Inbound response to our server->client request (e.g., session/request_permission)
        if has_id && method.is_none() {
            if let Some(req_id) = msg.get("id").and_then(|v| v.as_u64()) {
                let tx = {
                    let mut st = state.lock().await;
                    st.pending.remove(&req_id)
                };
                if let Some(tx) = tx {
                    let result = msg.get("result").cloned().unwrap_or_else(|| {
                        json!({ "outcome": { "outcome": "cancelled" } })
                    });
                    let _ = tx.send(result);
                }
            }
            continue;
        }

        let Some(method) = method else {
            continue;
        };
        let rpc_id = msg.get("id").cloned().unwrap_or(Value::Null);
        let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

        match method.as_str() {
            "initialize" => {
                send_json(
                    &writer,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "result": {
                            "protocolVersion": 1,
                            "agentInfo": {
                                "name": "orlo-mock-acp-rust",
                                "version": "2.0.0",
                                "pid": std::process::id()
                            },
                            "agentCapabilities": {
                                "mcpCapabilities": { "http": false },
                                "promptCapabilities": {
                                    "image": true,
                                    "audio": false,
                                    "embeddedContext": false
                                },
                                "sessionCapabilities": {
                                    "close": {},
                                    "resume": {},
                                    "load": {}
                                }
                            },
                            "authMethods": []
                        }
                    }),
                )
                .await;
            }
            "authenticate" => {
                send_json(&writer, &json!({ "jsonrpc": "2.0", "id": rpc_id, "result": {} })).await;
            }
            "session/new" => {
                let sid = format!("mock_rs_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
                {
                    let mut st = state.lock().await;
                    st.sessions.insert(
                        sid.clone(),
                        MockSession {
                            model: "mock-fast".to_string(),
                            effort: "medium".to_string(),
                            tokens: 0,
                            history: Vec::new(),
                            cancel_flag: Arc::new(AtomicBool::new(false)),
                        },
                    );
                }
                send_json(
                    &writer,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "result": {
                            "sessionId": sid,
                            "configOptions": default_config_options("mock-fast", "medium")
                        }
                    }),
                )
                .await;
            }
            "session/set_config_option" => {
                let sid = params.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
                let cid = params.get("configId").and_then(|v| v.as_str()).unwrap_or("");
                let val = params.get("value").and_then(|v| v.as_str()).unwrap_or("");
                let opts = {
                    let mut st = state.lock().await;
                    if let Some(sess) = st.sessions.get_mut(sid) {
                        if cid == "model" {
                            sess.model = val.to_string();
                        } else if cid == "reasoning_effort" {
                            sess.effort = val.to_string();
                        }
                        Some(default_config_options(&sess.model, &sess.effort))
                    } else {
                        None
                    }
                };
                if let Some(opts) = opts {
                    send_update(
                        &writer,
                        sid,
                        json!({
                            "sessionUpdate": "config_option_update",
                            "configOptions": opts
                        }),
                    )
                    .await;
                    send_json(
                        &writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": { "configOptions": opts }
                        }),
                    )
                    .await;
                } else {
                    send_json(
                        &writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "error": { "code": -32001, "message": "Unknown session" }
                        }),
                    )
                    .await;
                }
            }
            "session/resume" | "session/load" => {
                let sid = params
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let opts = {
                    let mut st = state.lock().await;
                    let existing = st
                        .sessions
                        .remove(&sid)
                        .or_else(|| st.archived.remove(&sid));
                    let mut sess = existing.unwrap_or(MockSession {
                        model: "mock-fast".to_string(),
                        effort: "medium".to_string(),
                        tokens: 0,
                        history: Vec::new(),
                        cancel_flag: Arc::new(AtomicBool::new(false)),
                    });
                    sess.cancel_flag = Arc::new(AtomicBool::new(false));
                    let opts = default_config_options(&sess.model, &sess.effort);
                    st.sessions.insert(sid.clone(), sess);
                    opts
                };
                send_json(
                    &writer,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "result": {
                            "sessionId": sid,
                            "configOptions": opts
                        }
                    }),
                )
                .await;
            }
            "session/cancel" => {
                let sid = params.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
                let st = state.lock().await;
                if let Some(sess) = st.sessions.get(sid) {
                    sess.cancel_flag.store(true, Ordering::Relaxed);
                }
            }
            "session/close" => {
                let sid = params
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                {
                    let mut st = state.lock().await;
                    if let Some(sess) = st.sessions.remove(&sid) {
                        sess.cancel_flag.store(true, Ordering::Relaxed);
                        st.archived.insert(sid, sess);
                    }
                }
                if !rpc_id.is_null() {
                    send_json(&writer, &json!({ "jsonrpc": "2.0", "id": rpc_id, "result": {} }))
                        .await;
                }
            }
            "session/prompt" => {
                let st = Arc::clone(&state);
                let wr = Arc::clone(&writer);
                tokio::spawn(async move {
                    handle_prompt(st, wr, rpc_id, params).await;
                });
            }
            other => {
                if !rpc_id.is_null() {
                    send_json(
                        &writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "error": {
                                "code": -32601,
                                "message": format!("Method not found: {}", other)
                            }
                        }),
                    )
                    .await;
                }
            }
        }
    }
}

/// Serves the built-in Mock ACP v1 server on process stdin/stdout (`orlo mock-acp`).
pub async fn serve_stdio() {
    serve_io(tokio::io::stdin(), tokio::io::stdout()).await;
}
