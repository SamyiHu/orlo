//! Always-on Studio AI Architect / Copilot over ACP v1.
//!
//! 100% parity with `runtime/studio_copilot.py`. Connects the canvas directly to local ACP
//! harnesses (`agy-acp` / `dsh-acp` / `opencode-acp` / built-in Rust `mock-acp`), streams
//! updates over `broadcast`, and extracts pre-validated `wf_graph_patch` / `wf_graph_replace`
//! proposals.

use crate::acp::{
    load_providers, AcpClient, NotificationHandler, RequestHandler, ResolvedAcpProvider,
};
use crate::ir::{apply_graph_patch, validate_graph_for_dir, GraphIR};
use crate::mcp::load_tools_merged;
use crate::skills::discover_skills;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, Mutex};
use tokio::task::JoinHandle;

#[derive(Debug, Clone)]
pub struct CopilotError {
    pub status_code: u16,
    pub code: &'static str,
    pub message: String,
}

impl CopilotError {
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self {
            status_code: 400,
            code: "bad_request",
            message: msg.into(),
        }
    }

    pub fn not_found(msg: impl Into<String>) -> Self {
        Self {
            status_code: 404,
            code: "not_found",
            message: msg.into(),
        }
    }

    pub fn acp_error(msg: impl Into<String>) -> Self {
        Self {
            status_code: 502,
            code: "acp_error",
            message: msg.into(),
        }
    }
}

fn graph_patch_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?is)```(?:wf_graph_patch|wf_graph_replace)\s*(\{.*?\})\s*```")
            .expect("graph patch regex")
    })
}

/// Extracts the last valid JSON object inside a ```wf_graph_patch or ```wf_graph_replace fence.
pub fn extract_graph_patch(markdown_text: &str) -> Option<Value> {
    let matches: Vec<_> = graph_patch_re().captures_iter(markdown_text).collect();
    for caps in matches.into_iter().rev() {
        if let Some(m) = caps.get(1) {
            if let Ok(val) = serde_json::from_str::<Value>(m.as_str()) {
                if val.is_object() {
                    return Some(val);
                }
            }
        }
    }
    None
}

const MAX_COPILOT_MESSAGES: usize = 120;

fn push_copilot_message(messages: &mut Vec<Value>, msg: Value) {
    messages.push(msg);
    if messages.len() > MAX_COPILOT_MESSAGES {
        let excess = messages.len() - MAX_COPILOT_MESSAGES;
        messages.drain(0..excess);
    }
}

struct CopilotSessionInner {
    session_id: String,
    provider_id: String,
    acp_session_id: String,
    config_options: Vec<Value>,
    messages: Vec<Value>,
    turning: bool,
    active_task: Option<JoinHandle<()>>,
    msg_buf: String,
    thought_buf: String,
    system_sent: bool,
    last_activity: Instant,
}

struct CopilotSession {
    client: Arc<AcpClient>,
    tx: broadcast::Sender<Value>,
    inner: Arc<Mutex<CopilotSessionInner>>,
}

impl CopilotSession {
    async fn snapshot(&self) -> Value {
        let g = self.inner.lock().await;
        let start = g.messages.len().saturating_sub(80);
        json!({
            "session_id": g.session_id,
            "provider_id": g.provider_id,
            "live": self.client.is_running(),
            "turning": g.turning,
            "config_options": g.config_options,
            "messages": &g.messages[start..],
        })
    }
}

pub struct StudioCopilotManager {
    data_dir: PathBuf,
    sessions: Mutex<HashMap<String, Arc<CopilotSession>>>,
}

impl StudioCopilotManager {
    pub fn new(data_dir: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            data_dir,
            sessions: Mutex::new(HashMap::new()),
        })
    }

    fn resolve_provider(&self, requested: Option<&str>) -> Result<ResolvedAcpProvider, CopilotError> {
        let providers = load_providers(&self.data_dir);
        if let Some(req) = requested.map(str::trim).filter(|s| !s.is_empty()) {
            let found = providers
                .into_iter()
                .find(|p| p.provider_id == req)
                .ok_or_else(|| CopilotError::bad_request(format!("Unknown ACP provider '{}'", req)))?;
            return Ok(found);
        }
        let priority = ["agy-acp", "dsh-acp", "opencode-acp", "mock-acp"];
        for cand in priority {
            if let Some(p) = providers
                .iter()
                .find(|p| p.provider_id == cand && p.enabled && (p.is_builtin_mock || p.resolved_argv.is_some()))
            {
                return Ok(p.clone());
            }
        }
        providers
            .into_iter()
            .find(|p| p.enabled && (p.is_builtin_mock || p.resolved_argv.is_some()))
            .ok_or_else(|| CopilotError::acp_error("No available ACP provider configured"))
    }

    fn build_architect_prompt(
        &self,
        user_message: &str,
        graph_dict: Option<&Value>,
        validation_issues: Option<&[Value]>,
        include_system: bool,
    ) -> String {
        let skills: Vec<String> = discover_skills(&self.data_dir)
            .into_iter()
            .take(30)
            .filter_map(|s| s.get("name").and_then(|v| v.as_str()).map(String::from))
            .collect();
        let tool_ids: Vec<String> = load_tools_merged(&self.data_dir).keys().cloned().collect();
        let provider_ids: Vec<String> = load_providers(&self.data_dir)
            .into_iter()
            .filter(|p| p.enabled && (p.is_builtin_mock || p.resolved_argv.is_some()))
            .map(|p| p.provider_id)
            .collect();

        let compact_graph = if let Some(gd) = graph_dict {
            if let Some(obj) = gd.as_object() {
                let mut slim = obj.clone();
                slim.remove("ui");
                let text = serde_json::to_string_pretty(&Value::Object(slim)).unwrap_or_default();
                text.chars().take(7000).collect::<String>()
            } else {
                String::new()
            }
        } else {
            String::new()
        };

        let mut issues_txt = String::new();
        if let Some(issues) = validation_issues.filter(|arr| !arr.is_empty()) {
            let lines: Vec<String> = issues
                .iter()
                .take(12)
                .map(|i| {
                    format!(
                        "- [{}] {} (node={}): {}",
                        i.get("severity").and_then(|v| v.as_str()).unwrap_or("info"),
                        i.get("code").and_then(|v| v.as_str()).unwrap_or(""),
                        i.get("node_id").and_then(|v| v.as_str()).unwrap_or("-"),
                        i.get("message").and_then(|v| v.as_str()).unwrap_or("")
                    )
                })
                .collect();
            issues_txt = format!("\n当前静态校验问题：\n{}", lines.join("\n"));
        }

        let schema_guide = if include_system {
            format!(
                "你是 Workflow Studio 的【常驻 AI 编排架构师】。\n\
                 你的职责是协助工程师设计、修改、排错和优化 AI-First 混合工作流（Graph IR v2.0）。\n\
                 可用节点 kind：\n\
                 - `input`: 前置输入表单（config.fields: [{{key,label,type,required,default,accept}}]）\n\
                 - `script`: 确定性零 LLM 脚本（config.inline_python / python_script，可选 config.self_heal={{enabled,provider_id,max_rounds}}）\n\
                 - `agent_skill`: 粗粒度 AI/Skill 执行节点（config: provider_id, skills, prompt_template, output_contract）\n\
                 - `agent_router`: AI 语义路由与动态规划器（config: provider_id, prompt_template, routes:[{{handle,label,description}}], default_handle）\n\
                 - `foreach`: 动态并行多 Agent 扇出/Swarm（config: items_expr 或 items, max_concurrency, worker_kind='agent_skill'|'script', provider_id, skills, prompt_template）\n\
                 - `gate`: L2 人工确认门（risk='L2', config: reason, allow_rework, max_reworks, preview_keys, editable_fields；可连出 kind='rework' 边）\n\
                 - `condition`: 确定性条件路由（config: cases:[{{handle,label,expr}}], default_handle）\n\
                 - `mcp_tool`: 插件工具（config: tool_id, action）\n\n\
                 本机已发现 Skills（可挂载到 skills[]）：{:?}\n\
                 本机可用 ACP Providers：{:?}\n\
                 已注册插件 Tools：{:?}\n\n\
                 当你需要修改当前画布或新建整张图时，请在回复末尾输出一个标准 JSON 代码块（二选一）：\n\
                 1) 增量补丁：\n\
                 ```wf_graph_patch\n\
                 {{\"ops\": [{{\"op\": \"add_node\", \"node\": {{...}}}}, {{\"op\": \"update_node\", \"node_id\": \"...\", \"patch\": {{...}}}}, {{\"op\": \"delete_node\", \"node_id\": \"...\"}}, {{\"op\": \"add_edge\", \"edge\": {{\"source\":\"a\",\"target\":\"b\",\"kind\":\"control\"}}}}, {{\"op\": \"auto_layout\"}}]}}\n\
                 ```\n\
                 2) 整图重构：\n\
                 ```wf_graph_patch\n\
                 {{\"replace_graph\": {{\"id\": \"...\", \"name\": \"...\", \"nodes\": [...], \"edges\": [...]}}}}\n\
                 ```\n\
                 注意：保持设计粗粒度且 AI-First，不要把单个 Skill 拆成琐碎工具调用；L2 人工门严禁绕过。\n\n",
                skills, provider_ids, tool_ids
            )
        } else {
            String::new()
        };

        let graph_part = if !compact_graph.is_empty() {
            format!(
                "当前画布 GraphIR（不含坐标）：\n```json\n{}\n```{}\n\n",
                compact_graph, issues_txt
            )
        } else {
            String::new()
        };
        format!("{}{}操作员消息：\n{}", schema_guide, graph_part, user_message)
    }

    pub async fn create_session(&self, provider_id: Option<&str>) -> Result<Value, CopilotError> {
        let spec = self.resolve_provider(provider_id)?;
        let sid = format!("cop_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
        let (tx, _) = broadcast::channel::<Value>(256);
        let inner = Arc::new(Mutex::new(CopilotSessionInner {
            session_id: sid.clone(),
            provider_id: spec.provider_id.clone(),
            acp_session_id: String::new(),
            config_options: Vec::new(),
            messages: Vec::new(),
            turning: false,
            active_task: None,
            msg_buf: String::new(),
            thought_buf: String::new(),
            system_sent: false,
            last_activity: Instant::now(),
        }));

        let notif_inner = Arc::clone(&inner);
        let notif_tx = tx.clone();
        let on_notif: NotificationHandler = Arc::new(move |method: String, params: Value| {
            let n_inner = Arc::clone(&notif_inner);
            let n_tx = notif_tx.clone();
            Box::pin(async move {
                if method != "session/update" {
                    return;
                }
                let Some(upd) = params.get("update") else {
                    return;
                };
                let utype = upd
                    .get("sessionUpdate")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                match utype {
                    "agent_message_chunk" => {
                        let txt = upd
                            .get("content")
                            .and_then(|c| c.get("text"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        if !txt.is_empty() {
                            n_inner.lock().await.msg_buf.push_str(txt);
                            let _ = n_tx.send(json!({ "type": "chunk", "text": txt }));
                        }
                    }
                    "agent_thought_chunk" => {
                        let txt = upd
                            .get("content")
                            .and_then(|c| c.get("text"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        if !txt.is_empty() {
                            n_inner.lock().await.thought_buf.push_str(txt);
                            let _ = n_tx.send(json!({ "type": "thought_chunk", "text": txt }));
                        }
                    }
                    "tool_call" | "tool_call_update" => {
                        let title = upd
                            .get("title")
                            .or_else(|| upd.get("toolCallId"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("tool");
                        let default_status = if utype == "tool_call" { "running" } else { "done" };
                        let status = upd
                            .get("status")
                            .and_then(|v| v.as_str())
                            .unwrap_or(default_status);
                        let _ = n_tx.send(json!({
                            "type": "tool_step",
                            "title": title,
                            "status": status,
                        }));
                    }
                    "config_option_update" => {
                        if let Some(arr) = upd.get("configOptions").and_then(|v| v.as_array()) {
                            n_inner.lock().await.config_options = arr.clone();
                            let _ = n_tx.send(json!({
                                "type": "config_updated",
                                "config_options": arr,
                            }));
                        }
                    }
                    _ => {}
                }
            })
        });

        // Build-time copilot only inspects workspace / returns graph JSON proposals; deny destructive ops safely
        let on_perm: RequestHandler = Arc::new(|_method: String, params: Value| {
            Box::pin(async move {
                if let Some(opts) = params.get("options").and_then(|v| v.as_array()) {
                    for o in opts {
                        let kind = o.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                        if kind.starts_with("reject") {
                            let oid = o.get("optionId").cloned().unwrap_or(Value::Null);
                            return Ok(json!({
                                "outcome": { "outcome": "selected", "optionId": oid }
                            }));
                        }
                    }
                }
                Ok(json!({ "outcome": { "outcome": "cancelled" } }))
            })
        });

        let _ = fs::create_dir_all(&self.data_dir);
        let client = AcpClient::start_for_provider(
            &spec,
            &self.data_dir,
            &self.data_dir,
            "dev",
            Some(on_notif),
            Some(on_perm),
            None,
        )
        .map_err(|e| CopilotError::acp_error(e.message))?;

        let timeout = Duration::from_secs(spec.startup_timeout_sec.clamp(5, 60));
        if let Err(e) = client.initialize(timeout).await {
            client.close().await;
            return Err(CopilotError::acp_error(format!(
                "Failed to initialize Copilot ({}): {}",
                spec.provider_id, e.message
            )));
        }
        let new_res = match client.new_session(&self.data_dir, json!([]), timeout).await {
            Ok(v) => v,
            Err(e) => {
                client.close().await;
                return Err(CopilotError::acp_error(format!(
                    "Failed to create Copilot session ({}): {}",
                    spec.provider_id, e.message
                )));
            }
        };
        let acp_sid = new_res
            .get("sessionId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let cfg_opts = new_res
            .get("configOptions")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        {
            let mut g = inner.lock().await;
            g.acp_session_id = acp_sid;
            g.config_options = cfg_opts;
        }

        let sess = Arc::new(CopilotSession { client, tx, inner });
        let snap = sess.snapshot().await;
        self.sessions.lock().await.insert(sid, sess);
        Ok(snap)
    }

    async fn get_session(&self, session_id: &str) -> Result<Arc<CopilotSession>, CopilotError> {
        self.sessions
            .lock()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| CopilotError::not_found(format!("Copilot session not found: {}", session_id)))
    }

    pub async fn get_session_state(&self, session_id: &str) -> Result<Value, CopilotError> {
        let sess = self.get_session(session_id).await?;
        Ok(sess.snapshot().await)
    }

    pub async fn subscribe(
        &self,
        session_id: &str,
    ) -> Result<(Value, broadcast::Receiver<Value>), CopilotError> {
        let sess = self.get_session(session_id).await?;
        let snap = sess.snapshot().await;
        let rx = sess.tx.subscribe();
        Ok((snap, rx))
    }

    pub async fn chat(
        &self,
        session_id: &str,
        message: &str,
        graph: Option<Value>,
        validation_issues: Option<Vec<Value>>,
        wait: bool,
    ) -> Result<Value, CopilotError> {
        let sess = self.get_session(session_id).await?;
        if !sess.client.is_running() {
            return Err(CopilotError::acp_error(
                "Copilot session is disconnected; please reconnect.",
            ));
        }

        let (acp_sid, provider_id, include_system) = {
            let mut g = sess.inner.lock().await;
            if g.turning {
                return Err(CopilotError::bad_request(
                    "Copilot is already processing a turn; wait or cancel first.",
                ));
            }
            let user_msg = json!({ "role": "user", "content": message });
            push_copilot_message(&mut g.messages, user_msg.clone());
            let _ = sess.tx.send(json!({ "type": "message", "message": user_msg }));
            let inc_sys = !g.system_sent;
            g.system_sent = true;
            g.turning = true;
            g.last_activity = Instant::now();
            g.msg_buf.clear();
            g.thought_buf.clear();
            (g.acp_session_id.clone(), g.provider_id.clone(), inc_sys)
        };

        let prompt_text = self.build_architect_prompt(
            message,
            graph.as_ref(),
            validation_issues.as_deref(),
            include_system,
        );
        let _ = sess.tx.send(json!({ "type": "turn_started" }));

        let data_dir = self.data_dir.clone();
        let sess_bg = Arc::clone(&sess);
        let msg_owned = message.to_string();
        let sid_owned = session_id.to_string();

        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<Value>();
        let handle = tokio::spawn(async move {
            let prompt_res = sess_bg
                .client
                .prompt(&acp_sid, &prompt_text, Some(Duration::from_secs(180)))
                .await;

            let outcome = match prompt_res {
                Ok(_) => {
                    let (reply, thought) = {
                        let mut g = sess_bg.inner.lock().await;
                        let r = g.msg_buf.trim().to_string();
                        let t = g.thought_buf.trim().to_string();
                        g.msg_buf = String::new();
                        g.thought_buf = String::new();
                        g.last_activity = Instant::now();
                        (r, t)
                    };
                    if !thought.is_empty() {
                        let tmsg = json!({ "role": "thought", "content": thought });
                        push_copilot_message(&mut sess_bg.inner.lock().await.messages, tmsg.clone());
                        let _ = sess_bg.tx.send(json!({ "type": "message", "message": tmsg }));
                    }
                    let proposal = match (extract_graph_patch(&reply), graph.as_ref()) {
                        (Some(patch_raw), Some(base_val)) => {
                            let built = serde_json::from_value::<GraphIR>(base_val.clone())
                                .map_err(|e| e.to_string())
                                .and_then(|base_g| apply_graph_patch(&base_g, &patch_raw));
                            match built {
                                Ok((next_g, diff_summary)) => {
                                    let val_res = validate_graph_for_dir(&data_dir, &next_g);
                                    Some(json!({
                                        "patch": patch_raw,
                                        "next_graph": next_g,
                                        "diff": diff_summary,
                                        "validation": val_res,
                                    }))
                                }
                                Err(err) => Some(json!({
                                    "error": format!("生成的画布补丁解析失败：{}", err),
                                    "patch": patch_raw,
                                })),
                            }
                        }
                        _ => None,
                    };

                    let mut amsg = json!({ "role": "assistant", "content": reply });
                    if let Some(ref p) = proposal {
                        if let Some(obj) = amsg.as_object_mut() {
                            obj.insert("proposal".to_string(), p.clone());
                        }
                    }
                    push_copilot_message(&mut sess_bg.inner.lock().await.messages, amsg.clone());
                    let _ = sess_bg.tx.send(json!({ "type": "message", "message": amsg }));
                    if let Some(ref p) = proposal {
                        let _ = sess_bg
                            .tx
                            .send(json!({ "type": "graph_proposal", "proposal": p }));
                    }
                    let _ = sess_bg
                        .tx
                        .send(json!({ "type": "turn_finished", "proposal": proposal }));
                    json!({
                        "ok": true,
                        "session_id": sid_owned,
                        "reply": reply,
                        "proposal": proposal,
                        "error": Value::Null,
                    })
                }
                Err(err) => {
                    let err_msg = format!("AcpError: {}", err.message);
                    let low = err_msg.to_ascii_lowercase();
                    let hint = if low.contains("insufficient balance")
                        || low.contains("quota")
                        || low.contains("credit")
                    {
                        format!("{} 账户额度不足，建议一键切换至其他就绪引擎重试。", provider_id)
                    } else if low.contains("timeout") {
                        format!("{} 响应超时，可重试或切换更快的模型/引擎。", provider_id)
                    } else {
                        String::new()
                    };
                    let emsg = json!({
                        "role": "error",
                        "content": err_msg,
                        "hint": hint,
                        "failed_prompt": msg_owned,
                        "provider_id": provider_id,
                    });
                    push_copilot_message(&mut sess_bg.inner.lock().await.messages, emsg.clone());
                    let _ = sess_bg.tx.send(json!({ "type": "message", "message": emsg }));
                    let _ = sess_bg.tx.send(json!({
                        "type": "turn_error",
                        "error": err_msg,
                        "hint": hint,
                        "failed_prompt": msg_owned,
                    }));
                    json!({
                        "ok": false,
                        "session_id": sid_owned,
                        "reply": "",
                        "proposal": Value::Null,
                        "error": err_msg,
                    })
                }
            };

            {
                let mut g = sess_bg.inner.lock().await;
                g.turning = false;
                g.active_task = None;
            }
            let _ = done_tx.send(outcome);
        });

        sess.inner.lock().await.active_task = Some(handle);

        if wait {
            let res = done_rx.await.unwrap_or_else(|_| {
                json!({
                    "ok": false,
                    "session_id": session_id,
                    "reply": "",
                    "proposal": Value::Null,
                    "error": "Copilot turn cancelled",
                })
            });
            return Ok(res);
        }
        Ok(json!({
            "ok": true,
            "session_id": session_id,
            "turning": true,
        }))
    }

    pub async fn cancel_turn(&self, session_id: &str) -> Result<Value, CopilotError> {
        let sess = self.get_session(session_id).await?;
        let acp_sid = sess.inner.lock().await.acp_session_id.clone();
        if sess.client.is_running() {
            let _ = sess.client.cancel(&acp_sid).await;
        }
        Ok(json!({ "ok": true, "session_id": session_id }))
    }

    pub async fn set_config_option(
        &self,
        session_id: &str,
        config_id: &str,
        value: &str,
    ) -> Result<Value, CopilotError> {
        let sess = self.get_session(session_id).await?;
        let acp_sid = sess.inner.lock().await.acp_session_id.clone();
        let res = sess
            .client
            .set_config_option(&acp_sid, config_id, value, Duration::from_secs(20))
            .await
            .map_err(|e| CopilotError::acp_error(e.message))?;
        if let Some(arr) = res.get("configOptions").and_then(|v| v.as_array()) {
            sess.inner.lock().await.config_options = arr.clone();
        }
        Ok(sess.snapshot().await)
    }

    pub async fn close_session(&self, session_id: &str) -> Value {
        let Some(sess) = self.sessions.lock().await.remove(session_id) else {
            return json!({ "ok": true, "closed": false });
        };
        let (acp_sid, task_opt) = {
            let mut g = sess.inner.lock().await;
            (g.acp_session_id.clone(), g.active_task.take())
        };
        if let Some(t) = task_opt {
            t.abort();
        }
        sess.client.close_session(&acp_sid).await;
        sess.client.close().await;
        let _ = sess.tx.send(json!({ "type": "closed" }));
        json!({ "ok": true, "closed": true, "session_id": session_id })
    }

    pub fn active_session_count(&self) -> usize {
        self.sessions.try_lock().map(|g| g.len()).unwrap_or(0)
    }

    /// Reaps idle non-turning Copilot ACP sessions older than `ttl` (or already exited).
    pub async fn reap_idle_sessions(&self, ttl: Duration) -> usize {
        let snapshot: Vec<(String, Arc<CopilotSession>)> = {
            self.sessions
                .lock()
                .await
                .iter()
                .map(|(k, v)| (k.clone(), Arc::clone(v)))
                .collect()
        };
        let mut expired: Vec<String> = Vec::new();
        for (sid, sess) in snapshot {
            let dead = !sess.client.is_running();
            let g = sess.inner.lock().await;
            if !g.turning && (dead || g.last_activity.elapsed() >= ttl) {
                expired.push(sid);
            }
        }
        let count = expired.len();
        for sid in expired {
            self.close_session(&sid).await;
        }
        count
    }

    pub async fn shutdown_all(&self) {
        let sids: Vec<String> = self.sessions.lock().await.keys().cloned().collect();
        for sid in sids {
            self.close_session(&sid).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn copilot_mock_acp_streams_and_extracts_graph_patch() {
        let dir = std::env::temp_dir().join(format!("ade_cop_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::create_dir_all(dir.join("workflows")).unwrap();
        fs::write(
            dir.join("registry").join("harnesses.json"),
            serde_json::to_string_pretty(&json!({
                "acp_providers": {
                    "mock-acp": {
                        "label": "Mock ACP",
                        "enabled": true,
                        "builtin_mock": true
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let mgr = StudioCopilotManager::new(dir.clone());
        let created = mgr.create_session(Some("mock-acp")).await.unwrap();
        let sid = created["session_id"].as_str().unwrap().to_string();
        assert_eq!(created["live"], true);

        let (_snap, mut rx) = mgr.subscribe(&sid).await.unwrap();
        let base_graph = json!({
            "schema_version": "2.0",
            "id": "demo_cop",
            "name": "Demo Copilot",
            "nodes": [
                { "id": "in1", "kind": "input", "name": "Input" }
            ],
            "edges": []
        });
        let res = mgr
            .chat(
                &sid,
                "帮我加一个并行扇出分析节点 foreach",
                Some(base_graph),
                None,
                true,
            )
            .await
            .unwrap();
        assert_eq!(res["ok"], true);
        assert!(res["proposal"]["next_graph"]["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["id"] == "ai_parallel_fanout"));
        assert_eq!(res["proposal"]["validation"]["valid"], true);

        let mut saw_proposal = false;
        while let Ok(ev) = rx.try_recv() {
            if ev["type"] == "graph_proposal" {
                saw_proposal = true;
            }
        }
        assert!(saw_proposal);

        let cfg_res = mgr
            .set_config_option(&sid, "model", "mock-deep")
            .await
            .unwrap();
        assert!(cfg_res["config_options"]
            .as_array()
            .unwrap()
            .iter()
            .any(|o| o["id"] == "model" && o["currentValue"] == "mock-deep"));

        let closed = mgr.close_session(&sid).await;
        assert_eq!(closed["closed"], true);
        let _ = fs::remove_dir_all(&dir);
    }
}
