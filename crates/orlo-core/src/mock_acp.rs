//! Built-in zero-LLM Rust Mock ACP v1 JSON-RPC 2.0 server (`wf mock-acp` and in-process duplex).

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

    let waited = tokio::time::timeout(Duration::from_secs(300), async {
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

    match waited {
        Ok(val) => val,
        Err(_) => {
            let mut st = state.lock().await;
            st.pending.remove(&req_id);
            json!({ "outcome": { "outcome": "cancelled" } })
        }
    }
}

fn parse_chaos_ms(lower: &str, key: &str, default_ms: u64, min_ms: u64, max_ms: u64) -> u64 {
    let prefix = format!("[chaos:{}=", key);
    if let Some((_, rest)) = lower.split_once(&prefix) {
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(val) = digits.parse::<u64>() {
            return val.clamp(min_ms, max_ms);
        }
    }
    default_ms
}

async fn sleep_cancellable(cancel_flag: &AtomicBool, total_ms: u64) -> bool {
    let mut remaining = total_ms;
    while remaining > 0 {
        if cancel_flag.load(Ordering::Relaxed) {
            return true;
        }
        let step = remaining.min(40);
        tokio::time::sleep(Duration::from_millis(step)).await;
        remaining -= step;
    }
    cancel_flag.load(Ordering::Relaxed)
}

async fn finish_cancelled_turn<W: AsyncWrite + Unpin + Send>(
    writer: &Arc<Mutex<W>>,
    sid: &str,
    rpc_id: Value,
) {
    send_update(
        writer,
        sid,
        json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "已响应取消指令并中断当前回合。" }
        }),
    )
    .await;
    send_json(
        writer,
        &json!({ "jsonrpc": "2.0", "id": rpc_id, "result": { "stopReason": "cancelled" } }),
    )
    .await;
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
        let max_ticks = if lower_user.contains("slow_cancel_long") {
            600
        } else {
            40
        };
        for _ in 0..max_ticks {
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

    let lower_full = full_text.to_lowercase();
    let is_structured_internal = lower_full.contains("wf_memory_extract_v1")
        || lower_full.contains("wf_memory_items")
        || lower_full.contains("wf_theme_generate_v1")
        || lower_full.contains("wf_theme_spec")
        || lower_full.contains("wf_auto_title_v1")
        || lower_full.contains("wf_handoff_compact_v1");

    // 1b. Zero-LLM chaos scripts for black-box, physics-sentinel, and FTS5 stress testing
    if !is_structured_internal && lower_user.contains("[chaos:queue_hold]") {
        let hold_ms = parse_chaos_ms(&lower_user, "hold_ms", 1400, 100, 5000);
        let tc_id = format!("tc_chaos_hold_{}", &uuid::Uuid::new_v4().simple().to_string()[..6]);
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": format!("[chaos:queue_hold] Holding active turn for {}ms...", hold_ms) }
            }),
        )
        .await;
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": tc_id,
                "title": "cargo build --workspace",
                "kind": "execute",
                "rawInput": { "command": "cargo build --workspace", "hold_ms": hold_ms },
                "status": "in_progress"
            }),
        )
        .await;
        if sleep_cancellable(&cancel_flag, hold_ms).await {
            send_update(
                &writer,
                &sid,
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": tc_id,
                    "status": "failed",
                    "rawOutput": "cancelled"
                }),
            )
            .await;
            finish_cancelled_turn(&writer, &sid, rpc_id).await;
            return;
        }
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": tc_id,
                "status": "completed",
                "rawOutput": "build finished cleanly"
            }),
        )
        .await;
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": format!("[QUEUE_HOLD_DONE] {}", user_text.trim()) }
            }),
        )
        .await;
        send_update(
            &writer,
            &sid,
            json!({ "sessionUpdate": "usage_update", "used": 2400, "size": 128000 }),
        )
        .await;
        send_json(
            &writer,
            &json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {
                    "stopReason": "end_turn",
                    "usage": { "inputTokens": 2200, "cachedReadTokens": 1800, "outputTokens": 200, "totalTokens": 2400 }
                }
            }),
        )
        .await;
        return;
    }

    if !is_structured_internal && (lower_user.contains("[demo:plan]") || lower_user.contains("[chaos:plan]")) {
        let all_done = lower_user.contains("[demo:plan_done]");
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": "拆解执行步骤并同步实时任务清单..." }
            }),
        )
        .await;
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "plan",
                "focus": "Upgrading SubSession queue tray and verifying M3 layout",
                "entries": [
                    { "content": "升级引擎图标自定义与动态校验规则", "status": "completed", "priority": "high" },
                    { "content": "重构引擎名称显示与高清自定义图标库", "status": "completed", "priority": "high" },
                    { "content": "同步子代理排队机制并重设计两大配置弹窗", "status": if all_done { "completed" } else { "in_progress" }, "priority": "medium" },
                    { "content": "执行 --test-mode 全景浏览器视觉验收", "status": if all_done { "completed" } else { "pending" }, "priority": "medium" }
                ]
            }),
        )
        .await;
    }

    if !is_structured_internal && lower_user.contains("[chaos:marathon]") {
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": "正在拆解硬件与软件联合排查任务..." }
            }),
        )
        .await;
        if sleep_cancellable(&cancel_flag, 40).await {
            finish_cancelled_turn(&writer, &sid, rpc_id).await;
            return;
        }
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "已完成初步定位，接下来并行检索寄存器配置与测量参数。\n\n" }
            }),
        )
        .await;
        let tc1 = format!("tc_m1_{}", &uuid::Uuid::new_v4().simple().to_string()[..5]);
        let tc2 = format!("tc_m2_{}", &uuid::Uuid::new_v4().simple().to_string()[..5]);
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": tc1,
                "title": "orlo_batch_search",
                "kind": "search",
                "rawInput": { "pattern": "W6729 P1.4" },
                "status": "pending"
            }),
        )
        .await;
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": tc2,
                "title": "read_file",
                "kind": "read",
                "rawInput": { "path": "docs/w6729_test.md" },
                "status": "pending"
            }),
        )
        .await;
        if sleep_cancellable(&cancel_flag, 50).await {
            finish_cancelled_turn(&writer, &sid, rpc_id).await;
            return;
        }
        send_update(
            &writer,
            &sid,
            json!({ "sessionUpdate": "tool_call_update", "toolCallId": tc1, "status": "completed", "rawOutput": "2 matches" }),
        )
        .await;
        send_update(
            &writer,
            &sid,
            json!({ "sessionUpdate": "tool_call_update", "toolCallId": tc2, "status": "completed", "rawOutput": "100 Ohm dummy load" }),
        )
        .await;

        let default_stall = if lower_user.contains("[chaos:fast]") { 120 } else { 2700 };
        let stall_ms = parse_chaos_ms(&lower_user, "stall_ms", default_stall, 0, 4000);
        if sleep_cancellable(&cancel_flag, stall_ms).await {
            finish_cancelled_turn(&writer, &sid, rpc_id).await;
            return;
        }

        let chunks = [
            "### 排查结果与参数计算\n\n假负载功耗 $P = U^2 / R = 9 / R$：\n\n",
            "$$\\eta = \\frac{I_{\\text{LED}}}{I_{\\text{LED}} + I_{\\text{dummy}}} \\times 100\\%$$\n\n",
            "```text\n+------------------+     +---------------------+\n| 稳压源 CH1 5.00V |--->| Pin 9 : VDD (W6729) |\n| 限流 100 mA      |    | Pin 21: P1.4 恒流   |\n+------------------+     +---------------------+\n```\n\n",
            "| 阻值 | 电流 | 结论 |\n| --- | --- | --- |\n| 100 Ω | 30 mA | 黄金区间 |\n\n",
            "结论：稳压源 CH1 5.00V 配合 100 Ω 假负载可覆盖 W6729 P1.4 恒流测试。",
        ];
        for (idx, chunk) in chunks.iter().enumerate() {
            send_update(
                &writer,
                &sid,
                json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": chunk }
                }),
            )
            .await;
            if idx + 1 < chunks.len() && sleep_cancellable(&cancel_flag, 45).await {
                finish_cancelled_turn(&writer, &sid, rpc_id).await;
                return;
            }
        }
        send_update(
            &writer,
            &sid,
            json!({ "sessionUpdate": "usage_update", "used": 12740, "size": 128000 }),
        )
        .await;
        send_json(
            &writer,
            &json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {
                    "stopReason": "end_turn",
                    "usage": {
                        "inputTokens": 12400,
                        "cachedReadTokens": 10912,
                        "outputTokens": 340,
                        "totalTokens": 12740
                    }
                }
            }),
        )
        .await;
        return;
    }

    if !is_structured_internal && lower_user.contains("[chaos:dirty]") {
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": "\u{1b}[33m[WARN]\u{1b}[0m 串口接收含非标准帧与超长日志..." }
            }),
        )
        .await;
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": {
                    "type": "text",
                    "text": "串口原始帧记录 (W6729_GBK_SIM: 温度=25.4℃ 电流=19.8mA [0xAA 0x55]):\n```c\nvoid uart_isr(void) {\n"
                }
            }),
        )
        .await;
        if sleep_cancellable(&cancel_flag, 60).await {
            finish_cancelled_turn(&writer, &sid, rpc_id).await;
            return;
        }
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "  SBUF = 0x5A;\n}\n```\n\n" }
            }),
        )
        .await;
        let long_line = "A1B2".repeat(2560); // 10,240 unbroken chars
        send_update(
            &writer,
            &sid,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": format!("```text\n{}\n```\n", long_line) }
            }),
        )
        .await;
        send_update(
            &writer,
            &sid,
            json!({ "sessionUpdate": "usage_update", "used": 4800, "size": 128000 }),
        )
        .await;
        send_json(
            &writer,
            &json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {
                    "stopReason": "end_turn",
                    "usage": {
                        "inputTokens": 3200,
                        "cachedReadTokens": 2400,
                        "outputTokens": 1600,
                        "totalTokens": 4800
                    }
                }
            }),
        )
        .await;
        return;
    }

    // 2. Permission scenarios (storm > sensitive > safe_read > other_read > exec > edit/permission)
    let triggers_storm = !is_structured_internal && lower_user.contains("perm_storm");
    let triggers_sensitive = !is_structured_internal
        && !triggers_storm
        && (lower_user.contains("runs/runtime.db") || lower_user.contains("敏感"));
    let triggers_safe_read = !is_structured_internal
        && !triggers_storm
        && !triggers_sensitive
        && lower_user.contains("safe_read");
    let triggers_other_read = !is_structured_internal
        && !triggers_storm
        && !triggers_sensitive
        && !triggers_safe_read
        && lower_user.contains("other_read");
    let triggers_exec = !is_structured_internal
        && !triggers_storm
        && !triggers_sensitive
        && !triggers_safe_read
        && !triggers_other_read
        && lower_user.contains("exec_cmd");
    let triggers_edit = !is_structured_internal
        && !triggers_storm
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
                json!({
                    "CommandLine": "cargo test --workspace",
                    "command": "cargo test",
                    "toolSummary": "Run workspace tests to verify changes"
                }),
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
        let preview: String = full_text.chars().take(4000).collect();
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
        let ws_dir_opt = regex::Regex::new(r"WORKSPACE_DIR\s*=\s*([^\r\n]+)")
            .ok()
            .and_then(|re| re.captures(&full_text).map(|c| c[1].trim().to_string()))
            .filter(|s| !s.is_empty());
        let reply_only_report = lower_full.contains("[mock:report_reply_only]");
        let stray_ws_report = lower_full.contains("[mock:stray_ws_report]");
        let _ = std::fs::create_dir_all(&out_dir);
        let mut produced = serde_json::Map::new();
        if let Some(cmap) = contract.as_object() {
            for (key, spec) in cmap {
                let stype = spec
                    .get("type")
                    .and_then(|v| v.as_str())
                    .unwrap_or("string");
                match stype {
                    "report_ref" if reply_only_report => {
                        produced.insert(key.clone(), json!(format!("{}.md", key)));
                    }
                    "report_ref" if stray_ws_report => {
                        let fname = format!("{}.md", key);
                        if let Some(ref wdir) = ws_dir_opt {
                            let stray_path = std::path::PathBuf::from(wdir).join(&fname);
                            let _ = std::fs::write(
                                &stray_path,
                                format!("# Stray Report {}\n\nRescued from workspace root.\n", key),
                            );
                        }
                        produced.insert(key.clone(), json!(fname));
                    }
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
    } else if lower_full.contains("wf_unit_digest") {
        let proj_name = regex::Regex::new(r"PROJECT_ID\s*=\s*([^\r\n]+)")
            .ok()
            .and_then(|re| re.captures(&full_text).map(|c| c[1].trim().to_string()))
            .unwrap_or_else(|| "unit".to_string());
        let has_drift = lower_full.contains("[force_drift]");
        let digest = json!({
            "summary": if has_drift {
                format!("只读勘察完成（{}）：检测到 1 项跨工程接口字段差异待对齐。", proj_name)
            } else {
                format!("只读勘察完成（{}）：目录结构与基线约定一致，未发现阻断级冲突。", proj_name)
            },
            "findings": if has_drift {
                json!([{
                    "severity": "P1",
                    "item": "共享接口字段不一致",
                    "detail": format!("{} 与同批子项目存在约定字段差异，建议发起联席评审。", proj_name)
                }])
            } else {
                json!([{
                    "severity": "INFO",
                    "item": "只读基线健康",
                    "detail": format!("{} 已完成只读扫描与约定核验，零源码写入。", proj_name)
                }])
            },
            "risk": if has_drift { "medium" } else { "low" }
        });
        reply_parts.clear();
        reply_parts.push(format!(
            "已完成子项目只读勘察简报。\n\n```wf_unit_digest\n{}\n```",
            serde_json::to_string_pretty(&digest).unwrap_or_default()
        ));
    } else if lower_full.contains("wf_board_opinion") {
        let role = regex::Regex::new(r"BOARD_ROLE\s*=\s*([a-zA-Z0-9_-]+)")
            .ok()
            .and_then(|re| re.captures(&full_text).map(|c| c[1].trim().to_ascii_lowercase()))
            .unwrap_or_else(|| "planner".to_string());
        let round_num: usize = regex::Regex::new(r"BOARD_ROUND\s*=\s*(\d+)")
            .ok()
            .and_then(|re| re.captures(&full_text).and_then(|c| c[1].parse::<usize>().ok()))
            .unwrap_or(1);
        let force_p0 = lower_full.contains("[force_p0_conflict]")
            || lower_full.contains("p0_conflict")
            || lower_full.contains("force_p0=true");

        let opinion = if round_num <= 1 {
            match role.as_str() {
                "coder" => json!({
                    "role": "coder",
                    "stance": "PROPOSAL",
                    "severity": "INFO",
                    "option_title": "渐进兼容改动方案（最小回归面）",
                    "summary": "保持现有公共接口向后兼容，按子项目隔离 Worktree 分批落地，先跑通确定性单测再集成。",
                    "risk_level": "low",
                    "rollback_cost": "低（单子项目 Worktree 独立回退）"
                }),
                "reviewer" => json!({
                    "role": "reviewer",
                    "stance": if force_p0 { "CONCERN" } else { "PROPOSAL" },
                    "severity": if force_p0 { "P0" } else { "P2" },
                    "option_title": if force_p0 { "先冻结共享契约并拆双阶段验证" } else { "带回归门禁的受控演进方案" },
                    "summary": if force_p0 {
                        "P0 阻断异议：检测到跨子项目共享协议存在破坏性变更风险，必须由人工签批确认兼容边界后方可解锁写入。"
                    } else {
                        "核验各子项目只读边界与回归清单，建议在 L0 门禁全绿后再推进下一阶段。"
                    },
                    "risk_level": if force_p0 { "high" } else { "low" },
                    "rollback_cost": if force_p0 { "高（涉及多子项目同步回滚）" } else { "低" }
                }),
                _ => json!({
                    "role": "planner",
                    "stance": "PROPOSAL",
                    "severity": "INFO",
                    "option_title": "统一约定与分阶段统筹方案",
                    "summary": "先统一跨子项目共享约定与只读基线，再按依赖 DAG 并发推进各子项目交付。",
                    "risk_level": "low",
                    "rollback_cost": "低（按子项目切片粒度回退）"
                }),
            }
        } else if role == "reviewer" && force_p0 {
            json!({
                "role": "reviewer",
                "stance": "CONCERN",
                "severity": "P0",
                "option_title": "备选保守方案：先保留双版本兼容层",
                "summary": "Round 2 互评仍有未消解 P0 分歧：直接替换共享结构存在回滚风险，建议保留兼容层并呈报人工签批裁决。",
                "risk_level": "high",
                "rollback_cost": "中（兼容层可灰度切换）"
            })
        } else {
            json!({
                "role": role,
                "stance": "AGREE",
                "severity": "INFO",
                "option_title": "认同综合统筹方案",
                "summary": "Round 2 互评确认各角色关注点已收敛，同意按最小回归面方案推进并保留隔离验证门禁。",
                "risk_level": "low",
                "rollback_cost": "低"
            })
        };
        reply_parts.clear();
        reply_parts.push(format!(
            "已提交联席评审意见（Round {} · {}）。\n\n```wf_board_opinion\n{}\n```",
            round_num,
            role,
            serde_json::to_string_pretty(&opinion).unwrap_or_default()
        ));
    } else if lower_full.contains("wf_handoff_compact_v1") {
        let prior_history: Vec<String> = {
            let st = state.lock().await;
            st.sessions
                .get(&sid)
                .map(|s| {
                    let take_len = s.history.len().saturating_sub(1);
                    s.history[..take_len].to_vec()
                })
                .unwrap_or_default()
        };
        reply_parts.clear();
        if lower_full.contains("[chaos:handoff_fail]") {
            reply_parts.push(String::new());
        } else {
            let goal = prior_history
                .first()
                .map(|s| s.chars().take(180).collect::<String>())
                .unwrap_or_else(|| "继续推进当前工程会话任务".to_string());
            let latest = prior_history
                .last()
                .map(|s| s.chars().take(180).collect::<String>())
                .unwrap_or_else(|| goal.clone());
            let note_line = full_text
                .split_once("【操作员额外保留重点】\n")
                .map(|(_, r)| r.trim())
                .filter(|s| !s.is_empty());
            let mut body = format!(
                "## 任务目标与当前阶段\n- 核心目标：{}\n- 历史轮次：已完成 {} 轮交互，准备以干净上下文无缝接力。\n\n\
## 已确认事实与关键决策\n- 最新上下文焦点：{}\n- 已保留当前模型与推理档位配置，旧会话关键状态已沉淀至交接摘要。\n\n\
## 未完成事项与下一步\n- 在新会话中基于本摘要与最近原文直接继续推进。",
                goal.replace('\n', " "),
                prior_history.len(),
                latest.replace('\n', " ")
            );
            if let Some(note) = note_line {
                body.push_str(&format!("\n\n## 用户偏好与硬约束\n- 操作员备注：{}", note));
            }
            reply_parts.push(body);
        }
    } else if lower_full.contains("wf_auto_title_v1") {
        let task_line = full_text
            .lines()
            .find_map(|l| l.trim().strip_prefix("用户任务："))
            .unwrap_or(user_text)
            .trim();
        let mut core = task_line.to_string();
        for pfx in [
            "请帮我", "帮我", "麻烦帮我", "麻烦", "请问", "需要给", "需要", "我想", "想要", "请",
        ] {
            if let Some(rest) = core.strip_prefix(pfx) {
                let r = rest.trim();
                if r.chars().count() >= 4 {
                    core = r.to_string();
                    break;
                }
            }
        }
        let summary = if core.contains("面板") && (core.contains("文件夹") || core.contains("目录")) {
            "给工具面板添加打开文件夹入口".to_string()
        } else if core.contains("权限") || core.contains("授权") {
            "验证并优化工具权限审批".to_string()
        } else if core.to_ascii_lowercase().contains("exec_cmd") {
            "执行工作区命令与测试验证".to_string()
        } else {
            let first = core
                .split(['，', ',', '。', '？', '?', '！', '!', '\n'])
                .next()
                .unwrap_or(&core)
                .trim();
            let short: String = first.chars().take(16).collect();
            if short.chars().count() >= 2 {
                short
            } else {
                "新会话".to_string()
            }
        };
        reply_parts.clear();
        reply_parts.push(summary);
    } else if lower_full.contains("wf_memory_extract_v1") || lower_full.contains("wf_memory_items") {
        // Extract source lines after SOURCE_TEXT: or CONVERSATION_EXCERPT: (fallback to user_text)
        let source_block = full_text
            .split_once("SOURCE_TEXT:\n")
            .or_else(|| full_text.split_once("CONVERSATION_EXCERPT:\n"))
            .map(|(_, rest)| rest)
            .unwrap_or(user_text);
        let redact_sk = regex::Regex::new(r"sk-[A-Za-z0-9_\-]{6,}").ok();
        let redact_kv = regex::Regex::new(r"(?i)(?:api[_-]?key|token|secret)\s*[:=]\s*['\x22]?[A-Za-z0-9_\-]{6,}['\x22]?").ok();
        let sanitize_line = |s: &str| -> String {
            let mut out = s.trim().to_string();
            if let Some(re) = &redact_sk {
                out = re.replace_all(&out, "[REDACTED_TOKEN]").into_owned();
            }
            if let Some(re) = &redact_kv {
                out = re.replace_all(&out, "[REDACTED_SECRET]").into_owned();
            }
            out
        };
        let meaningful_lines: Vec<String> = source_block
            .lines()
            .map(sanitize_line)
            .filter(|l| {
                !l.is_empty()
                    && !l.starts_with("```")
                    && !l.contains("WF_MEMORY_EXTRACT_V1")
                    && !l.contains("wf_memory_items")
                    && l.chars().count() >= 4
            })
            .take(6)
            .collect();

        let primary_text = meaningful_lines
            .first()
            .cloned()
            .unwrap_or_else(|| "已记录本次会话的核心上下文与工程结论。".to_string());
        let combined_lower = meaningful_lines.join(" ").to_lowercase();
        let kind = if combined_lower.contains("偏好")
            || combined_lower.contains("喜欢")
            || combined_lower.contains("prefer")
            || combined_lower.contains("规范")
            || combined_lower.contains("总是")
            || combined_lower.contains("always")
        {
            "preference"
        } else if combined_lower.contains("决定")
            || combined_lower.contains("采用")
            || combined_lower.contains("选用")
            || combined_lower.contains("decide")
            || combined_lower.contains("方案")
        {
            "decision"
        } else if combined_lower.contains("教训")
            || combined_lower.contains("坑")
            || combined_lower.contains("lesson")
            || combined_lower.contains("避免")
        {
            "lesson"
        } else {
            "fact"
        };
        let scope = if kind == "preference" {
            "global"
        } else {
            "project"
        };

        let clean_title_source = regex::Regex::new(r"\[REDACTED[^\]]*\]")
            .map(|re| re.replace_all(&primary_text, "").into_owned())
            .unwrap_or_else(|_| primary_text.clone());
        let title_snippet: String = clean_title_source
            .split(['，', ',', '。', '\n'])
            .next()
            .unwrap_or(&clean_title_source)
            .trim()
            .chars()
            .take(32)
            .collect();
        let title_final = if title_snippet.is_empty() {
            "会话关键记忆".to_string()
        } else {
            title_snippet
        };

        let mut items = vec![json!({
            "title": format!("Agent 提取: {}", title_final),
            "content": primary_text.chars().take(280).collect::<String>(),
            "scope": scope,
            "kind": kind,
            "tags": ["agent-extracted", kind],
            "importance": 0.85,
            "confidence": 0.9
        })];

        if meaningful_lines.len() >= 2 {
            let second = &meaningful_lines[1];
            if second != &primary_text {
                items.push(json!({
                    "title": format!("补充要点: {}", second.chars().take(32).collect::<String>()),
                    "content": second.chars().take(280).collect::<String>(),
                    "scope": "project",
                    "kind": "fact",
                    "tags": ["agent-extracted", "context"],
                    "importance": 0.72,
                    "confidence": 0.85
                }));
            }
        }

        reply_parts.clear();
        reply_parts.push(format!(
            "已完成结构化记忆分析并提取 {} 条高价值记忆：\n\n```wf_memory_items\n{}\n```",
            items.len(),
            serde_json::to_string_pretty(&items).unwrap_or_default()
        ));
    } else if lower_full.contains("wf_theme_generate_v1") || lower_full.contains("wf_theme_spec") {
        let theme_req = full_text
            .split_once("THEME_REQUEST:")
            .map(|(_, rest)| rest.lines().next().unwrap_or("").trim())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| user_text.trim());
        let req_lower = theme_req.to_lowercase();

        let spec = if req_lower.contains("森林")
            || req_lower.contains("forest")
            || req_lower.contains("绿")
            || req_lower.contains("green")
            || req_lower.contains("护眼")
        {
            json!({
                "id": "forest-focus",
                "name": "护眼森林绿",
                "description": "低眩光深翠护眼主题，适合长时间编码与对话阅读",
                "base_style": "soft",
                "mode": "dark",
                "custom_colors": {
                    "light": { "background": "#f3f7f4", "foreground": "#16241b", "accent": "#2d7a4f" },
                    "dark": { "background": "#0f1914", "foreground": "#e3efe8", "accent": "#4cc38a" }
                },
                "tokens": {
                    "--bg": "#0f1914",
                    "--bg-elev": "#132019",
                    "--panel": "#15231c",
                    "--text": "#e3efe8",
                    "--accent": "#4cc38a",
                    "--accent-soft": "rgba(76, 195, 138, 0.16)"
                }
            })
        } else if req_lower.contains("赛博")
            || req_lower.contains("cyber")
            || req_lower.contains("neon")
            || req_lower.contains("霓虹")
            || req_lower.contains("紫")
        {
            json!({
                "id": "cyber-neon",
                "name": "赛博霓虹",
                "description": "高对比紫霓虹暗夜主题",
                "base_style": "graphite",
                "mode": "dark",
                "custom_colors": {
                    "light": { "background": "#f7f4ff", "foreground": "#1e1633", "accent": "#7c3aed" },
                    "dark": { "background": "#0c0a18", "foreground": "#ece8ff", "accent": "#c084fc" }
                },
                "tokens": {
                    "--bg": "#0c0a18",
                    "--bg-elev": "#131026",
                    "--panel": "#17132e",
                    "--text": "#ece8ff",
                    "--accent": "#c084fc",
                    "--accent-soft": "rgba(192, 132, 252, 0.18)"
                }
            })
        } else if req_lower.contains("暖")
            || req_lower.contains("warm")
            || req_lower.contains("琥珀")
            || req_lower.contains("amber")
            || req_lower.contains("日落")
            || req_lower.contains("咖啡")
        {
            json!({
                "id": "warm-amber",
                "name": "暖阳琥珀",
                "description": "温暖琥珀低蓝光主题",
                "base_style": "soft",
                "mode": "dark",
                "custom_colors": {
                    "light": { "background": "#fbf7f2", "foreground": "#2a1f16", "accent": "#d97706" },
                    "dark": { "background": "#1a1410", "foreground": "#f5eadf", "accent": "#f59e0b" }
                },
                "tokens": {
                    "--bg": "#1a1410",
                    "--bg-elev": "#221a14",
                    "--panel": "#261d17",
                    "--text": "#f5eadf",
                    "--accent": "#f59e0b",
                    "--accent-soft": "rgba(245, 158, 11, 0.16)"
                }
            })
        } else if req_lower.contains("亮")
            || req_lower.contains("light")
            || req_lower.contains("日光")
            || req_lower.contains("白")
        {
            json!({
                "id": "crisp-daylight",
                "name": "清新日光",
                "description": "明亮通透的浅色高效阅读主题",
                "base_style": "apple",
                "mode": "light",
                "custom_colors": {
                    "light": { "background": "#f7f9fc", "foreground": "#172030", "accent": "#2563eb" },
                    "dark": { "background": "#0f172a", "foreground": "#e2e8f0", "accent": "#60a5fa" }
                },
                "tokens": {
                    "--bg": "#f7f9fc",
                    "--bg-elev": "#ffffff",
                    "--panel": "#ffffff",
                    "--text": "#172030",
                    "--accent": "#2563eb",
                    "--accent-soft": "rgba(37, 99, 235, 0.12)"
                }
            })
        } else {
            json!({
                "id": "ocean-calm",
                "name": "深海静谧",
                "description": format!("根据「{}」定制的静谧深海蓝主题", theme_req.chars().take(40).collect::<String>()),
                "base_style": "apple",
                "mode": "dark",
                "custom_colors": {
                    "light": { "background": "#f2f8fc", "foreground": "#12263a", "accent": "#0284c7" },
                    "dark": { "background": "#0b1320", "foreground": "#e2eef8", "accent": "#38bdf8" }
                },
                "tokens": {
                    "--bg": "#0b1320",
                    "--bg-elev": "#101b2d",
                    "--panel": "#132036",
                    "--text": "#e2eef8",
                    "--accent": "#38bdf8",
                    "--accent-soft": "rgba(56, 189, 248, 0.16)"
                }
            })
        };

        reply_parts.clear();
        reply_parts.push(format!(
            "已为你生成定制主题「{}」，并附带标准主题规范（Studio 将自动保存并应用）：\n\n```wf_theme_spec\n{}\n```",
            spec["name"].as_str().unwrap_or("定制主题"),
            serde_json::to_string_pretty(&spec).unwrap_or_default()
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
                                "name": "workflow-mock-acp-rust",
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
                if sid.starts_with("dead-") {
                    send_json(
                        &writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "error": {
                                "code": -32002,
                                "message": format!("Session not found: {}", sid)
                            }
                        }),
                    )
                    .await;
                    continue;
                }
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

/// Serves the built-in Mock ACP v1 server on process stdin/stdout (`wf mock-acp`).
pub async fn serve_stdio() {
    serve_io(tokio::io::stdin(), tokio::io::stdout()).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn run_mock_prompt(prompt_text: &str, cancel_after_ms: Option<u64>) -> (Vec<Value>, Value) {
        let (client_io, server_io) = tokio::io::duplex(256 * 1024);
        let (c_read, mut c_write) = tokio::io::split(client_io);
        let (s_read, s_write) = tokio::io::split(server_io);
        let server_task = tokio::spawn(async move {
            serve_io(s_read, s_write).await;
        });

        let mut lines = BufReader::new(c_read).lines();
        async fn write_rpc(w: &mut tokio::io::WriteHalf<tokio::io::DuplexStream>, v: Value) {
            let line = format!("{}\n", v);
            w.write_all(line.as_bytes()).await.unwrap();
            w.flush().await.unwrap();
        }

        write_rpc(&mut c_write, json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} })).await;
        let _ = lines.next_line().await.unwrap().unwrap();

        write_rpc(&mut c_write, json!({ "jsonrpc": "2.0", "id": 2, "method": "session/new", "params": {} })).await;
        let new_line: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        let sid = new_line["result"]["sessionId"].as_str().unwrap().to_string();

        write_rpc(
            &mut c_write,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "session/prompt",
                "params": {
                    "sessionId": sid,
                    "prompt": [{ "type": "text", "text": prompt_text }]
                }
            }),
        )
        .await;

        let cancel_at = cancel_after_ms.map(|ms| tokio::time::Instant::now() + Duration::from_millis(ms));
        let mut cancel_sent = false;
        let mut updates = Vec::new();
        let result = loop {
            let next = if let Some(deadline) = cancel_at.filter(|_| !cancel_sent) {
                match tokio::time::timeout_at(deadline, lines.next_line()).await {
                    Ok(res) => res,
                    Err(_) => {
                        write_rpc(
                            &mut c_write,
                            json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": sid } }),
                        )
                        .await;
                        cancel_sent = true;
                        continue;
                    }
                }
            } else {
                tokio::time::timeout(Duration::from_secs(5), lines.next_line()).await.unwrap()
            };
            let line = next.unwrap().expect("unexpected EOF from mock_acp");
            let msg: Value = serde_json::from_str(&line).unwrap();
            if msg.get("method").and_then(|v| v.as_str()) == Some("session/update") {
                updates.push(msg);
            } else if msg.get("id") == Some(&json!(3)) {
                break msg;
            }
        };

        drop(c_write);
        let _ = tokio::time::timeout(Duration::from_secs(2), server_task).await;
        (updates, result)
    }

    #[tokio::test]
    async fn chaos_marathon_fast_emits_thoughts_tools_math_diagram_and_usage() {
        let (updates, res) = run_mock_prompt("[chaos:marathon] [chaos:fast]", None).await;
        assert_eq!(res["result"]["stopReason"], "end_turn");
        assert_eq!(res["result"]["usage"]["cachedReadTokens"], 10912);
        let kinds: Vec<&str> = updates
            .iter()
            .filter_map(|u| u["params"]["update"]["sessionUpdate"].as_str())
            .collect();
        assert!(kinds.contains(&"agent_thought_chunk"));
        assert!(kinds.contains(&"tool_call"));
        assert!(kinds.contains(&"tool_call_update"));
        assert!(kinds.contains(&"usage_update"));
        let text: String = updates
            .iter()
            .filter(|u| u["params"]["update"]["sessionUpdate"] == "agent_message_chunk")
            .filter_map(|u| u["params"]["update"]["content"]["text"].as_str())
            .collect();
        assert!(text.contains("$P = U^2 / R = 9 / R$"));
        assert!(text.contains("稳压源 CH1 5.00V"));
        assert!(text.contains("黄金区间"));
    }

    #[tokio::test]
    async fn chaos_dirty_emits_ansi_split_fence_and_10kb_line() {
        let (updates, res) = run_mock_prompt("[chaos:dirty]", None).await;
        assert_eq!(res["result"]["stopReason"], "end_turn");
        let thought: String = updates
            .iter()
            .filter(|u| u["params"]["update"]["sessionUpdate"] == "agent_thought_chunk")
            .filter_map(|u| u["params"]["update"]["content"]["text"].as_str())
            .collect();
        assert!(thought.contains("\u{1b}[33m"));
        let text: String = updates
            .iter()
            .filter(|u| u["params"]["update"]["sessionUpdate"] == "agent_message_chunk")
            .filter_map(|u| u["params"]["update"]["content"]["text"].as_str())
            .collect();
        assert!(text.contains("void uart_isr(void)"));
        assert!(text.contains("SBUF = 0x5A;"));
        assert!(text.contains(&"A1B2".repeat(2560)));
    }

    #[tokio::test]
    async fn chaos_queue_hold_honors_cancel() {
        let (updates, res) = run_mock_prompt("[chaos:queue_hold] [chaos:hold_ms=3000]", Some(120)).await;
        assert_eq!(res["result"]["stopReason"], "cancelled");
        assert!(updates.iter().any(|u| u["params"]["update"]["status"] == "failed"));
    }
}
