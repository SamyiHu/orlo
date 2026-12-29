//! Fast one-shot ACP auto-titling and title sanitization helpers.

#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use crate::acp::{
    load_providers, AcpClient, AcpError, ExitHandler, NotificationHandler, RequestHandler,
    ResolvedAcpProvider,
};
#[allow(unused_imports)]
use crate::paths::norm_slash;
#[allow(unused_imports)]
use crate::privacy::PrivacyGate;
#[allow(unused_imports)]
use crate::store::{self, now_iso_utc, SupervisorEventRow, SupervisorSessionRow};
#[allow(unused_imports)]
use regex::Regex;
#[allow(unused_imports)]
use serde::{Deserialize, Serialize};
#[allow(unused_imports)]
use serde_json::{json, Value};
#[allow(unused_imports)]
use std::collections::{HashMap, HashSet};
#[allow(unused_imports)]
use std::fs;
#[allow(unused_imports)]
use std::path::{Path, PathBuf};
#[allow(unused_imports)]
use std::sync::{Arc, Weak};
#[allow(unused_imports)]
use std::time::{Duration, Instant, UNIX_EPOCH};
#[allow(unused_imports)]
use tokio::sync::{broadcast, oneshot, Mutex};

pub(super) fn has_cjk(s: &str) -> bool {
    s.chars().any(|c| {
        matches!(
            c as u32,
            0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
        )
    })
}

pub(super) fn truncate_clean(s: &str, max_chars: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let keep = max_chars.saturating_sub(1);
    let head: String = trimmed.chars().take(keep).collect();
    format!("{}…", head.trim_end())
}

fn title_char_display_cols(c: char) -> usize {
    if matches!(
        c as u32,
        0x1100..=0x115F
            | 0x2E80..=0xA4CF
            | 0xAC00..=0xD7A3
            | 0xF900..=0xFAFF
            | 0xFE10..=0xFE19
            | 0xFE30..=0xFE6F
            | 0xFF00..=0xFF60
            | 0xFFE0..=0xFFE6
            | 0x20000..=0x2FFFD
            | 0x30000..=0x3FFFD
    ) {
        2
    } else {
        1
    }
}

/// Smart title length cap to keep top headers clean and readable:
/// - CJK titles: <= 24 visual display columns (<= 12 CJK chars); trims with `…` at 22 cols.
/// - Latin/English titles: <= 24 characters, snapping cleanly to word boundary when possible.
pub(super) fn truncate_title_smart(s: &str) -> String {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if has_cjk(trimmed) {
        let total_cols: usize = trimmed.chars().map(title_char_display_cols).sum();
        if total_cols <= 24 {
            return trimmed.to_string();
        }
        let mut out = String::new();
        let mut cols = 0usize;
        for ch in trimmed.chars() {
            let w = title_char_display_cols(ch);
            if cols + w > 22 {
                break;
            }
            out.push(ch);
            cols += w;
        }
        let clean_head = out
            .trim_end_matches(|c: char| {
                c.is_whitespace() || matches!(c, '，' | ',' | '、' | '·' | '-' | ':' | '：' | '（' | '(')
            })
            .trim_end();
        return format!("{}…", clean_head);
    }

    if trimmed.chars().count() <= 24 {
        return trimmed.to_string();
    }
    let slice: String = trimmed.chars().take(25).collect();
    if let Some(last_space) = slice.rfind(' ') {
        if last_space >= 10 {
            let snapped = slice[..last_space]
                .trim_end_matches(|c: char| matches!(c, ',' | ':' | ';' | '-' | '/' | '(' | '&'));
            if !snapped.is_empty() {
                return snapped.to_string();
            }
        }
    }
    let head: String = trimmed.chars().take(23).collect();
    format!("{}…", head.trim_end())
}

pub(crate) fn strip_think_blocks(raw: &str) -> String {
    let without_closed = if let Ok(re) = Regex::new(r"(?is)<think>.*?</think>") {
        re.replace_all(raw, " ").into_owned()
    } else {
        raw.to_string()
    };
    if let Ok(re_open) = Regex::new(r"(?is)<think>.*$") {
        re_open.replace_all(&without_closed, " ").into_owned()
    } else {
        without_closed
    }
}

pub(crate) fn sanitize_generated_title(raw: &str) -> Option<String> {
    // Strip accidental <think>...</think> blocks emitted by reasoning models.
    let stripped = strip_think_blocks(raw);

    let mut chosen: Option<String> = None;
    let mut in_fence = false;
    for line in stripped.lines() {
        let t = line.trim();
        if t.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if t.is_empty() {
            continue;
        }
        if in_fence && (t.starts_with('{') || t.starts_with('[')) {
            continue;
        }
        chosen = Some(t.to_string());
        break;
    }
    let mut s = chosen?;

    // Remove common leading prefixes / markdown bullets / headings.
    loop {
        let before = s.clone();
        let trimmed = s.trim();
        let mut next = trimmed.to_string();
        for pfx in [
            "标题：", "标题:", "任务标题：", "任务标题:", "会话标题：", "会话标题:",
            "Title:", "title:", "Summary:", "summary:", "### ", "## ", "# ", "- ", "* ", "• ",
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
            .trim_end_matches(['。', '.', '！', '!', '？', '?', '；', ';', '：', ':'])
            .trim()
            .to_string();
        s = next;
        if s == before {
            break;
        }
    }

    s = s
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");

    let char_count = s.chars().count();
    if char_count < 2 {
        return None;
    }
    let low = s.to_ascii_lowercase();
    if s.starts_with('{')
        || s.starts_with('[')
        || low.starts_with("error:")
        || low.starts_with("sorry")
        || low.starts_with("i cannot")
        || s.starts_with("抱歉")
        || s.starts_with("无法生成")
        || s.starts_with("WF_AUTO_TITLE")
    {
        return None;
    }

    Some(truncate_title_smart(&s))
}

pub(super) fn is_substantive_title_prompt(text: &str) -> bool {
    let clean = text.trim();
    if clean.is_empty() {
        return false;
    }
    let low = clean.to_ascii_lowercase();
    if matches!(
        low.as_str(),
        "你好"
            | "您好"
            | "在吗"
            | "测试"
            | "好的"
            | "收到"
            | "继续"
            | "开始"
            | "hi"
            | "hello"
            | "hey"
            | "test"
            | "ok"
            | "ping"
    ) {
        return false;
    }
    let non_ws = clean.chars().filter(|c| !c.is_whitespace()).count();
    non_ws >= 6
}

fn strip_attached_context_for_title(user_text: &str) -> String {
    let trimmed = user_text.trim();
    if !trimmed.starts_with("【附加聚焦上下文】") {
        return trimmed.to_string();
    }
    let mut lines = trimmed.lines();
    let _ = lines.next(); // skip header
    let mut files: Vec<String> = Vec::new();
    let mut rest_lines: Vec<&str> = Vec::new();
    let mut in_bullets = true;
    for line in lines {
        let lt = line.trim();
        if in_bullets && lt.starts_with("- ") {
            if let (Some(a), Some(b)) = (lt.find('`'), lt.rfind('`')) {
                if b > a + 1 {
                    let raw_path = &lt[a + 1..b];
                    let base = raw_path
                        .trim_end_matches(|c| c == '/' || c == '\\')
                        .rsplit(|c| c == '/' || c == '\\')
                        .next()
                        .unwrap_or(raw_path);
                    if !base.is_empty() {
                        files.push(base.to_string());
                    }
                }
            }
            continue;
        }
        if in_bullets && lt.is_empty() {
            in_bullets = false;
            continue;
        }
        in_bullets = false;
        rest_lines.push(line);
    }
    let body = rest_lines.join("\n").trim().to_string();
    let is_sentinel = body == "（用户发送了上述文件，请读取并结合上下文进行分析）";
    if !body.is_empty() && !is_sentinel {
        if files.is_empty() {
            body
        } else {
            format!("{}（附带文件：{}）", body, files.join(", "))
        }
    } else if !files.is_empty() {
        format!("分析文件 {}", files.join(", "))
    } else {
        "文件对话".to_string()
    }
}

pub(super) fn build_auto_title_prompt(
    project_name: Option<&str>,
    user_text: &str,
    assistant_excerpt: Option<&str>,
) -> String {
    let clean_user = strip_attached_context_for_title(user_text);
    let mut prompt = String::from(
        "WF_AUTO_TITLE_V1\n\
请根据以下对话任务内容，概括生成一个简洁、准确的任务标题，用于在侧边栏快速识别该会话。\n\
严格要求：\n\
1. 仅输出一行纯文本标题，不要引号、不要书名号、不要“标题：”前缀、不要句号、不要 Markdown、不要任何解释，也不要调用任何工具。\n\
2. 语言与用户主要输入一致；中文严格控制在 4~12 个字（最多不超过 12 字），英文严格控制在 2~4 个词（最多不超过 24 个字符）。\n\
3. 直接提炼核心目标/对象/动作，去掉“帮我”“请问”“需要”“麻烦”等口语前缀。\n\n",
    );
    if let Some(proj) = project_name.map(str::trim).filter(|s| !s.is_empty()) {
        prompt.push_str(&format!("项目：{}\n", truncate_clean(proj, 60)));
    }
    prompt.push_str(&format!("用户任务：{}\n", truncate_clean(&clean_user, 600)));
    if let Some(reply) = assistant_excerpt.map(str::trim).filter(|s| !s.is_empty()) {
        prompt.push_str(&format!("助手首轮要点：{}\n", truncate_clean(reply, 360)));
    }
    prompt
}

impl SupervisorManager {
    pub(super) fn resolve_project_display_name(&self, project_id: Option<&str>) -> Option<String> {
        let pid = project_id.map(str::trim).filter(|s| !s.is_empty())?;
        let proj_val = store::list_projects(&self.data_dir);
        proj_val
            .get("projects")
            .and_then(|v| v.as_array())
            .and_then(|arr| {
                arr.iter()
                    .find(|p| p.get("id").and_then(|i| i.as_str()) == Some(pid))
            })
            .and_then(|p| p.get("name").and_then(|v| v.as_str()))
            .map(String::from)
    }

    /// Lightweight one-shot prompt that reuses an already-warm multiplexed `PooledConnection`
    /// (`mcpServers: []`, zero extra process spawn) and falls back cleanly to `run_one_shot_acp_prompt`.
    pub async fn run_fast_one_shot_prompt(
        &self,
        provider_id: Option<&str>,
        prompt: &str,
        cwd: &Path,
        timeout_sec: u64,
    ) -> Result<String, SupervisorError> {
        let pid = self
            .resolve_default_provider_id(provider_id)
            .unwrap_or_else(|_| "mock-acp".to_string());
        let warm_conn = {
            let pool = self.pool.lock().await;
            pool.get(&(pid.clone(), "dev".to_string()))
                .or_else(|| pool.get(&(pid.clone(), "triage".to_string())))
                .filter(|c| c.multiplex && c.client.is_running())
                .cloned()
        };
        if let Some(conn) = warm_conn {
            let cwd_s = norm_slash(cwd);
            if let Ok(new_v) = conn
                .client
                .request(
                    "session/new",
                    json!({ "cwd": cwd_s, "mcpServers": [] }),
                    Some(Duration::from_secs(12)),
                )
                .await
            {
                let acp_sid = new_v
                    .get("sessionId")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string();
                if !acp_sid.is_empty() {
                    let buf = Arc::new(Mutex::new(String::new()));
                    conn.ephemeral_collectors
                        .lock()
                        .await
                        .insert(acp_sid.clone(), Arc::clone(&buf));
                    let prompt_res = conn
                        .client
                        .request(
                            "session/prompt",
                            json!({
                                "sessionId": acp_sid,
                                "prompt": [{ "type": "text", "text": prompt }]
                            }),
                            Some(Duration::from_secs(timeout_sec.clamp(8, 60))),
                        )
                        .await;
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    conn.ephemeral_collectors.lock().await.remove(&acp_sid);
                    let _ = conn
                        .client
                        .request(
                            "session/close",
                            json!({ "sessionId": acp_sid }),
                            Some(Duration::from_secs(5)),
                        )
                        .await;
                    if prompt_res.is_ok() {
                        let text = buf.lock().await.clone();
                        if !text.trim().is_empty() {
                            return Ok(text);
                        }
                    }
                }
            }
        }
        self.run_one_shot_acp_prompt(Some(&pid), prompt, cwd, timeout_sec)
            .await
    }

    fn is_real_ready_acp_provider(p: &ResolvedAcpProvider) -> bool {
        if !p.enabled || p.is_builtin_mock || p.provider_id == "mock-acp" {
            return false;
        }
        if p.resolved_argv.is_none() {
            return false;
        }
        let cmd_low = p.command.to_ascii_lowercase();
        if cmd_low.contains("python") && p.args.iter().any(|a| a.contains("acp_mock")) {
            return false;
        }
        true
    }

    fn resolve_real_oneshot_provider(&self, preferred_provider_id: Option<&str>) -> Option<String> {
        let providers = load_providers(&self.data_dir);
        if let Some(req) = preferred_provider_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Some(found) = providers.iter().find(|p| p.provider_id == req) {
                if Self::is_real_ready_acp_provider(found) {
                    return Some(found.provider_id.clone());
                }
            }
        }
        for preferred in [
            "agy-acp",
            "dsh-acp",
            "trae-acp",
            "codebuddy-acp",
            "claude-acp",
            "codex-acp",
            "opencode-acp",
            "opencode",
        ] {
            if let Some(p) = providers.iter().find(|p| p.provider_id == preferred) {
                if Self::is_real_ready_acp_provider(p) {
                    return Some(p.provider_id.clone());
                }
            }
        }
        providers
            .into_iter()
            .find(Self::is_real_ready_acp_provider)
            .map(|p| p.provider_id)
    }

    /// Reusable zero-MCP, zero-write, non-persisted ephemeral one-shot ACP completion helper.
    /// Skips `mock-acp` (falling back to any ready real ACP provider, or returning
    /// `Err("no_real_acp_provider")` if none are installed/enabled), strips `<think>` blocks,
    /// and never pollutes `runs/runtime.db` chat threads.
    pub async fn generate_oneshot_completion(
        &self,
        preferred_provider_id: Option<&str>,
        prompt: &str,
        cwd: Option<&Path>,
        timeout_sec: u64,
    ) -> Result<(String, String), String> {
        let Some(pid) = self.resolve_real_oneshot_provider(preferred_provider_id) else {
            return Err("no_real_acp_provider".to_string());
        };
        let eff_cwd = cwd
            .filter(|p| p.is_dir())
            .unwrap_or(self.data_dir.as_path());
        let cap_sec = timeout_sec.clamp(5, 60);
        let fut = self.run_fast_one_shot_prompt(Some(&pid), prompt, eff_cwd, cap_sec);
        let raw = match tokio::time::timeout(Duration::from_secs(cap_sec), fut).await {
            Ok(Ok(txt)) => txt,
            Ok(Err(e)) => return Err(format!("acp_error:{}", e.code)),
            Err(_) => return Err("timeout".to_string()),
        };
        let cleaned = strip_think_blocks(&raw).trim().to_string();
        if cleaned.is_empty() {
            return Err("empty_ai_response".to_string());
        }
        Ok((cleaned, pid))
    }

    pub(super) fn spawn_auto_title_task(
        &self,
        session_id: String,
        provider_id: String,
        cwd: PathBuf,
        project_id: Option<String>,
        user_text: String,
        assistant_excerpt: Option<String>,
    ) {
        let weak_self = match self.self_weak.try_lock() {
            Ok(g) => g.clone(),
            Err(_) => return,
        };
        tokio::spawn(async move {
            let Some(mgr) = weak_self.upgrade() else {
                return;
            };
            let proj_name = mgr.resolve_project_display_name(project_id.as_deref());
            let gate = PrivacyGate::from_data_dir(&mgr.data_dir);
            let safe_user = gate.sanitize_text(&user_text);
            let safe_reply = assistant_excerpt.as_deref().map(|r| gate.sanitize_text(r));
            let prompt = build_auto_title_prompt(
                proj_name.as_deref(),
                if safe_user.trim().is_empty() {
                    "用户发送了图片或附件任务"
                } else {
                    safe_user.as_str()
                },
                safe_reply.as_deref(),
            );
            let eff_cwd = if cwd.is_dir() {
                cwd
            } else {
                mgr.data_dir.clone()
            };
            let generated = mgr
                .run_fast_one_shot_prompt(Some(&provider_id), &prompt, &eff_cwd, 25)
                .await
                .ok()
                .and_then(|raw| sanitize_generated_title(&raw));

            let live_opt = mgr.live.lock().await.get(&session_id).cloned();
            if let Some(live) = live_opt {
                let mut st = live.state.lock().await;
                st.title_auto_in_flight = false;
                if let Some(clean) = generated {
                    if !st.title_manually_set {
                        st.record.title = clean.clone();
                        st.title_ai_generated = true;
                        let _ = store::save_supervisor_session(&mgr.data_dir, &mut st.record);
                        let _ = live
                            .stream_tx
                            .send(json!({ "type": "title", "title": clean }));
                        mgr.publish_global_status(&st.record);
                    }
                }
            } else if let Some(clean) = generated {
                if let Ok(Some(mut rec)) = store::get_supervisor_session(&mgr.data_dir, &session_id) {
                    rec.title = clean;
                    let _ = store::save_supervisor_session(&mgr.data_dir, &mut rec);
                    mgr.publish_global_status(&rec);
                }
            }
        });
    }

    /// Explicitly asks AI to summarize the conversation task and update the session title.
    pub async fn generate_session_title(
        &self,
        session_id: &str,
    ) -> Result<Value, SupervisorError> {
        let live_opt = self.live.lock().await.get(session_id).cloned();
        let rec_snapshot = if let Some(ref live) = live_opt {
            live.state.lock().await.record.clone()
        } else {
            store::get_supervisor_session(&self.data_dir, session_id)
                .map_err(SupervisorError::internal)?
                .ok_or_else(|| {
                    SupervisorError::not_found(format!(
                        "Supervisor session not found: {}",
                        session_id
                    ))
                })?
        };

        let events = store::list_supervisor_events(&self.data_dir, session_id, 0, 80)
            .map_err(SupervisorError::internal)?;
        let mut user_snippets: Vec<String> = Vec::new();
        let mut assistant_snippet = String::new();
        for ev in &events {
            let txt = ev
                .payload
                .get("text")
                .or_else(|| ev.payload.get("content"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if txt.is_empty() {
                continue;
            }
            if ev.kind == "user_message" && user_snippets.len() < 2 {
                user_snippets.push(truncate_clean(txt, 320));
            } else if (ev.kind == "assistant_message" || ev.kind == "agent_message")
                && assistant_snippet.is_empty()
            {
                assistant_snippet = truncate_clean(txt, 360);
            }
        }
        let combined_user = if user_snippets.is_empty() {
            rec_snapshot.title.clone()
        } else {
            user_snippets.join("\n")
        };
        if combined_user.trim().is_empty() && assistant_snippet.is_empty() {
            return Err(SupervisorError::bad_request("该会话暂无可概括的对话内容"));
        }

        let proj_name = self.resolve_project_display_name(rec_snapshot.project_id.as_deref());
        let gate = PrivacyGate::from_data_dir(&self.data_dir);
        let safe_user = gate.sanitize_text(&combined_user);
        let safe_reply = if assistant_snippet.is_empty() {
            None
        } else {
            Some(gate.sanitize_text(&assistant_snippet))
        };
        let prompt = build_auto_title_prompt(
            proj_name.as_deref(),
            &safe_user,
            safe_reply.as_deref(),
        );
        let cwd_path = rec_snapshot
            .worktree_path
            .as_deref()
            .or(rec_snapshot.cwd.as_deref())
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
            .unwrap_or_else(|| self.data_dir.clone());

        let raw_reply = self
            .run_fast_one_shot_prompt(Some(&rec_snapshot.provider_id), &prompt, &cwd_path, 30)
            .await?;
        let Some(clean) = sanitize_generated_title(&raw_reply) else {
            return Err(SupervisorError::bad_request(
                "AI 未能生成有效标题，请重试或手动重命名",
            ));
        };

        if let Some(live) = live_opt {
            let mut st = live.state.lock().await;
            st.record.title = clean.clone();
            st.title_ai_generated = true;
            st.title_manually_set = false;
            store::save_supervisor_session(&self.data_dir, &mut st.record)
                .map_err(SupervisorError::internal)?;
            let _ = live
                .stream_tx
                .send(json!({ "type": "title", "title": clean }));
            self.publish_global_status(&st.record);
            return Ok(json!({
                "title": clean,
                "session": Self::serialize_session(&st.record, Some(&live), Some(&st)),
                "_engine": "rust-native",
            }));
        }

        let mut rec = rec_snapshot;
        rec.title = clean.clone();
        store::save_supervisor_session(&self.data_dir, &mut rec)
            .map_err(SupervisorError::internal)?;
        self.publish_global_status(&rec);
        Ok(json!({
            "title": clean,
            "session": Self::serialize_session(&rec, None, None),
            "_engine": "rust-native",
        }))
    }
}
