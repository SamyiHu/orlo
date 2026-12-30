//! Local-first bi-temporal Agent Memory Engine (SQLite + FTS5 + Markdown mirror).
//!
//! 100% parity with `runtime/memory_store.py` and `runtime/routes/memory.py`,
//! preserving `PRAGMA user_version = 0` on existing `runs/memory.db` files.

use crate::paths::norm_slash;
use crate::privacy::PrivacyGate;
use crate::store::{now_iso_utc, open_readonly_db};
use regex::Regex;
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const MEMORY_SCOPES: &[&str] = &["global", "project", "agent", "episode"];
pub const MEMORY_KINDS: &[&str] = &["preference", "fact", "decision", "lesson", "directive", "episode"];
const BUSY_TIMEOUT_MS: u64 = 5000;

fn db_write_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn cjk_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[\u{4e00}-\u{9fff}]+").expect("cjk regex"))
}

fn ascii_tok_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[A-Za-z0-9_.-]+").expect("ascii tok regex"))
}

fn ident_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\b[A-Za-z][A-Za-z0-9_./:-]{2,40}\b").expect("ident regex"))
}

fn slug_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[^A-Za-z0-9_-]+").expect("slug regex"))
}

fn remember_patterns() -> &'static [Regex] {
    static PATS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATS.get_or_init(|| {
        vec![
            Regex::new(r"(?i)(?:记住|请记住|帮我记住|记一下|以后都|以后统一|默认用|默认使用|不要再|千万不要|约定一下)[：:，,\s]*(.+)")
                .expect("valid static remember zh regex"),
            Regex::new(r"(?i)\b(?:remember that|remember to|always use|never use|prefer to|from now on)\b[:,\s]*(.+)")
                .expect("valid static remember en regex"),
        ]
    })
}

fn decision_patterns() -> &'static [Regex] {
    static PATS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATS.get_or_init(|| {
        vec![
            Regex::new(r"(?:最终决定|结论是|已确认|统一改为|切换为|已切换|约定为|规范为|已采用|最终方案|已修复|核心原因|根因)[：:，,\s]*(.+)")
                .expect("valid static decision zh regex"),
        ]
    })
}

#[derive(Debug, Clone, Deserialize)]
pub struct MemoryCreateInput {
    #[serde(default)]
    pub title: String,
    pub content: String,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub entities: Option<Vec<String>>,
    #[serde(default)]
    pub confidence: Option<f64>,
    #[serde(default)]
    pub importance: Option<i64>,
    #[serde(default)]
    pub source_session_id: Option<String>,
    #[serde(default)]
    pub supersede_id: Option<String>,
    #[serde(default = "default_true")]
    pub auto_dedupe: bool,
}

impl Default for MemoryCreateInput {
    fn default() -> Self {
        Self {
            title: String::new(),
            content: String::new(),
            scope: None,
            project_id: None,
            kind: None,
            tags: None,
            entities: None,
            confidence: None,
            importance: None,
            source_session_id: None,
            supersede_id: None,
            auto_dedupe: true,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct MemoryUpdateInput {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub importance: Option<i64>,
    #[serde(default)]
    pub confidence: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MemorySearchInput {
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub include_invalidated: bool,
    #[serde(default = "default_top_k")]
    pub top_k: usize,
    #[serde(default)]
    pub touch: bool,
    #[serde(default)]
    pub query_embedding: Option<Vec<f32>>,
}

impl Default for MemorySearchInput {
    fn default() -> Self {
        Self {
            query: String::new(),
            scope: None,
            project_id: None,
            kind: None,
            include_invalidated: false,
            top_k: default_top_k(),
            touch: false,
            query_embedding: None,
        }
    }
}

fn default_true() -> bool {
    true
}

fn default_top_k() -> usize {
    20
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

/// Returns true for empty text or bare conversational greetings/acks ("你好", "继续", "ok",
/// synthetic "你好！有什么可以帮你的吗？") that should never pollute long-term Memory Bank.
pub fn is_trivial_greeting_or_ack(raw: &str) -> bool {
    let mut s = raw.trim();
    for prefix in [
        "USER:",
        "ASSISTANT:",
        "Agent 提取:",
        "补充要点:",
        "操作员:",
        "助手:",
    ] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.trim();
        }
    }
    // Strip one more nested prefix (e.g. "Agent 提取: USER: 你好")
    for prefix in ["USER:", "ASSISTANT:"] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.trim();
        }
    }
    let clean: String = s
        .chars()
        .filter(|c| {
            !c.is_whitespace()
                && !matches!(
                    *c,
                    '!' | '！' | '?' | '？' | '.' | '。' | ',' | '，' | ';' | '；' | ':' | '：' | '~' | '～'
                )
        })
        .collect();
    if clean.is_empty() {
        return true;
    }
    let lower = clean.to_ascii_lowercase();
    const EXACT_NOISE: &[&str] = &[
        "你好",
        "您好",
        "嗨",
        "哈喽",
        "在吗",
        "在不在",
        "hi",
        "hello",
        "hey",
        "yo",
        "ok",
        "okay",
        "yes",
        "no",
        "yep",
        "nope",
        "好",
        "好的",
        "好哒",
        "好嘞",
        "行",
        "可以",
        "收到",
        "明白",
        "继续",
        "继续吧",
        "谢谢",
        "感谢",
        "thanks",
        "thankyou",
        "thx",
        "push",
        "嗯",
        "哦",
        "1",
        "2",
    ];
    if EXACT_NOISE.contains(&lower.as_str()) {
        return true;
    }
    if clean.chars().count() <= 24
        && (clean.contains("有什么可以帮你")
            || clean.contains("有什么可以帮您")
            || clean.contains("请问有什么")
            || lower.contains("howcanihelpyou"))
    {
        return true;
    }
    false
}

pub fn tokenize_for_fts(text: &str) -> String {
    if text.trim().is_empty() {
        return String::new();
    }
    let mut tokens: Vec<String> = Vec::new();
    let lower = text.to_lowercase();
    for m in ascii_tok_re().find_iter(&lower) {
        let tok = m.as_str();
        if tok.len() >= 2 {
            tokens.push(tok.to_string());
        }
    }
    for m in cjk_re().find_iter(text) {
        let chars: Vec<char> = m.as_str().chars().collect();
        if chars.len() == 1 {
            tokens.push(chars[0].to_string());
        } else {
            for i in 0..chars.len() - 1 {
                tokens.push(format!("{}{}", chars[i], chars[i + 1]));
            }
            if chars.len() <= 4 {
                tokens.push(m.as_str().to_string());
            }
        }
    }
    tokens.join(" ")
}

pub fn extract_entities(text: &str, max_entities: usize) -> Vec<String> {
    let stopwords = [
        "http", "https", "true", "false", "null", "none", "this", "that", "with", "from",
        "redacted", "redacted_token", "redacted_secret", "redacted_private", "redacted_ip",
        "user_home", "agent",
    ];
    let stripped = Regex::new(r"\[REDACTED[^\]]*\]|<USER_HOME>")
        .map(|re| re.replace_all(text, " ").into_owned())
        .unwrap_or_else(|_| text.to_string());
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for m in ident_re().find_iter(&stripped) {
        let tok = m.as_str();
        let low = tok.to_ascii_lowercase();
        if stopwords.contains(&low.as_str()) || low.starts_with("redacted") {
            continue;
        }
        if seen.insert(low) {
            out.push(tok.to_string());
            if out.len() >= max_entities {
                break;
            }
        }
    }
    out
}

fn safe_slug(val: &str) -> String {
    let replaced = slug_re().replace_all(val.trim(), "_");
    let trimmed = replaced.trim_matches('_');
    let cut = truncate_chars(trimmed, 48);
    if cut.is_empty() {
        "default".to_string()
    } else {
        cut
    }
}

fn jaccard_similarity(a: &str, b: &str) -> f64 {
    let ta_s = tokenize_for_fts(a);
    let tb_s = tokenize_for_fts(b);
    let ta: HashSet<&str> = ta_s.split_whitespace().collect();
    let tb: HashSet<&str> = tb_s.split_whitespace().collect();
    if ta.is_empty() || tb.is_empty() {
        return 0.0;
    }
    let inter = ta.intersection(&tb).count() as f64;
    let union = ta.union(&tb).count() as f64;
    if union > 0.0 {
        inter / union
    } else {
        0.0
    }
}

fn parse_iso_unix(ts: &str) -> Option<f64> {
    // Handles YYYY-MM-DDTHH:MM:SS(.frac)?(Z|+00:00)?
    let trimmed = ts.trim();
    if trimmed.len() < 19 {
        return None;
    }
    let y: i64 = trimmed.get(0..4)?.parse().ok()?;
    let mo: i64 = trimmed.get(5..7)?.parse().ok()?;
    let d: i64 = trimmed.get(8..10)?.parse().ok()?;
    let hh: i64 = trimmed.get(11..13)?.parse().ok()?;
    let mm: i64 = trimmed.get(14..16)?.parse().ok()?;
    let ss: i64 = trimmed.get(17..19)?.parse().ok()?;
    let days = days_from_civil(y, mo, d);
    Some((days * 86_400 + hh * 3_600 + mm * 60 + ss) as f64)
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let mp = if m > 2 { m - 3 } else { m + 9 } as u64;
    let doy = (153 * mp + 2) / 5 + (d as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

fn unix_now_f64() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn parse_json_array(raw: Option<String>) -> Value {
    raw.and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .filter(|v| v.is_array())
        .unwrap_or_else(|| json!([]))
}

fn has_column(conn: &Connection, table: &str, column: &str) -> bool {
    let sql = format!("PRAGMA table_info({})", table);
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return false;
    };
    let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(1)) else {
        return false;
    };
    let found = rows.flatten().any(|name| name == column);
    found
}

fn init_and_migrate_memory_db(data_dir: &Path) -> Result<Connection, String> {
    let runs_dir = data_dir.join("runs");
    let _ = fs::create_dir_all(&runs_dir);
    let _ = fs::create_dir_all(data_dir.join("memory"));
    let db_path = runs_dir.join("memory.db");
    let conn = Connection::open(&db_path).map_err(|e| format!("open memory.db failed: {}", e))?;
    let _ = conn.busy_timeout(Duration::from_millis(BUSY_TIMEOUT_MS));

    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA synchronous=NORMAL;
         CREATE TABLE IF NOT EXISTS memories (
             id TEXT PRIMARY KEY,
             scope TEXT NOT NULL DEFAULT 'global',
             project_id TEXT,
             kind TEXT NOT NULL DEFAULT 'fact',
             title TEXT NOT NULL,
             content TEXT NOT NULL,
             entities_json TEXT NOT NULL DEFAULT '[]',
             tags_json TEXT NOT NULL DEFAULT '[]',
             confidence REAL NOT NULL DEFAULT 0.85,
             importance INTEGER NOT NULL DEFAULT 3,
             source_session_id TEXT,
             valid_from TEXT NOT NULL,
             valid_until TEXT,
             superseded_by TEXT,
             access_count INTEGER NOT NULL DEFAULT 0,
             last_accessed_at TEXT,
             created_at TEXT NOT NULL,
             updated_at TEXT NOT NULL,
             fts_tokens TEXT NOT NULL DEFAULT ''
         );
         CREATE INDEX IF NOT EXISTS idx_memories_scope_proj
             ON memories(scope, project_id, valid_until);
         CREATE INDEX IF NOT EXISTS idx_memories_kind
             ON memories(kind, valid_until);
         CREATE TABLE IF NOT EXISTS memory_extract_cursors (
             session_id TEXT PRIMARY KEY,
             last_extracted_seq INTEGER NOT NULL DEFAULT 0,
             last_extracted_at REAL NOT NULL DEFAULT 0,
             last_status TEXT NOT NULL DEFAULT 'ok',
             extracted_count INTEGER NOT NULL DEFAULT 0
         );",
    )
    .map_err(|e| format!("init memories schema failed: {}", e))?;

    // Upgrade legacy DBs lacking `fts_tokens` or `embedding_json` WITHOUT changing PRAGMA user_version (stays 0).
    if !has_column(&conn, "memories", "fts_tokens") {
        conn.execute(
            "ALTER TABLE memories ADD COLUMN fts_tokens TEXT NOT NULL DEFAULT ''",
            [],
        )
        .map_err(|e| format!("migrate memories.fts_tokens failed: {}", e))?;
    }
    if !has_column(&conn, "memories", "embedding_json") {
        conn.execute(
            "ALTER TABLE memories ADD COLUMN embedding_json TEXT NOT NULL DEFAULT ''",
            [],
        )
        .map_err(|e| format!("migrate memories.embedding_json failed: {}", e))?;
    }

    conn.execute(
        "CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
             id UNINDEXED,
             title,
             content,
             entities,
             tags,
             fts_tokens
         );",
        [],
    )
    .map_err(|e| format!("init memories_fts failed: {}", e))?;

    // Lazy backfill any rows missing from memories_fts.
    let missing: Vec<(String, String, String, String, String)> = match conn.prepare(
        "SELECT m.id, m.title, m.content, m.entities_json, m.tags_json
         FROM memories m
         LEFT JOIN memories_fts f ON f.id = m.id
         WHERE f.id IS NULL",
    ) {
        Ok(mut stmt) => stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3).unwrap_or_else(|_| "[]".to_string()),
                    r.get::<_, String>(4).unwrap_or_else(|_| "[]".to_string()),
                ))
            })
            .map(|iter| iter.flatten().collect())
            .unwrap_or_default(),
        Err(_) => Vec::new(),
    };

    for (id, title, content, ents_json, tags_json) in missing {
        let ents = parse_json_array(Some(ents_json))
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str())
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .unwrap_or_default();
        let tags = parse_json_array(Some(tags_json))
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str())
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .unwrap_or_default();
        let toks = tokenize_for_fts(&format!("{} {} {} {}", title, content, tags, ents));
        let _ = conn.execute(
            "UPDATE memories SET fts_tokens = ?1 WHERE id = ?2",
            rusqlite::params![toks, id],
        );
        let _ = conn.execute(
            "INSERT INTO memories_fts(id, title, content, entities, tags, fts_tokens)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![id, title, content, ents, tags, toks],
        );
    }

    Ok(conn)
}

fn row_to_value(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let valid_until: Option<String> = row.get(12)?;
    let entities_raw: Option<String> = row.get(6)?;
    let tags_raw: Option<String> = row.get(7)?;
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "scope": row.get::<_, String>(1)?,
        "project_id": row.get::<_, Option<String>>(2)?,
        "kind": row.get::<_, String>(3)?,
        "title": row.get::<_, String>(4)?,
        "content": row.get::<_, String>(5)?,
        "entities": parse_json_array(entities_raw),
        "tags": parse_json_array(tags_raw),
        "confidence": row.get::<_, f64>(8)?,
        "importance": row.get::<_, i64>(9)?,
        "source_session_id": row.get::<_, Option<String>>(10)?,
        "valid_from": row.get::<_, String>(11)?,
        "valid_until": valid_until,
        "superseded_by": row.get::<_, Option<String>>(13)?,
        "is_active": valid_until.is_none(),
        "access_count": row.get::<_, i64>(14)?,
        "last_accessed_at": row.get::<_, Option<String>>(15)?,
        "created_at": row.get::<_, String>(16)?,
        "updated_at": row.get::<_, String>(17)?,
    }))
}

fn read_memory_by_id(conn: &Connection, memory_id: &str) -> Result<Value, String> {
    conn.query_row(
        "SELECT id, scope, project_id, kind, title, content, entities_json, tags_json,
                confidence, importance, source_session_id, valid_from, valid_until, superseded_by,
                access_count, last_accessed_at, created_at, updated_at
         FROM memories WHERE id = ?1",
        [memory_id],
        row_to_value,
    )
    .map_err(|_| format!("Memory not found: {}", memory_id))
}

fn markdown_path(data_dir: &Path, item: &Value) -> PathBuf {
    let mem_dir = data_dir.join("memory");
    let scope = safe_slug(item.get("scope").and_then(|v| v.as_str()).unwrap_or("global"));
    let pid = item.get("project_id").and_then(|v| v.as_str()).unwrap_or("");
    let folder = if scope == "project" && !pid.is_empty() {
        mem_dir.join("projects").join(safe_slug(pid))
    } else if scope == "episode" {
        mem_dir.join("episodes")
    } else if scope == "agent" {
        mem_dir.join("agents")
    } else {
        mem_dir.join("global")
    };
    let _ = fs::create_dir_all(&folder);
    let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("unknown");
    folder.join(format!("{}.md", id))
}

fn write_markdown_mirror(data_dir: &Path, item: &Value) {
    let path = markdown_path(data_dir, item);
    let join_arr = |k: &str| {
        item.get(k)
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .unwrap_or_default()
    };
    let status = if item.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true) {
        "active"
    } else {
        "invalidated"
    };
    let conf = item
        .get("confidence")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.85);
    let md = format!(
        "---\nid: {}\nscope: {}\nproject_id: {}\nkind: {}\nstatus: {}\nimportance: {}\nconfidence: {:.2}\nvalid_from: {}\nvalid_until: {}\nsuperseded_by: {}\nsource_session_id: {}\ntags: [{}]\nentities: [{}]\n---\n\n# {}\n\n{}\n",
        item["id"].as_str().unwrap_or(""),
        item["scope"].as_str().unwrap_or("global"),
        item["project_id"].as_str().unwrap_or(""),
        item["kind"].as_str().unwrap_or("fact"),
        status,
        item["importance"].as_i64().unwrap_or(3),
        conf,
        item["valid_from"].as_str().unwrap_or(""),
        item["valid_until"].as_str().unwrap_or(""),
        item["superseded_by"].as_str().unwrap_or(""),
        item["source_session_id"].as_str().unwrap_or(""),
        join_arr("tags"),
        join_arr("entities"),
        item["title"].as_str().unwrap_or(""),
        item["content"].as_str().unwrap_or("").trim(),
    );
    let _ = fs::write(path, md);
}

fn delete_markdown_mirror(data_dir: &Path, item: &Value) {
    let path = markdown_path(data_dir, item);
    if path.is_file() {
        let _ = fs::remove_file(path);
    }
}

fn upsert_fts(conn: &Connection, item: &Value, fts_tokens: &str) {
    let id = item["id"].as_str().unwrap_or("");
    let ents = item["entities"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join(" "))
        .unwrap_or_default();
    let tags = item["tags"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join(" "))
        .unwrap_or_default();
    let _ = conn.execute("DELETE FROM memories_fts WHERE id = ?1", [id]);
    let _ = conn.execute(
        "INSERT INTO memories_fts(id, title, content, entities, tags, fts_tokens)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params![
            id,
            item["title"].as_str().unwrap_or(""),
            item["content"].as_str().unwrap_or(""),
            ents,
            tags,
            fts_tokens
        ],
    );
}

fn stats_from_conn(data_dir: &Path, conn: &Connection) -> Value {
    let total: i64 = conn
        .query_row("SELECT COUNT(*) FROM memories", [], |r| r.get(0))
        .unwrap_or(0);
    let active: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM memories WHERE valid_until IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let mut by_scope = Map::new();
    if let Ok(mut st) =
        conn.prepare("SELECT scope, COUNT(*) FROM memories WHERE valid_until IS NULL GROUP BY scope")
    {
        if let Ok(iter) = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))) {
            for (k, v) in iter.flatten() {
                by_scope.insert(k, json!(v));
            }
        }
    }
    let mut by_kind = Map::new();
    if let Ok(mut st) =
        conn.prepare("SELECT kind, COUNT(*) FROM memories WHERE valid_until IS NULL GROUP BY kind")
    {
        if let Ok(iter) = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))) {
            for (k, v) in iter.flatten() {
                by_kind.insert(k, json!(v));
            }
        }
    }
    json!({
        "total": total,
        "active": active,
        "invalidated": (total - active).max(0),
        "by_scope": by_scope,
        "by_kind": by_kind,
        "memory_dir": norm_slash(&data_dir.join("memory")),
    })
}

pub fn memory_stats(data_dir: &Path) -> Result<Value, String> {
    let db_path = data_dir.join("runs").join("memory.db");
    if !db_path.is_file() {
        return Ok(json!({
            "total": 0,
            "active": 0,
            "invalidated": 0,
            "by_scope": {},
            "by_kind": {},
            "memory_dir": norm_slash(&data_dir.join("memory")),
        }));
    }
    let conn = open_readonly_db(&db_path)?;
    Ok(stats_from_conn(data_dir, &conn))
}

pub fn add_memory(data_dir: &Path, input: MemoryCreateInput) -> Result<Value, String> {
    let gate = PrivacyGate::from_data_dir(data_dir).with_source("记忆库");
    let raw_scope = input.scope.as_deref().unwrap_or("global");
    let scope = if MEMORY_SCOPES.contains(&raw_scope) {
        raw_scope
    } else {
        "global"
    };
    let raw_kind = input.kind.as_deref().unwrap_or("fact");
    let kind = if MEMORY_KINDS.contains(&raw_kind) {
        raw_kind
    } else {
        "fact"
    };
    let clean_content = gate.sanitize_text(input.content.trim());
    if clean_content.trim().is_empty() {
        return Err("Memory content cannot be empty".to_string());
    }
    let sanitized_title = gate.sanitize_text(input.title.trim());
    let clean_title = if sanitized_title.trim().is_empty() {
        truncate_chars(clean_content.lines().next().unwrap_or(&clean_content), 64)
    } else {
        truncate_chars(&sanitized_title, 160)
    };
    let project_id = input
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut norm_tags: Vec<String> = input
        .tags
        .unwrap_or_default()
        .into_iter()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    norm_tags.sort();
    norm_tags.truncate(12);

    let auto_ents = extract_entities(&format!("{}\n{}", clean_title, clean_content), 12);
    let mut norm_entities: Vec<String> = Vec::new();
    for e in input
        .entities
        .unwrap_or_default()
        .into_iter()
        .chain(auto_ents)
    {
        let trimmed = e.trim().to_string();
        if !trimmed.is_empty() && !norm_entities.contains(&trimmed) {
            norm_entities.push(trimmed);
            if norm_entities.len() >= 16 {
                break;
            }
        }
    }

    let conf = input.confidence.unwrap_or(0.85).clamp(0.1, 1.0);
    let imp = input.importance.unwrap_or(3).clamp(1, 5);
    let now = now_iso_utc();
    let fts_tokens = tokenize_for_fts(&format!(
        "{} {} {} {}",
        clean_title,
        clean_content,
        norm_tags.join(" "),
        norm_entities.join(" ")
    ));
    let supersede_id = input
        .supersede_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let _guard = db_write_lock().lock().unwrap_or_else(|e| e.into_inner());
    let conn = init_and_migrate_memory_db(data_dir)?;

    // Auto-dedupe active memories within the same (scope, project_id, kind)
    if input.auto_dedupe && supersede_id.is_none() {
        let candidates: Vec<(String, String, String)> = conn
            .prepare(
                "SELECT id, title, content FROM memories
                 WHERE scope = ?1 AND COALESCE(project_id, '') = COALESCE(?2, '')
                   AND kind = ?3 AND valid_until IS NULL
                 ORDER BY updated_at DESC LIMIT 40",
            )
            .ok()
            .and_then(|mut stmt| {
                stmt.query_map(rusqlite::params![scope, project_id, kind], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })
                .ok()
                .map(|it| it.flatten().collect())
            })
            .unwrap_or_default();
        let incoming_blob = format!("{} {}", clean_title, clean_content);
        for (eid, etitle, econtent) in candidates {
            let sim = jaccard_similarity(&incoming_blob, &format!("{} {}", etitle, econtent));
            if sim >= 0.86 {
                conn.execute(
                    "UPDATE memories
                     SET content = ?1, title = ?2, importance = MAX(importance, ?3),
                         confidence = MAX(confidence, ?4), updated_at = ?5,
                         access_count = access_count + 1, fts_tokens = ?6
                     WHERE id = ?7",
                    rusqlite::params![clean_content, clean_title, imp, conf, now, fts_tokens, eid],
                )
                .map_err(|e| format!("dedupe update failed: {}", e))?;
                let mut item = read_memory_by_id(&conn, &eid)?;
                upsert_fts(&conn, &item, &fts_tokens);
                write_markdown_mirror(data_dir, &item);
                if let Some(obj) = item.as_object_mut() {
                    obj.insert("deduped".to_string(), json!(true));
                }
                return Ok(item);
            }
        }
    }

    let mem_id = format!("mem_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
    let entities_json = serde_json::to_string(&norm_entities).unwrap_or_else(|_| "[]".to_string());
    let tags_json = serde_json::to_string(&norm_tags).unwrap_or_else(|_| "[]".to_string());
    let src_sid = input
        .source_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    conn.execute(
        "INSERT INTO memories(
             id, scope, project_id, kind, title, content,
             entities_json, tags_json, confidence, importance,
             source_session_id, valid_from, valid_until, superseded_by,
             access_count, last_accessed_at, created_at, updated_at, fts_tokens
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, NULL, NULL, 0, NULL, ?12, ?12, ?13)",
        rusqlite::params![
            mem_id,
            scope,
            project_id,
            kind,
            clean_title,
            clean_content,
            entities_json,
            tags_json,
            conf,
            imp,
            src_sid,
            now,
            fts_tokens,
        ],
    )
    .map_err(|e| format!("insert memory failed: {}", e))?;

    if let Some(sup_id) = supersede_id {
        let _ = conn.execute(
            "UPDATE memories SET valid_until = ?1, superseded_by = ?2, updated_at = ?1
             WHERE id = ?3 AND valid_until IS NULL",
            rusqlite::params![now, mem_id, sup_id],
        );
        if let Ok(old_item) = read_memory_by_id(&conn, sup_id) {
            write_markdown_mirror(data_dir, &old_item);
        }
    }

    let item = read_memory_by_id(&conn, &mem_id)?;
    upsert_fts(&conn, &item, &fts_tokens);
    write_markdown_mirror(data_dir, &item);
    Ok(item)
}

pub fn update_memory(
    data_dir: &Path,
    memory_id: &str,
    input: MemoryUpdateInput,
) -> Result<Value, String> {
    let gate = PrivacyGate::from_data_dir(data_dir).with_source("记忆库");
    let _guard = db_write_lock().lock().unwrap_or_else(|e| e.into_inner());
    let conn = init_and_migrate_memory_db(data_dir)?;
    let old_item = read_memory_by_id(&conn, memory_id)?;

    let new_title = match input.title {
        Some(t) => truncate_chars(&gate.sanitize_text(t.trim()), 160),
        None => old_item["title"].as_str().unwrap_or("").to_string(),
    };
    let new_content = match input.content {
        Some(c) => gate.sanitize_text(c.trim()),
        None => old_item["content"].as_str().unwrap_or("").to_string(),
    };
    let new_scope = match input.scope.as_deref() {
        Some(s) if MEMORY_SCOPES.contains(&s) => s.to_string(),
        _ => old_item["scope"].as_str().unwrap_or("global").to_string(),
    };
    let scope_was_set = input.scope.is_some();
    let mut new_proj: Option<String> = match input.project_id {
        Some(p) if !p.trim().is_empty() => Some(p.trim().to_string()),
        Some(_) => None,
        None if scope_was_set => None,
        None => old_item["project_id"].as_str().map(String::from),
    };
    if new_scope != "project" {
        new_proj = None;
    }
    let new_kind = match input.kind.as_deref() {
        Some(k) if MEMORY_KINDS.contains(&k) => k.to_string(),
        _ => old_item["kind"].as_str().unwrap_or("fact").to_string(),
    };
    let new_tags: Vec<String> = match input.tags {
        Some(ts) => {
            let mut v: Vec<String> = ts
                .into_iter()
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            v.sort();
            v.truncate(12);
            v
        }
        None => old_item["tags"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default(),
    };
    let new_entities = extract_entities(&format!("{}\n{}", new_title, new_content), 12);
    let new_imp = input
        .importance
        .unwrap_or_else(|| old_item["importance"].as_i64().unwrap_or(3))
        .clamp(1, 5);
    let new_conf = input
        .confidence
        .unwrap_or_else(|| old_item["confidence"].as_f64().unwrap_or(0.85))
        .clamp(0.1, 1.0);
    let now = now_iso_utc();
    let fts_tokens = tokenize_for_fts(&format!(
        "{} {} {} {}",
        new_title,
        new_content,
        new_tags.join(" "),
        new_entities.join(" ")
    ));
    let ents_json = serde_json::to_string(&new_entities).unwrap_or_else(|_| "[]".to_string());
    let tags_json = serde_json::to_string(&new_tags).unwrap_or_else(|_| "[]".to_string());

    conn.execute(
        "UPDATE memories
         SET scope = ?1, project_id = ?2, kind = ?3, title = ?4, content = ?5,
             entities_json = ?6, tags_json = ?7, importance = ?8, confidence = ?9,
             updated_at = ?10, fts_tokens = ?11
         WHERE id = ?12",
        rusqlite::params![
            new_scope,
            new_proj,
            new_kind,
            new_title,
            new_content,
            ents_json,
            tags_json,
            new_imp,
            new_conf,
            now,
            fts_tokens,
            memory_id,
        ],
    )
    .map_err(|e| format!("update memory failed: {}", e))?;

    let updated = read_memory_by_id(&conn, memory_id)?;
    upsert_fts(&conn, &updated, &fts_tokens);
    if markdown_path(data_dir, &old_item) != markdown_path(data_dir, &updated) {
        delete_markdown_mirror(data_dir, &old_item);
    }
    write_markdown_mirror(data_dir, &updated);
    Ok(updated)
}

pub fn invalidate_memory(data_dir: &Path, memory_id: &str) -> Result<Value, String> {
    let _guard = db_write_lock().lock().unwrap_or_else(|e| e.into_inner());
    let conn = init_and_migrate_memory_db(data_dir)?;
    let _ = read_memory_by_id(&conn, memory_id)?;
    let now = now_iso_utc();
    conn.execute(
        "UPDATE memories SET valid_until = ?1, updated_at = ?1 WHERE id = ?2",
        rusqlite::params![now, memory_id],
    )
    .map_err(|e| format!("invalidate memory failed: {}", e))?;
    let updated = read_memory_by_id(&conn, memory_id)?;
    write_markdown_mirror(data_dir, &updated);
    Ok(updated)
}

pub fn restore_memory(data_dir: &Path, memory_id: &str) -> Result<Value, String> {
    let _guard = db_write_lock().lock().unwrap_or_else(|e| e.into_inner());
    let conn = init_and_migrate_memory_db(data_dir)?;
    let _ = read_memory_by_id(&conn, memory_id)?;
    let now = now_iso_utc();
    conn.execute(
        "UPDATE memories SET valid_until = NULL, superseded_by = NULL, updated_at = ?1 WHERE id = ?2",
        rusqlite::params![now, memory_id],
    )
    .map_err(|e| format!("restore memory failed: {}", e))?;
    let updated = read_memory_by_id(&conn, memory_id)?;
    write_markdown_mirror(data_dir, &updated);
    Ok(updated)
}

pub fn delete_memory_checked(data_dir: &Path, memory_id: &str) -> Result<bool, String> {
    let db_path = data_dir.join("runs").join("memory.db");
    if !db_path.is_file() {
        return Ok(false);
    }
    let _guard = db_write_lock().lock().unwrap_or_else(|e| e.into_inner());
    let conn = init_and_migrate_memory_db(data_dir)?;
    let existing = read_memory_by_id(&conn, memory_id).ok();
    let Some(item) = existing else {
        return Ok(false);
    };
    conn.execute("DELETE FROM memories WHERE id = ?1", [memory_id])
        .map_err(|e| format!("delete memory failed: {}", e))?;
    let _ = conn.execute("DELETE FROM memories_fts WHERE id = ?1", [memory_id]);
    delete_markdown_mirror(data_dir, &item);
    Ok(true)
}

pub fn list_memories(
    data_dir: &Path,
    scope: Option<&str>,
    project_id: Option<&str>,
    kind: Option<&str>,
    include_invalidated: bool,
    limit: usize,
) -> Result<Value, String> {
    let db_path = data_dir.join("runs").join("memory.db");
    if !db_path.is_file() {
        return Ok(json!({
            "memories": [],
            "stats": {
                "total": 0,
                "active": 0,
                "invalidated": 0,
                "by_scope": {},
                "by_kind": {},
                "memory_dir": norm_slash(&data_dir.join("memory")),
            },
            "_engine": "rust-native",
        }));
    }
    let conn = open_readonly_db(&db_path)?;
    let mut clauses: Vec<String> = Vec::new();
    let mut params: Vec<String> = Vec::new();
    if !include_invalidated {
        clauses.push("valid_until IS NULL".to_string());
    }
    if let Some(sc) = scope.map(str::trim).filter(|s| MEMORY_SCOPES.contains(s)) {
        params.push(sc.to_string());
        clauses.push(format!("scope = ?{}", params.len()));
    }
    if let Some(pid) = project_id.map(str::trim).filter(|s| !s.is_empty()) {
        params.push(pid.to_string());
        clauses.push(format!("(project_id = ?{} OR scope = 'global')", params.len()));
    }
    if let Some(kd) = kind.map(str::trim).filter(|s| MEMORY_KINDS.contains(s)) {
        params.push(kd.to_string());
        clauses.push(format!("kind = ?{}", params.len()));
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    let lim = limit.clamp(1, 500);
    let sql = format!(
        "SELECT id, scope, project_id, kind, title, content, entities_json, tags_json,
                confidence, importance, source_session_id, valid_from, valid_until, superseded_by,
                access_count, last_accessed_at, created_at, updated_at
         FROM memories {} ORDER BY (valid_until IS NOT NULL) ASC, importance DESC, updated_at DESC LIMIT {}",
        where_sql, lim
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("prepare memories failed: {}", e))?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(params.iter()), row_to_value)
        .map_err(|e| format!("query memories failed: {}", e))?;
    let memories: Vec<Value> = rows.flatten().collect();
    let stats = stats_from_conn(data_dir, &conn);
    Ok(json!({
        "memories": memories,
        "stats": stats,
        "_engine": "rust-native",
    }))
}

pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f64 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    let mut dot = 0.0f64;
    let mut na = 0.0f64;
    let mut nb = 0.0f64;
    for (x, y) in a.iter().zip(b.iter()) {
        let xf = *x as f64;
        let yf = *y as f64;
        dot += xf * yf;
        na += xf * xf;
        nb += yf * yf;
    }
    let denom = na.sqrt() * nb.sqrt();
    if denom <= 1e-12 {
        0.0
    } else {
        (dot / denom).clamp(-1.0, 1.0)
    }
}

fn parse_embedding_vec(raw: &str) -> Option<Vec<f32>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || !trimmed.starts_with('[') {
        return None;
    }
    serde_json::from_str::<Vec<f32>>(trimmed)
        .ok()
        .filter(|v| !v.is_empty())
}

pub fn set_memory_embedding(data_dir: &Path, memory_id: &str, embedding: &[f32]) -> Result<(), String> {
    if embedding.is_empty() {
        return Ok(());
    }
    let emb_json = serde_json::to_string(embedding).map_err(|e| e.to_string())?;
    let _guard = db_write_lock().lock().unwrap_or_else(|e| e.into_inner());
    let conn = init_and_migrate_memory_db(data_dir)?;
    conn.execute(
        "UPDATE memories SET embedding_json = ?1 WHERE id = ?2",
        rusqlite::params![emb_json, memory_id],
    )
    .map_err(|e| format!("save memory embedding failed: {}", e))?;
    Ok(())
}

/// Optional Local-First embedding call (Ollama `/api/embeddings` or OpenAI-compatible `/v1/embeddings`).
/// Strictly disabled by default; degrades gracefully to `None` if unconfigured or unreachable.
pub async fn compute_local_embedding(data_dir: &Path, text: &str) -> Option<Vec<f32>> {
    let cfg = crate::settings::load_memory_embedding_config(data_dir);
    if !cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false) {
        return None;
    }
    let endpoint = cfg.get("endpoint").and_then(|v| v.as_str()).unwrap_or("").trim();
    let model = cfg.get("model").and_then(|v| v.as_str()).unwrap_or("").trim();
    if endpoint.is_empty() || model.is_empty() || text.trim().is_empty() {
        return None;
    }
    // Enforce Local-First loopback boundary for privacy
    let ep_low = endpoint.to_ascii_lowercase();
    if !(ep_low.starts_with("http://127.0.0.1")
        || ep_low.starts_with("http://localhost")
        || ep_low.starts_with("http://[::1]"))
    {
        return None;
    }
    let timeout_ms = cfg.get("timeout_ms").and_then(|v| v.as_u64()).unwrap_or(1500);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms))
        .build()
        .ok()?;
    let clipped = truncate_chars(text.trim(), 2000);
    let is_openai_style = ep_low.contains("/v1/embeddings");
    let body = if is_openai_style {
        json!({ "model": model, "input": clipped })
    } else {
        json!({ "model": model, "prompt": clipped })
    };
    let resp = client.post(endpoint).json(&body).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let val: Value = resp.json().await.ok()?;
    let arr = val
        .get("embedding")
        .and_then(|v| v.as_array())
        .or_else(|| {
            val.get("data")
                .and_then(|d| d.as_array())
                .and_then(|a| a.first())
                .and_then(|f| f.get("embedding"))
                .and_then(|v| v.as_array())
        })?;
    let vec: Vec<f32> = arr.iter().filter_map(|x| x.as_f64().map(|f| f as f32)).collect();
    if vec.is_empty() {
        None
    } else {
        Some(vec)
    }
}

/// Async hybrid search wrapper: fetches local query embedding if enabled, then invokes RRF fusion.
pub async fn search_memories_hybrid(
    data_dir: &Path,
    mut input: MemorySearchInput,
) -> Result<Vec<Value>, String> {
    if input.query_embedding.is_none() && !input.query.trim().is_empty() {
        input.query_embedding = compute_local_embedding(data_dir, &input.query).await;
    }
    search_memories(data_dir, &input)
}

/// Backfills missing embeddings for active memories when local embedding endpoint is enabled.
pub async fn backfill_memory_embeddings(data_dir: &Path, limit: usize) -> usize {
    let cfg = crate::settings::load_memory_embedding_config(data_dir);
    if !cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false) {
        return 0;
    }
    let pending: Vec<(String, String)> = {
        let _g = db_write_lock().lock().unwrap_or_else(|e| e.into_inner());
        match init_and_migrate_memory_db(data_dir) {
            Ok(conn) => conn
                .prepare(
                    "SELECT id, title || '\n' || content FROM memories
                     WHERE valid_until IS NULL AND (embedding_json IS NULL OR embedding_json = '')
                     ORDER BY updated_at DESC LIMIT ?1",
                )
                .ok()
                .and_then(|mut st| {
                    st.query_map([limit.clamp(1, 100) as i64], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })
                    .ok()
                    .map(|it| it.flatten().collect())
                })
                .unwrap_or_default(),
            Err(_) => Vec::new(),
        }
    };
    let mut filled = 0usize;
    for (id, blob) in pending {
        if let Some(vec) = compute_local_embedding(data_dir, &blob).await {
            if set_memory_embedding(data_dir, &id, &vec).is_ok() {
                filled += 1;
            }
        } else {
            break;
        }
    }
    filled
}

pub fn search_memories(data_dir: &Path, input: &MemorySearchInput) -> Result<Vec<Value>, String> {
    let q = input.query.trim();
    if q.is_empty() {
        let listed = list_memories(
            data_dir,
            input.scope.as_deref(),
            input.project_id.as_deref(),
            input.kind.as_deref(),
            input.include_invalidated,
            input.top_k,
        )?;
        return Ok(listed["memories"].as_array().cloned().unwrap_or_default());
    }

    let db_path = data_dir.join("runs").join("memory.db");
    if !db_path.is_file() {
        return Ok(Vec::new());
    }

    // Ensure FTS5 index exists & is backfilled before querying.
    let conn = {
        let _guard = db_write_lock().lock().unwrap_or_else(|e| e.into_inner());
        init_and_migrate_memory_db(data_dir)?
    };

    let q_tok_str = tokenize_for_fts(q);
    let q_tokens: Vec<&str> = q_tok_str.split_whitespace().collect();
    let q_token_set: HashSet<&str> = q_tokens.iter().copied().collect();
    let q_entities: HashSet<String> = extract_entities(q, 12)
        .into_iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();
    let q_lower = q.to_ascii_lowercase();
    let now_unix = unix_now_f64();

    let mut fts_scores: std::collections::HashMap<String, f64> = std::collections::HashMap::new();
    let mut fts_ranked_ids: Vec<String> = Vec::new();
    if !q_tokens.is_empty() {
        let safe_terms: Vec<String> = q_tokens
            .iter()
            .take(16)
            .map(|t| format!("\"{}\"", t.replace('"', "")))
            .collect();
        let fts_q = safe_terms.join(" OR ");
        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, bm25(memories_fts) AS score FROM memories_fts WHERE memories_fts MATCH ?1 ORDER BY score ASC LIMIT 120",
        ) {
            if let Ok(iter) = stmt.query_map([&fts_q], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?))
            }) {
                for (id, raw_score) in iter.flatten() {
                    let score = if raw_score > 0.0 {
                        1.0 / (1.0 + ((-raw_score * 0.1 + 1.0).max(0.0)))
                    } else {
                        (raw_score.abs() / 8.0 + 0.25).min(1.0)
                    };
                    fts_ranked_ids.push(id.clone());
                    fts_scores.insert(id, score);
                }
            }
        }
    }

    let mut clauses: Vec<String> = Vec::new();
    let mut params: Vec<String> = Vec::new();
    if !input.include_invalidated {
        clauses.push("valid_until IS NULL".to_string());
    }
    if let Some(sc) = input.scope.as_deref().filter(|s| MEMORY_SCOPES.contains(s)) {
        params.push(sc.to_string());
        clauses.push(format!("scope = ?{}", params.len()));
    }
    if let Some(kd) = input.kind.as_deref().filter(|s| MEMORY_KINDS.contains(s)) {
        params.push(kd.to_string());
        clauses.push(format!("kind = ?{}", params.len()));
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };

    // Candidate union: ALWAYS include all FTS5 hits (so older critical decisions/lessons
    // beyond row 200 are NEVER silently truncated) PLUS top recent rows.
    let mut rows: Vec<(Value, String, String)> = Vec::new();
    let mut seen_row_ids: HashSet<String> = HashSet::new();

    if !fts_ranked_ids.is_empty() {
        let mut fts_clauses = clauses.clone();
        let mut fts_params = params.clone();
        let placeholders: Vec<String> = fts_ranked_ids
            .iter()
            .map(|id| {
                fts_params.push(id.clone());
                format!("?{}", fts_params.len())
            })
            .collect();
        fts_clauses.push(format!("id IN ({})", placeholders.join(", ")));
        let fts_sql = format!(
            "SELECT id, scope, project_id, kind, title, content, entities_json, tags_json,
                    confidence, importance, source_session_id, valid_from, valid_until, superseded_by,
                    access_count, last_accessed_at, created_at, updated_at, fts_tokens, embedding_json
             FROM memories WHERE {}",
            fts_clauses.join(" AND ")
        );
        if let Ok(mut stmt) = conn.prepare(&fts_sql) {
            if let Ok(iter) = stmt.query_map(rusqlite::params_from_iter(fts_params.iter()), |row| {
                let val = row_to_value(row)?;
                let fts_toks: String = row.get(18).unwrap_or_default();
                let emb_raw: String = row.get(19).unwrap_or_default();
                Ok((val, fts_toks, emb_raw))
            }) {
                for (val, toks, emb) in iter.flatten() {
                    if let Some(id) = val.get("id").and_then(|v| v.as_str()) {
                        if seen_row_ids.insert(id.to_string()) {
                            rows.push((val, toks, emb));
                        }
                    }
                }
            }
        }
    }

    let recent_limit = if input.query_embedding.is_some() { 500 } else { 200 };
    let sql = format!(
        "SELECT id, scope, project_id, kind, title, content, entities_json, tags_json,
                confidence, importance, source_session_id, valid_from, valid_until, superseded_by,
                access_count, last_accessed_at, created_at, updated_at, fts_tokens, embedding_json
         FROM memories {} ORDER BY updated_at DESC LIMIT {}",
        where_sql, recent_limit
    );

    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("prepare search failed: {}", e))?;
    if let Ok(iter) = stmt.query_map(rusqlite::params_from_iter(params.iter()), |row| {
        let val = row_to_value(row)?;
        let fts_toks: String = row.get(18).unwrap_or_default();
        let emb_raw: String = row.get(19).unwrap_or_default();
        Ok((val, fts_toks, emb_raw))
    }) {
        for (val, toks, emb) in iter.flatten() {
            if let Some(id) = val.get("id").and_then(|v| v.as_str()) {
                if seen_row_ids.insert(id.to_string()) {
                    rows.push((val, toks, emb));
                }
            }
        }
    }

    let proj_filter = input
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    // Pre-compute semantic cosine ranks when query_embedding is provided (for RRF hybrid fusion).
    let mut sem_scores: std::collections::HashMap<String, f64> = std::collections::HashMap::new();
    let mut sem_ranks: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    if let Some(ref q_vec) = input.query_embedding {
        let mut sem_list: Vec<(String, f64)> = Vec::new();
        for (item, _, emb_raw) in &rows {
            if let Some(vec) = parse_embedding_vec(emb_raw) {
                let cos = cosine_similarity(q_vec, &vec);
                if cos > 0.20 {
                    if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                        sem_list.push((id.to_string(), cos));
                    }
                }
            }
        }
        sem_list.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        for (rank_idx, (id, cos)) in sem_list.into_iter().enumerate() {
            sem_scores.insert(id.clone(), cos);
            sem_ranks.insert(id, rank_idx + 1);
        }
    }
    let fts_ranks: std::collections::HashMap<String, usize> = fts_ranked_ids
        .iter()
        .enumerate()
        .map(|(i, id)| (id.clone(), i + 1))
        .collect();

    let mut scored: Vec<(f64, Value)> = Vec::new();
    for (mut item, row_fts_toks, _) in rows {
        let scope = item["scope"].as_str().unwrap_or("global");
        let item_pid = item["project_id"].as_str().unwrap_or("");
        if let Some(pf) = proj_filter {
            if scope == "project" && !item_pid.is_empty() && item_pid != pf {
                continue;
            }
        }

        let id = item["id"].as_str().unwrap_or("");
        let title = item["title"].as_str().unwrap_or("");
        let content = item["content"].as_str().unwrap_or("");
        let haystack = format!("{} {}", title, content).to_ascii_lowercase();

        let mut lex = fts_scores.get(id).copied().unwrap_or(0.0);
        if haystack.contains(&q_lower) {
            lex = lex.max(0.85);
        }
        if !q_token_set.is_empty() {
            let item_toks: HashSet<&str> = row_fts_toks.split_whitespace().collect();
            let inter = q_token_set.intersection(&item_toks).count() as f64;
            let overlap = inter / (q_token_set.len().max(1) as f64);
            lex = lex.max(overlap * 0.9);
        }

        let mut item_ents: HashSet<String> = HashSet::new();
        for key in ["entities", "tags"] {
            if let Some(arr) = item[key].as_array() {
                for v in arr {
                    if let Some(s) = v.as_str() {
                        item_ents.insert(s.to_ascii_lowercase());
                    }
                }
            }
        }
        let ent_score = if !q_entities.is_empty() && !item_ents.is_empty() {
            let inter = q_entities.intersection(&item_ents).count() as f64;
            inter / (q_entities.len().max(1) as f64)
        } else if q_tokens.iter().any(|t| item_ents.contains(*t)) {
            0.5
        } else {
            0.0
        };

        let sem = sem_scores.get(id).copied().unwrap_or(0.0);
        if lex <= 0.01 && ent_score <= 0.01 && sem <= 0.25 {
            continue;
        }

        // Reciprocal Rank Fusion bonus when both lexical and semantic signals exist
        let rrf_norm = if input.query_embedding.is_some() {
            let r_fts = fts_ranks
                .get(id)
                .map(|r| 1.0 / (60.0 + *r as f64))
                .unwrap_or(0.0);
            let r_sem = sem_ranks
                .get(id)
                .map(|r| 1.0 / (60.0 + *r as f64))
                .unwrap_or(0.0);
            ((r_fts + r_sem) * 35.0).min(1.0)
        } else {
            0.0
        };

        let scope_boost = if proj_filter.is_some() && scope == "project" && Some(item_pid) == proj_filter {
            1.25
        } else if scope == "global" {
            1.05
        } else if scope == "episode" {
            0.9
        } else {
            1.0
        };

        let ref_ts = item["last_accessed_at"]
            .as_str()
            .or_else(|| item["updated_at"].as_str())
            .unwrap_or("");
        let age_days = parse_iso_unix(ref_ts)
            .map(|t| ((now_unix - t) / 86_400.0).max(0.0))
            .unwrap_or(0.0);
        let recency = (-0.015 * age_days).exp();
        let imp = item["importance"].as_i64().unwrap_or(3) as f64;
        let acc = item["access_count"].as_i64().unwrap_or(0) as f64;
        let imp_factor = 0.75 + 0.1 * imp;
        let access_factor = 1.0 + 0.06 * (1.0 + acc).ln();
        let valid_penalty = if item["is_active"].as_bool().unwrap_or(true) {
            1.0
        } else {
            0.35
        };

        let base_relevance = if input.query_embedding.is_some() {
            0.36 * lex + 0.34 * sem + 0.16 * ent_score + 0.14 * rrf_norm.max(recency)
        } else {
            0.58 * lex + 0.24 * ent_score + 0.18 * recency
        };
        let final_score = base_relevance * scope_boost * imp_factor * access_factor * valid_penalty;
        if let Some(obj) = item.as_object_mut() {
            obj.insert(
                "score".to_string(),
                json!((final_score * 10_000.0).round() / 10_000.0),
            );
            if sem > 0.0 {
                obj.insert(
                    "semantic_score".to_string(),
                    json!((sem * 10_000.0).round() / 10_000.0),
                );
            }
        }
        scored.push((final_score, item));
    }

    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    let k = input.top_k.clamp(1, 50);
    let results: Vec<Value> = scored.into_iter().take(k).map(|(_, it)| it).collect();

    if input.touch && !results.is_empty() {
        let _guard = db_write_lock().lock().unwrap_or_else(|e| e.into_inner());
        let now = now_iso_utc();
        for it in &results {
            if let Some(id) = it.get("id").and_then(|v| v.as_str()) {
                let _ = conn.execute(
                    "UPDATE memories SET access_count = access_count + 1, last_accessed_at = ?1 WHERE id = ?2",
                    rusqlite::params![now, id],
                );
            }
        }
    }

    Ok(results)
}

pub fn build_memory_preamble(
    data_dir: &Path,
    project_id: Option<&str>,
    query: &str,
    max_items: usize,
    max_chars: usize,
) -> String {
    let db_path = data_dir.join("runs").join("memory.db");
    if !db_path.is_file() {
        return String::new();
    }

    let mut items: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let push_unique = |items: &mut Vec<Value>, seen: &mut HashSet<String>, cand: Value| {
        if items.len() >= max_items {
            return;
        }
        if let Some(id) = cand.get("id").and_then(|v| v.as_str()).map(String::from) {
            if seen.insert(id) {
                items.push(cand);
            }
        }
    };

    for kd in ["directive", "preference"] {
        if let Ok(res) = list_memories(data_dir, Some("global"), None, Some(kd), false, 3) {
            if let Some(arr) = res["memories"].as_array() {
                for cand in arr {
                    push_unique(&mut items, &mut seen, cand.clone());
                }
            }
        }
    }

    if let Some(pid) = project_id.map(str::trim).filter(|s| !s.is_empty()) {
        for kd in ["directive", "preference"] {
            if let Ok(res) = list_memories(data_dir, Some("project"), Some(pid), Some(kd), false, 3) {
                if let Some(arr) = res["memories"].as_array() {
                    for cand in arr {
                        push_unique(&mut items, &mut seen, cand.clone());
                    }
                }
            }
        }
    }

    if !query.trim().is_empty() {
        if let Ok(matched) = search_memories(
            data_dir,
            &MemorySearchInput {
                query: query.to_string(),
                project_id: project_id.map(String::from),
                top_k: max_items.saturating_mul(2).max(8),
                touch: true,
                ..Default::default()
            },
        ) {
            for cand in matched {
                if cand["scope"].as_str() == Some("episode")
                    || cand["kind"].as_str() == Some("episode")
                {
                    continue;
                }
                push_unique(&mut items, &mut seen, cand);
            }
        }
    }
    if items.len() < max_items {
        if let Ok(res) = list_memories(data_dir, None, project_id, None, false, max_items * 2) {
            if let Some(arr) = res["memories"].as_array() {
                for cand in arr {
                    if cand["scope"].as_str() == Some("episode")
                        || cand["kind"].as_str() == Some("episode")
                    {
                        continue;
                    }
                    push_unique(&mut items, &mut seen, cand.clone());
                }
            }
        }
    }

    if items.is_empty() {
        return String::new();
    }

    let mut lines = vec![
        "【持久化记忆库（Local Memory Bank — 自动按项目与相关度注入）】".to_string(),
        "以下为已验证的长期记忆；如当前对话出现更新事实，请优先以用户最新表述为准，并可调用 `orlo_memory_save` 更新或 `orlo_memory_invalidate` 标记旧记忆失效：".to_string(),
    ];
    let mut used: usize = lines.iter().map(|s| s.chars().count()).sum();
    for it in items {
        let scope = it["scope"].as_str().unwrap_or("global");
        let pid = it["project_id"].as_str().unwrap_or("");
        let scope_tag = if scope == "project" && !pid.is_empty() {
            format!("project:{}", pid)
        } else {
            scope.to_string()
        };
        let kind = it["kind"].as_str().unwrap_or("fact");
        let title = it["title"].as_str().unwrap_or("");
        let flat = it["content"].as_str().unwrap_or("").replace('\n', " ");
        let mut entry = format!("- [{}/{}] **{}**：{}", scope_tag, kind, title, flat);
        if entry.chars().count() > 360 {
            entry = format!("{}...", truncate_chars(&entry, 357));
        }
        let len = entry.chars().count() + 1;
        if used + len > max_chars {
            break;
        }
        used += len;
        lines.push(entry);
    }
    lines.join("\n")
}

/// Builds a compact incremental memory sync block for resumed ACP sessions (`acp_resume`/`acp_load`)
/// containing active global/project memories created or updated strictly after `since_iso`.
pub fn build_incremental_memory_sync(
    data_dir: &Path,
    project_id: Option<&str>,
    since_iso: &str,
    max_items: usize,
    max_chars: usize,
) -> String {
    let since_clean = since_iso.trim();
    if since_clean.is_empty() {
        return String::new();
    }
    let db_path = data_dir.join("runs").join("memory.db");
    if !db_path.is_file() {
        return String::new();
    }
    let Ok(res) = list_memories(data_dir, None, project_id, None, false, 40) else {
        return String::new();
    };
    let Some(arr) = res["memories"].as_array() else {
        return String::new();
    };
    let since_unix = parse_iso_unix(since_clean);
    let mut fresh: Vec<&Value> = Vec::new();
    for it in arr {
        if it["scope"].as_str() == Some("episode") || it["kind"].as_str() == Some("episode") {
            continue;
        }
        let upd = it["updated_at"].as_str().unwrap_or("").trim();
        if upd.is_empty() {
            continue;
        }
        let is_newer = match (parse_iso_unix(upd), since_unix) {
            (Some(u), Some(s)) => u > s,
            _ => upd > since_clean,
        };
        if is_newer {
            fresh.push(it);
            if fresh.len() >= max_items {
                break;
            }
        }
    }
    if fresh.is_empty() {
        return String::new();
    }
    let mut lines = vec![
        "【持久化记忆库·增量同步】".to_string(),
        "以下为本会话暂停期间新增或更新的长期记忆（优先结合当前上下文参考）：".to_string(),
    ];
    let mut used: usize = lines.iter().map(|s| s.chars().count()).sum();
    for it in fresh {
        let scope = it["scope"].as_str().unwrap_or("global");
        let pid = it["project_id"].as_str().unwrap_or("");
        let scope_tag = if scope == "project" && !pid.is_empty() {
            format!("project:{}", pid)
        } else {
            scope.to_string()
        };
        let kind = it["kind"].as_str().unwrap_or("fact");
        let title = it["title"].as_str().unwrap_or("");
        let flat = it["content"].as_str().unwrap_or("").replace('\n', " ");
        let mut entry = format!("- [{}/{}] **{}**：{}", scope_tag, kind, title, flat);
        if entry.chars().count() > 320 {
            entry = format!("{}...", truncate_chars(&entry, 317));
        }
        let len = entry.chars().count() + 1;
        if used + len > max_chars {
            break;
        }
        used += len;
        lines.push(entry);
    }
    lines.join("\n")
}

pub fn extract_from_session(data_dir: &Path, session_id: &str) -> Result<Value, String> {
    let rt_path = data_dir.join("runs").join("runtime.db");
    let rt_conn = open_readonly_db(&rt_path)?;

    let session_opt: Option<(Option<String>, String)> = rt_conn
        .query_row(
            "SELECT project_id, title FROM supervisor_sessions WHERE session_id = ?1",
            [session_id],
            |r| Ok((r.get(0)?, r.get::<_, Option<String>>(1)?.unwrap_or_default())),
        )
        .optional()
        .map_err(|e| format!("query supervisor_sessions failed: {}", e))?;

    let Some((project_id, title)) = session_opt else {
        return Err(format!("Session not found: {}", session_id));
    };

    // Filter directly to conversational messages in SQL and read the latest 240 messages
    // (ascending) so long tool-heavy sessions (>500 events) never truncate at early turns.
    let mut stmt = rt_conn
        .prepare(
            "SELECT kind, payload_json FROM (
                 SELECT seq, kind, payload_json FROM supervisor_events
                 WHERE session_id = ?1
                   AND kind IN ('user_message', 'assistant_message', 'agent_message')
                 ORDER BY seq DESC LIMIT 240
             ) ORDER BY seq ASC",
        )
        .map_err(|e| format!("query session events failed: {}", e))?;
    let mut user_msgs: Vec<String> = Vec::new();
    let mut assistant_msgs: Vec<String> = Vec::new();

    if let Ok(rows) = stmt.query_map([session_id], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
    }) {
        for (kind, payload_raw) in rows.flatten() {
            let payload: Value = payload_raw
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_else(|| json!({}));
            let text = payload
                .get("text")
                .or_else(|| payload.get("content"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if text.is_empty() || is_trivial_greeting_or_ack(&text) {
                continue;
            }
            if kind == "user_message" {
                user_msgs.push(text);
            } else if kind == "assistant_message" || kind == "agent_message" {
                assistant_msgs.push(text);
            }
        }
    }

    // Preserve earliest substantive user directive/goal if the session exceeded 240 messages
    if let Some(first_goal) = crate::store::find_first_substantive_user_goal(data_dir, session_id) {
        if !is_trivial_greeting_or_ack(&first_goal)
            && !user_msgs.iter().any(|u| u == &first_goal)
        {
            user_msgs.insert(0, first_goal);
        }
    }

    let scope = if project_id
        .as_deref()
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
    {
        "project"
    } else {
        "global"
    };
    let mut created: Vec<Value> = Vec::new();

    // 1. Explicit remember/directive patterns from user messages
    for msg in &user_msgs {
        for pat in remember_patterns() {
            if let Some(caps) = pat.captures(msg) {
                let raw_fact = caps.get(1).map(|m| m.as_str()).unwrap_or("").trim();
                let fact = truncate_chars(raw_fact, 400);
                if fact.chars().count() >= 4 && !is_trivial_greeting_or_ack(&fact) {
                    let lower_msg = msg.to_ascii_lowercase();
                    let is_dir = ["不要", "禁止", "必须", "务必", "never", "always"]
                        .iter()
                        .any(|k| lower_msg.contains(k));
                    let mem_kind = if is_dir { "directive" } else { "preference" };
                    let t = truncate_chars(fact.lines().next().unwrap_or(&fact), 52);
                    if let Ok(item) = add_memory(
                        data_dir,
                        MemoryCreateInput {
                            title: t,
                            content: fact,
                            scope: Some(scope.to_string()),
                            project_id: project_id.clone(),
                            kind: Some(mem_kind.to_string()),
                            tags: Some(vec!["auto-extracted".to_string(), "explicit".to_string()]),
                            confidence: Some(0.92),
                            importance: Some(4),
                            source_session_id: Some(session_id.to_string()),
                            auto_dedupe: true,
                            ..Default::default()
                        },
                    ) {
                        created.push(item);
                    }
                }
                break;
            }
        }
    }

    // 2. Concrete decisions/conclusions from trailing assistant messages
    let tail_start = assistant_msgs.len().saturating_sub(16);
    for msg in &assistant_msgs[tail_start..] {
        for pat in decision_patterns() {
            if let Some(caps) = pat.captures(msg) {
                let raw_dec = caps.get(1).map(|m| m.as_str()).unwrap_or("").trim();
                let dec = truncate_chars(raw_dec, 420);
                if dec.chars().count() >= 8 && !is_trivial_greeting_or_ack(&dec) {
                    let t = truncate_chars(dec.lines().next().unwrap_or(&dec), 52);
                    if let Ok(item) = add_memory(
                        data_dir,
                        MemoryCreateInput {
                            title: t,
                            content: dec,
                            scope: Some(scope.to_string()),
                            project_id: project_id.clone(),
                            kind: Some("decision".to_string()),
                            tags: Some(vec!["auto-extracted".to_string(), "decision".to_string()]),
                            confidence: Some(0.8),
                            importance: Some(3),
                            source_session_id: Some(session_id.to_string()),
                            auto_dedupe: true,
                            ..Default::default()
                        },
                    ) {
                        created.push(item);
                    }
                }
                break;
            }
        }
    }

    // 3. Episodic compaction when session has >= 2 substantive user turns (or substantial Q&A)
    let has_substantial_qa = !user_msgs.is_empty()
        && assistant_msgs
            .last()
            .map(|s| s.chars().count() >= 40)
            .unwrap_or(false);
    if user_msgs.len() >= 2 || (created.is_empty() && has_substantial_qa) {
        let topics: Vec<String> = user_msgs
            .iter()
            .take(5)
            .map(|u| truncate_chars(u.lines().next().unwrap_or("").trim(), 60))
            .filter(|s| !s.is_empty() && !is_trivial_greeting_or_ack(s))
            .collect();
        let tail_answer = assistant_msgs
            .last()
            .map(|s| truncate_chars(&s.trim().replace('\n', " "), 360))
            .unwrap_or_default();
        if !topics.is_empty() || !tail_answer.is_empty() {
            let base_title = if !title.trim().is_empty() && !is_trivial_greeting_or_ack(&title) {
                title.trim().to_string()
            } else {
                topics
                    .first()
                    .cloned()
                    .unwrap_or_else(|| session_id.to_string())
            };
            let ep_title = truncate_chars(&format!("会话摘要：{}", base_title), 72);
            let date_prefix = truncate_chars(&now_iso_utc(), 10);
            let mut ep_lines = vec![
                format!("时间：{}，共 {} 轮对话。", date_prefix, user_msgs.len()),
                format!("主要讨论：{}", topics.join("；")),
            ];
            if !tail_answer.is_empty() {
                ep_lines.push(format!("最新结论：{}", tail_answer));
            }
            if let Ok(item) = add_memory(
                data_dir,
                MemoryCreateInput {
                    title: ep_title,
                    content: ep_lines.join("\n"),
                    scope: Some("episode".to_string()),
                    project_id,
                    kind: Some("episode".to_string()),
                    tags: Some(vec!["compaction".to_string(), "episode".to_string()]),
                    confidence: Some(0.85),
                    importance: Some(3),
                    source_session_id: Some(session_id.to_string()),
                    auto_dedupe: true,
                    ..Default::default()
                },
            ) {
                created.push(item);
            }
        }
    }

    Ok(json!({
        "ok": true,
        "session_id": session_id,
        "extracted_count": created.len(),
        "memories": created,
        "_engine": "rust-native",
    }))
}

// ---- R4: Active Agent-Driven Memory Extraction & Scheduled Silent Background Extraction ----

#[derive(Debug, Clone, Default, Deserialize)]
pub struct AgentExtractRequest {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub silent: bool,
    #[serde(default = "default_true")]
    pub allow_heuristic_fallback: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SilentExtractMetrics {
    pub running: bool,
    pub last_run_at: Option<f64>,
    pub last_trigger: Option<String>,
    pub sessions_scanned: usize,
    pub sessions_extracted: usize,
    pub memories_added: usize,
    pub memories_skipped: usize,
    pub total_runs: u64,
    pub last_error: Option<String>,
}

fn silent_inflight_guard() -> &'static Mutex<HashSet<String>> {
    static GUARD: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    GUARD.get_or_init(|| Mutex::new(HashSet::new()))
}

fn silent_status_file(data_dir: &Path) -> PathBuf {
    data_dir.join(".state").join("silent_extract_status.json")
}

pub fn load_silent_extract_status(data_dir: &Path) -> SilentExtractMetrics {
    let fp = silent_status_file(data_dir);
    let mut metrics = fs::read_to_string(&fp)
        .ok()
        .and_then(|s| serde_json::from_str::<SilentExtractMetrics>(&s).ok())
        .unwrap_or_default();
    let key = norm_slash(data_dir);
    metrics.running = silent_inflight_guard()
        .lock()
        .map(|g| g.contains(&key))
        .unwrap_or(false);
    metrics
}

fn save_silent_extract_status(data_dir: &Path, metrics: &SilentExtractMetrics) {
    let fp = silent_status_file(data_dir);
    if let Some(parent) = fp.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string_pretty(metrics) {
        let _ = fs::write(&fp, format!("{}\n", text));
    }
}

pub fn get_extract_cursor(data_dir: &Path, session_id: &str) -> i64 {
    let _g = db_write_lock().lock().unwrap_or_else(|e| e.into_inner());
    let Ok(conn) = init_and_migrate_memory_db(data_dir) else {
        return 0;
    };
    conn.query_row(
        "SELECT last_extracted_seq FROM memory_extract_cursors WHERE session_id = ?1",
        [session_id],
        |r| r.get::<_, i64>(0),
    )
    .optional()
    .ok()
    .flatten()
    .unwrap_or(0)
}

pub fn upsert_extract_cursor(
    data_dir: &Path,
    session_id: &str,
    last_seq: i64,
    status: &str,
    added_delta: usize,
) {
    let _g = db_write_lock().lock().unwrap_or_else(|e| e.into_inner());
    let Ok(conn) = init_and_migrate_memory_db(data_dir) else {
        return;
    };
    let now = unix_now_f64();
    let _ = conn.execute(
        "INSERT INTO memory_extract_cursors(session_id, last_extracted_seq, last_extracted_at, last_status, extracted_count)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(session_id) DO UPDATE SET
           last_extracted_seq = MAX(memory_extract_cursors.last_extracted_seq, excluded.last_extracted_seq),
           last_extracted_at = excluded.last_extracted_at,
           last_status = excluded.last_status,
           extracted_count = memory_extract_cursors.extracted_count + excluded.extracted_count",
        rusqlite::params![session_id, last_seq, now, status, added_delta as i64],
    );
}

fn sanitize_memory_source(data_dir: &Path, raw: &str) -> String {
    crate::auth::redact_auth_text(data_dir, raw)
}

pub fn parse_agent_memory_items(reply: &str) -> Vec<Value> {
    if let Ok(re) = Regex::new(r"(?s)```wf_memory_items\s*(\[.*?\])\s*```") {
        if let Some(cap) = re.captures(reply) {
            if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(cap[1].trim()) {
                return arr;
            }
        }
    }
    if let Ok(re) = Regex::new(r"(?s)```(?:json)?\s*(\[.*?\])\s*```") {
        if let Some(cap) = re.captures(reply) {
            if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(cap[1].trim()) {
                return arr;
            }
        }
    }
    let trimmed = reply.trim();
    if trimmed.starts_with('[') && trimmed.ends_with(']') {
        if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(trimmed) {
            return arr;
        }
    }
    Vec::new()
}

fn resolve_extract_provider_id(
    data_dir: &Path,
    explicit: Option<&str>,
    session_provider_id: Option<&str>,
    supervisor: &crate::supervisor::SupervisorManager,
) -> Option<String> {
    if let Some(p) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(p.to_string());
    }
    let app_cfg = crate::settings::load_app_settings(data_dir);
    if let Some(p) = app_cfg
        .get("memory_extraction")
        .and_then(|m| m.get("provider_id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(p.to_string());
    }
    if crate::auth::is_test_mode(data_dir) {
        return Some("mock-acp".to_string());
    }
    if let Some(p) = app_cfg
        .get("general")
        .and_then(|g| g.get("default_provider_id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(p.to_string());
    }
    if let Some(sp) = session_provider_id
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "mock-acp")
    {
        return Some(sp.to_string());
    }
    if let Some(dp) = supervisor
        .resolve_default_provider_id(None)
        .ok()
        .filter(|s| !s.trim().is_empty() && s != "mock-acp")
    {
        return Some(dp);
    }
    None
}

fn strip_attached_context_scaffolding(user_text: &str) -> &str {
    let trimmed = user_text.trim();
    if !trimmed.starts_with("【附加聚焦上下文】") {
        return trimmed;
    }
    let after_header = trimmed
        .strip_prefix("【附加聚焦上下文】")
        .unwrap_or(trimmed)
        .trim_start_matches(['\r', '\n']);
    let mut byte_idx = 0usize;
    for line in after_header.split_inclusive('\n') {
        let lt = line.trim();
        if lt.starts_with("- ") {
            byte_idx += line.len();
            continue;
        }
        if lt.is_empty() {
            byte_idx += line.len();
            break;
        }
        break;
    }
    after_header[byte_idx..].trim()
}

fn build_tail_focused_excerpt(lines: &[String], max_chars: usize) -> String {
    if lines.is_empty() {
        return String::new();
    }
    let joined = lines.join("\n");
    if joined.chars().count() <= max_chars {
        return joined;
    }
    // Preserve the initial context line + as many trailing recent turns as fit within budget
    let first = &lines[0];
    let first_len = first.chars().count();
    let mut kept_tail: Vec<&str> = Vec::new();
    let mut used = if lines.len() > 1 { first_len + 24 } else { 0 };
    for line in lines.iter().skip(1).rev() {
        let len = line.chars().count() + 1;
        if used + len > max_chars && !kept_tail.is_empty() {
            break;
        }
        used += len;
        kept_tail.push(line.as_str());
    }
    kept_tail.reverse();
    if kept_tail.is_empty() {
        return truncate_chars(first, max_chars);
    }
    let mut out = String::new();
    out.push_str(first);
    if kept_tail.len() + 1 < lines.len() {
        out.push_str("\n... [省略中间较早对话] ...\n");
    } else {
        out.push('\n');
    }
    out.push_str(&kept_tail.join("\n"));
    truncate_chars(&out, max_chars)
}

/// Active Agent-driven memory extraction (`WF_MEMORY_EXTRACT_V1` + `PrivacyGate` + FTS5 + dedupe).
pub async fn extract_with_agent(
    data_dir: &Path,
    supervisor: &crate::supervisor::SupervisorManager,
    req: AgentExtractRequest,
) -> Result<Value, String> {
    let mut resolved_project_id = req
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let mut sess_provider_id: Option<String> = None;
    let mut max_seq: i64 = 0;
    let mut source_lines: Vec<String> = Vec::new();
    let session_id_clean = req
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if let Some(ref sid) = session_id_clean {
        let rt_path = data_dir.join("runs").join("runtime.db");
        let rt_conn = open_readonly_db(&rt_path)?;
        let session_opt: Option<(Option<String>, String, Option<String>)> = rt_conn
            .query_row(
                "SELECT project_id, title, provider_id FROM supervisor_sessions WHERE session_id = ?1",
                [sid.as_str()],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                        r.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| format!("query supervisor_sessions failed: {}", e))?;
        let Some((sess_proj, _title, sess_pid)) = session_opt else {
            return Err(format!("Session not found: {}", sid));
        };
        if resolved_project_id.is_none() {
            resolved_project_id = sess_proj;
        }
        sess_provider_id = sess_pid;
        let cursor_seq = if req.silent {
            get_extract_cursor(data_dir, sid)
        } else {
            0
        };
        let query_sql = if req.silent {
            "SELECT seq, kind, payload_json FROM supervisor_events
             WHERE session_id = ?1 AND seq > ?2
               AND kind IN ('user_message', 'assistant_message', 'agent_message')
             ORDER BY seq ASC LIMIT 80"
        } else {
            "SELECT seq, kind, payload_json FROM (
                 SELECT seq, kind, payload_json FROM supervisor_events
                 WHERE session_id = ?1 AND seq > ?2
                   AND kind IN ('user_message', 'assistant_message', 'agent_message')
                 ORDER BY seq DESC LIMIT 100
             ) ORDER BY seq ASC"
        };
        let mut stmt = rt_conn
            .prepare(query_sql)
            .map_err(|e| format!("query session events failed: {}", e))?;
        if let Ok(rows) = stmt.query_map(rusqlite::params![sid.as_str(), cursor_seq], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        }) {
            for (seq, kind, payload_raw) in rows.flatten() {
                if seq > max_seq {
                    max_seq = seq;
                }
                let payload: Value = payload_raw
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .unwrap_or_else(|| json!({}));
                let raw_msg_text = payload
                    .get("text")
                    .or_else(|| payload.get("content"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let text = if kind == "user_message" {
                    strip_attached_context_scaffolding(raw_msg_text)
                } else {
                    raw_msg_text
                };
                if text.is_empty() || is_trivial_greeting_or_ack(text) {
                    continue;
                }
                let role_tag = if kind == "user_message" { "USER" } else { "ASSISTANT" };
                let safe_snippet = sanitize_memory_source(data_dir, &truncate_chars(text, 500));
                source_lines.push(format!("{}: {}", role_tag, safe_snippet));
            }
        };
        if !req.silent {
            if let Some(first_goal) = crate::store::find_first_substantive_user_goal(data_dir, sid)
            {
                let safe_goal = format!(
                    "USER: {}",
                    sanitize_memory_source(data_dir, &truncate_chars(&first_goal, 500))
                );
                if !source_lines.iter().any(|l| l == &safe_goal) {
                    source_lines.insert(0, safe_goal);
                }
            }
        }
    }

    if let Some(raw_text) = req.text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        for line in raw_text.lines().take(80) {
            let trimmed = line.trim();
            if !trimmed.is_empty() && !is_trivial_greeting_or_ack(trimmed) {
                source_lines.push(sanitize_memory_source(data_dir, &truncate_chars(trimmed, 500)));
            }
        }
    }

    if source_lines.is_empty() {
        if req.silent {
            if let Some(ref sid) = session_id_clean {
                if max_seq > 0 {
                    upsert_extract_cursor(data_dir, sid, max_seq, "ok", 0);
                }
            }
            return Ok(json!({
                "ok": true,
                "extraction_mode": "skipped_trivial",
                "provider_id": "",
                "session_id": session_id_clean,
                "added": 0,
                "skipped": 0,
                "extracted_count": 0,
                "items": [],
                "memories": [],
                "fallback_used": false,
                "_engine": "rust-native",
            }));
        }
        return Err("No conversation messages or text available for memory extraction".to_string());
    }

    // Keep source compact for one-shot Agent prompt, preserving initial goal + most recent turns
    let excerpt = build_tail_focused_excerpt(&source_lines, 5200);
    let default_scope = req
        .scope
        .as_deref()
        .filter(|s| MEMORY_SCOPES.contains(s))
        .unwrap_or_else(|| {
            if resolved_project_id.is_some() {
                "project"
            } else {
                "global"
            }
        });

    let prompt = format!(
        "WF_MEMORY_EXTRACT_V1\n\
你是一个严谨的工程记忆提炼助手。请阅读下面的脱敏对话/文本片段，提取值得跨会话长期保留的用户偏好、技术事实、架构决策、踩坑教训或行为指令。\n\
严格要求：\n\
1. 仅输出一个 ```wf_memory_items JSON 数组代码块，不要编造原文不存在的信息，不要包含密钥或个人隐私。\n\
2. 每个元素包含字段：title, content, scope (global|project|agent|episode), kind (preference|fact|decision|lesson|directive|episode), tags (字符串数组), importance (1-5 或 0.0-1.0), confidence (0.0-1.0)。\n\
3. 严禁提取寒暄（如“你好”“继续”“收到”等无信息量客套）或一次性临时过程状态；若无高价值长期记忆可提取，输出 []。\n\n\
SOURCE_TEXT:\n{}",
        excerpt
    );

    let resolved_provider = resolve_extract_provider_id(
        data_dir,
        req.provider_id.as_deref(),
        sess_provider_id.as_deref(),
        supervisor,
    );
    let allow_mock_provider =
        crate::auth::is_test_mode(data_dir) || req.provider_id.as_deref() == Some("mock-acp");
    let effective_provider = resolved_provider.filter(|p| p != "mock-acp" || allow_mock_provider);

    let mut items_out: Vec<Value> = Vec::new();
    let mut added: usize = 0;
    let mut skipped: usize = 0;
    let mut fallback_used = false;
    let provider_id = effective_provider.clone().unwrap_or_default();
    let mut extraction_mode = if provider_id == "mock-acp" {
        "agent_mock".to_string()
    } else if provider_id.is_empty() {
        "heuristic_fallback".to_string()
    } else {
        "agent".to_string()
    };

    let agent_reply = match effective_provider {
        Some(ref pid) => {
            supervisor
                .run_one_shot_acp_prompt(Some(pid), &prompt, data_dir, 45)
                .await
        }
        None => Err(crate::supervisor::SupervisorError::bad_request(
            "No real ACP provider configured for memory extraction",
        )),
    };

    match agent_reply {
        Ok(reply_text) => {
            let parsed = parse_agent_memory_items(&reply_text);
            for raw_item in parsed.into_iter().take(12) {
                let raw_content = raw_item
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                if raw_content.chars().count() < 4 || is_trivial_greeting_or_ack(raw_content) {
                    continue;
                }
                let clean_content = sanitize_memory_source(data_dir, raw_content);
                if is_trivial_greeting_or_ack(&clean_content) {
                    continue;
                }
                let raw_title = raw_item
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let clean_title = sanitize_memory_source(data_dir, raw_title);
                let item_scope = raw_item
                    .get("scope")
                    .and_then(|v| v.as_str())
                    .filter(|s| MEMORY_SCOPES.contains(s))
                    .unwrap_or(default_scope);
                let item_kind = raw_item
                    .get("kind")
                    .and_then(|v| v.as_str())
                    .filter(|s| MEMORY_KINDS.contains(s))
                    .unwrap_or("fact");
                let mut tags: Vec<String> = raw_item
                    .get("tags")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(str::trim).filter(|s| !s.is_empty()))
                            .map(String::from)
                            .collect()
                    })
                    .unwrap_or_default();
                if !tags.iter().any(|t| t == "agent-extracted") {
                    tags.push("agent-extracted".to_string());
                }
                if req.silent && !tags.iter().any(|t| t == "silent-extract") {
                    tags.push("silent-extract".to_string());
                }
                let importance = raw_item
                    .get("importance")
                    .and_then(|v| v.as_f64())
                    .map(|f| {
                        if f <= 1.0 && f > 0.0 {
                            (f * 5.0).round() as i64
                        } else {
                            f.round() as i64
                        }
                    })
                    .unwrap_or(4)
                    .clamp(1, 5);
                let confidence = raw_item
                    .get("confidence")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.88)
                    .clamp(0.1, 1.0);

                if let Ok(saved) = add_memory(
                    data_dir,
                    MemoryCreateInput {
                        title: clean_title,
                        content: clean_content,
                        scope: Some(item_scope.to_string()),
                        project_id: resolved_project_id.clone(),
                        kind: Some(item_kind.to_string()),
                        tags: Some(tags),
                        confidence: Some(confidence),
                        importance: Some(importance),
                        source_session_id: session_id_clean.clone(),
                        auto_dedupe: true,
                        ..Default::default()
                    },
                ) {
                    if saved.get("deduped").and_then(|v| v.as_bool()).unwrap_or(false) {
                        skipped += 1;
                    } else {
                        added += 1;
                    }
                    items_out.push(saved);
                }
            }
        }
        Err(err) => {
            if req.allow_heuristic_fallback {
                if let Some(ref sid) = session_id_clean {
                    if let Ok(heur) = extract_from_session(data_dir, sid) {
                        fallback_used = true;
                        extraction_mode = "heuristic_fallback".to_string();
                        if let Some(arr) = heur.get("memories").and_then(|v| v.as_array()) {
                            for m in arr {
                                if m.get("deduped").and_then(|v| v.as_bool()).unwrap_or(false) {
                                    skipped += 1;
                                } else {
                                    added += 1;
                                }
                                items_out.push(m.clone());
                            }
                        }
                    } else {
                        return Err(format!("Agent extraction failed: {}", err.message));
                    }
                } else {
                    return Err(format!("Agent extraction failed: {}", err.message));
                }
            } else {
                return Err(format!("Agent extraction failed: {}", err.message));
            }
        }
    }

    if let Some(ref sid) = session_id_clean {
        if max_seq > 0 {
            upsert_extract_cursor(data_dir, sid, max_seq, "ok", added);
        }
    }

    Ok(json!({
        "ok": true,
        "extraction_mode": extraction_mode,
        "provider_id": provider_id,
        "session_id": session_id_clean,
        "added": added,
        "skipped": skipped,
        "extracted_count": added,
        "items": items_out,
        "memories": items_out,
        "fallback_used": fallback_used,
        "_engine": "rust-native",
    }))
}

/// Returns true when local wall-clock time has reached or passed `daily_time` (`HH:MM`)
/// today and no extraction run has already occurred during/after today's scheduled window.
pub fn should_run_daily_extract(
    now_unix: i64,
    local_offset_secs: i64,
    daily_time: &str,
    last_run_at: Option<f64>,
) -> bool {
    let (target_h, target_m) = crate::settings::parse_daily_time_hm(daily_time);
    let (ly, lmon, ldom, lhour, lmin, _, _) =
        crate::settings::utc_ymdhms_weekday_from_unix_secs(now_unix + local_offset_secs);
    if (lhour, lmin) < (target_h, target_m) {
        return false;
    }
    if let Some(last_ts) = last_run_at {
        if last_ts.is_finite() && last_ts > 0.0 {
            let (ry, rmon, rdom, rhour, rmin, _, _) =
                crate::settings::utc_ymdhms_weekday_from_unix_secs(
                    (last_ts as i64) + local_offset_secs,
                );
            if (ry, rmon, rdom) == (ly, lmon, ldom) && (rhour, rmin) >= (target_h, target_m) {
                return false;
            }
        }
    }
    true
}

/// Runs one non-intrusive silent background extraction tick over idle thread sessions.
/// Skips actively running/connecting/pending-permission sessions and enforces `idle_after_sec`
/// cooldown on `READY` / `IDLE` threads while tracking per-session cursors.
pub async fn run_silent_extraction_tick(
    data_dir: &Path,
    supervisor: &crate::supervisor::SupervisorManager,
    trigger: &str,
    force: bool,
    target_session_id: Option<&str>,
) -> Value {
    let config = crate::settings::load_memory_extraction_config(data_dir);
    let silent_enabled = config
        .get("silent_enabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let idle_after_sec = config
        .get("idle_after_sec")
        .and_then(|v| v.as_i64())
        .unwrap_or(180)
        .max(0) as f64;
    let min_new_events = config
        .get("min_new_events")
        .and_then(|v| v.as_i64())
        .unwrap_or(2)
        .max(1);
    let mode = config
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("agent")
        .to_string();
    let cfg_provider = config
        .get("provider_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if !force && !silent_enabled {
        let status = load_silent_extract_status(data_dir);
        return json!({
            "ok": true,
            "skipped_reason": "disabled",
            "added_count": 0,
            "sessions_scanned": 0,
            "sessions_extracted": 0,
            "config": config,
            "status": status,
        });
    }

    let dir_key = norm_slash(data_dir);
    {
        let mut guard = silent_inflight_guard()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.contains(&dir_key) {
            let status = load_silent_extract_status(data_dir);
            return json!({
                "ok": true,
                "skipped_reason": "in_flight",
                "added_count": 0,
                "sessions_scanned": 0,
                "sessions_extracted": 0,
                "config": config,
                "status": status,
            });
        }
        guard.insert(dir_key.clone());
    }

    struct InFlightDrop(String);
    impl Drop for InFlightDrop {
        fn drop(&mut self) {
            if let Ok(mut g) = silent_inflight_guard().lock() {
                g.remove(&self.0);
            }
        }
    }
    let _drop_guard = InFlightDrop(dir_key);

    let now = unix_now_f64();
    let rt_path = data_dir.join("runs").join("runtime.db");
    let mut metrics = load_silent_extract_status(data_dir);
    metrics.running = true;

    let raw_candidates: Vec<(String, Option<String>, String, String, i64)> = if rt_path.is_file() {
        match open_readonly_db(&rt_path) {
            Ok(rt_conn) => {
                let mut rows_out = Vec::new();
                if let Ok(mut stmt) = rt_conn.prepare(
                    "SELECT session_id, project_id, status, updated_at
                     FROM supervisor_sessions
                     WHERE COALESCE(scope_kind, 'thread') = 'thread'
                     ORDER BY updated_at DESC
                     LIMIT 60",
                ) {
                    if let Ok(iter) = stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Option<String>>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                        ))
                    }) {
                        for (sid, proj_id, status, updated_at) in iter.flatten() {
                            if let Some(target) = target_session_id.map(str::trim).filter(|s| !s.is_empty()) {
                                if sid != target {
                                    continue;
                                }
                            }
                            let upper = status.to_ascii_uppercase();
                            // Never contend with active turns, booting sessions, or pending approvals
                            if matches!(
                                upper.as_str(),
                                "RUNNING" | "CONNECTING" | "WAITING_PERMISSION"
                            ) {
                                continue;
                            }
                            if !force && matches!(upper.as_str(), "READY" | "IDLE") {
                                if let Some(upd_ts) = parse_iso_unix(&updated_at) {
                                    if now - upd_ts < idle_after_sec {
                                        continue;
                                    }
                                }
                            }
                            let cursor = get_extract_cursor(data_dir, &sid);
                            let (new_cnt, max_seq): (i64, i64) = rt_conn
                                .query_row(
                                    "SELECT COUNT(*), COALESCE(MAX(seq), 0)
                                     FROM supervisor_events
                                     WHERE session_id = ?1
                                       AND seq > ?2
                                       AND kind IN ('user_message', 'assistant_message', 'agent_message')",
                                    rusqlite::params![sid.as_str(), cursor],
                                    |r| Ok((r.get(0)?, r.get(1)?)),
                                )
                                .unwrap_or((0, 0));
                            if new_cnt >= min_new_events && max_seq > cursor {
                                rows_out.push((sid, proj_id, upper, updated_at, max_seq));
                            }
                        }
                    }
                }
                rows_out
            }
            Err(_) => Vec::new(),
        }
    } else {
        Vec::new()
    };

    let mut candidates: Vec<(String, Option<String>, i64)> = Vec::new();
    for (sid, proj_id, upper, _updated_at, max_seq) in raw_candidates {
        if supervisor.is_session_turn_active(&sid).await {
            continue;
        }
        if !force && matches!(upper.as_str(), "READY" | "IDLE") {
            if let Some(live_idle) = supervisor.session_idle_elapsed_sec(&sid).await {
                if live_idle < idle_after_sec {
                    continue;
                }
            }
        }
        candidates.push((sid, proj_id, max_seq));
    }

    let sessions_scanned = candidates.len();
    let mut sessions_extracted = 0usize;
    let mut memories_added = 0usize;
    let mut memories_skipped = 0usize;
    let mut last_error: Option<String> = None;

    for (sid, proj_id, max_seq) in candidates.into_iter().take(3) {
        if mode == "heuristic" {
            match extract_from_session(data_dir, &sid) {
                Ok(res) => {
                    let added = res
                        .get("memories")
                        .and_then(|v| v.as_array())
                        .map(|a| {
                            a.iter()
                                .filter(|m| !m.get("deduped").and_then(|v| v.as_bool()).unwrap_or(false))
                                .count()
                        })
                        .unwrap_or(0);
                    let total = res
                        .get("memories")
                        .and_then(|v| v.as_array())
                        .map(|a| a.len())
                        .unwrap_or(0);
                    upsert_extract_cursor(data_dir, &sid, max_seq, "ok", added);
                    sessions_extracted += 1;
                    memories_added += added;
                    memories_skipped += total.saturating_sub(added);
                }
                Err(e) => {
                    last_error = Some(e);
                }
            }
        } else {
            match extract_with_agent(
                data_dir,
                supervisor,
                AgentExtractRequest {
                    session_id: Some(sid.clone()),
                    text: None,
                    project_id: proj_id,
                    provider_id: cfg_provider.clone(),
                    scope: None,
                    silent: true,
                    allow_heuristic_fallback: true,
                },
            )
            .await
            {
                Ok(res) => {
                    let added = res.get("added").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                    let skipped = res.get("skipped").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                    upsert_extract_cursor(data_dir, &sid, max_seq, "ok", added);
                    sessions_extracted += 1;
                    memories_added += added;
                    memories_skipped += skipped;
                }
                Err(e) => {
                    last_error = Some(e);
                }
            }
        }
    }

    metrics.running = false;
    metrics.last_run_at = Some(now);
    metrics.last_trigger = Some(trigger.to_string());
    metrics.sessions_scanned = sessions_scanned;
    metrics.sessions_extracted = sessions_extracted;
    metrics.memories_added = memories_added;
    metrics.memories_skipped = memories_skipped;
    metrics.total_runs = metrics.total_runs.saturating_add(1);
    metrics.last_error = last_error;
    save_silent_extract_status(data_dir, &metrics);

    let auto_consolidate = config
        .get("auto_consolidate")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let consolidation = if auto_consolidate && memories_added > 0 {
        consolidate_memories(data_dir, None).ok()
    } else {
        None
    };
    let _ = backfill_memory_embeddings(data_dir, 16).await;

    json!({
        "ok": true,
        "added_count": memories_added,
        "skipped_count": memories_skipped,
        "sessions_scanned": sessions_scanned,
        "sessions_extracted": sessions_extracted,
        "last_run_at": now,
        "consolidation": consolidation,
        "config": config,
        "status": metrics,
    })
}

fn has_supersede_or_contradiction_cue(text: &str) -> bool {
    let low = text.to_ascii_lowercase();
    const CUES: &[&str] = &[
        "改为", "改用", "不再", "废弃", "替代", "替换", "弃用", "切换为", "统一改为",
        "禁止", "不要再", "instead of", "replace", "deprecated", "no longer", "switch to", "override",
    ];
    CUES.iter().any(|c| low.contains(c))
}

/// Consolidates active memories within each `(scope, project_id, kind)` bucket:
/// detects near-duplicates (Jaccard >= 0.72 or embedding cosine >= 0.88) and subject-level
/// contradictions (shared subject entities + superseding cue), bi-temporally marking older
/// entries with `valid_until` and `superseded_by` while keeping full audit history.
pub fn consolidate_memories(data_dir: &Path, project_id: Option<&str>) -> Result<Value, String> {
    let _guard = db_write_lock().lock().unwrap_or_else(|e| e.into_inner());
    let conn = init_and_migrate_memory_db(data_dir)?;

    let mut clauses = vec!["valid_until IS NULL".to_string()];
    let mut params: Vec<String> = Vec::new();
    if let Some(pid) = project_id.map(str::trim).filter(|s| !s.is_empty()) {
        params.push(pid.to_string());
        clauses.push(format!("project_id = ?{}", params.len()));
    }
    let sql = format!(
        "SELECT id, scope, project_id, kind, title, content, entities_json, tags_json,
                confidence, importance, source_session_id, valid_from, valid_until, superseded_by,
                access_count, last_accessed_at, created_at, updated_at, embedding_json
         FROM memories WHERE {} ORDER BY updated_at DESC, rowid DESC LIMIT 500",
        clauses.join(" AND ")
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("prepare consolidate failed: {}", e))?;
    let records: Vec<(Value, Option<Vec<f32>>)> = stmt
        .query_map(rusqlite::params_from_iter(params.iter()), |row| {
            let v = row_to_value(row)?;
            let emb_raw: String = row.get(18).unwrap_or_default();
            Ok((v, parse_embedding_vec(&emb_raw)))
        })
        .map_err(|e| format!("query consolidate failed: {}", e))?
        .flatten()
        .collect();

    let scanned = records.len();
    let mut retired: HashSet<String> = HashSet::new();
    let mut superseded_pairs: Vec<Value> = Vec::new();
    let now = now_iso_utc();

    for i in 0..records.len() {
        let (ref newer, ref newer_emb) = records[i];
        let new_id = newer["id"].as_str().unwrap_or("");
        if new_id.is_empty() || retired.contains(new_id) {
            continue;
        }
        let new_scope = newer["scope"].as_str().unwrap_or("global");
        let new_pid = newer["project_id"].as_str().unwrap_or("");
        let new_kind = newer["kind"].as_str().unwrap_or("fact");
        let new_title = newer["title"].as_str().unwrap_or("");
        let new_content = newer["content"].as_str().unwrap_or("");
        let new_blob = format!("{} {}", new_title, new_content);
        let new_ents: HashSet<String> = newer["entities"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(|s| s.to_ascii_lowercase()))
                    .collect()
            })
            .unwrap_or_default();
        let new_has_cue = has_supersede_or_contradiction_cue(&new_blob);

        for j in (i + 1)..records.len() {
            let (ref older, ref older_emb) = records[j];
            let old_id = older["id"].as_str().unwrap_or("");
            if old_id.is_empty() || retired.contains(old_id) {
                continue;
            }
            if older["scope"].as_str().unwrap_or("global") != new_scope
                || older["project_id"].as_str().unwrap_or("") != new_pid
                || older["kind"].as_str().unwrap_or("fact") != new_kind
            {
                continue;
            }
            let old_title = older["title"].as_str().unwrap_or("");
            let old_content = older["content"].as_str().unwrap_or("");
            let old_blob = format!("{} {}", old_title, old_content);

            let sim = jaccard_similarity(&new_blob, &old_blob);
            let title_sim = jaccard_similarity(new_title, old_title);
            let emb_sim = match (newer_emb.as_ref(), older_emb.as_ref()) {
                (Some(a), Some(b)) => cosine_similarity(a, b),
                _ => 0.0,
            };
            let old_ents: HashSet<String> = older["entities"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(|s| s.to_ascii_lowercase()))
                        .collect()
                })
                .unwrap_or_default();
            let shared_ents = new_ents.intersection(&old_ents).count();

            let reason = if sim >= 0.72 || emb_sim >= 0.88 {
                Some("near_duplicate")
            } else if new_has_cue && (title_sim >= 0.50 || (shared_ents >= 2 && sim >= 0.22)) {
                Some("contradiction_superseded")
            } else {
                None
            };

            if let Some(reason_tag) = reason {
                if conn
                    .execute(
                        "UPDATE memories SET valid_until = ?1, superseded_by = ?2, updated_at = ?1
                         WHERE id = ?3 AND valid_until IS NULL",
                        rusqlite::params![now, new_id, old_id],
                    )
                    .is_ok()
                {
                    retired.insert(old_id.to_string());
                    if let Ok(updated_old) = read_memory_by_id(&conn, old_id) {
                        write_markdown_mirror(data_dir, &updated_old);
                    }
                    superseded_pairs.push(json!({
                        "older_id": old_id,
                        "newer_id": new_id,
                        "reason": reason_tag,
                        "older_title": old_title,
                        "newer_title": new_title,
                    }));
                }
            }
        }
    }

    Ok(json!({
        "ok": true,
        "scanned": scanned,
        "consolidated_count": superseded_pairs.len(),
        "superseded_pairs": superseded_pairs,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fts5_cjk_search_dedupe_privacy_mirror_and_legacy_migration() {
        let dir = std::env::temp_dir().join(format!("ade_mem_fts_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::write(
            dir.join("registry").join("privacy.json"),
            json!({ "enabled": true, "redact_keywords": ["SECRET_CHIP"] }).to_string(),
        )
        .unwrap();

        // 1. Legacy memory.db WITHOUT fts_tokens column & user_version == 0
        let db_path = dir.join("runs").join("memory.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE memories (
                     id TEXT PRIMARY KEY, scope TEXT NOT NULL DEFAULT 'global',
                     project_id TEXT, kind TEXT NOT NULL DEFAULT 'fact',
                     title TEXT NOT NULL, content TEXT NOT NULL,
                     entities_json TEXT NOT NULL DEFAULT '[]',
                     tags_json TEXT NOT NULL DEFAULT '[]',
                     confidence REAL NOT NULL DEFAULT 0.85,
                     importance INTEGER NOT NULL DEFAULT 3,
                     source_session_id TEXT, valid_from TEXT NOT NULL,
                     valid_until TEXT, superseded_by TEXT,
                     access_count INTEGER NOT NULL DEFAULT 0,
                     last_accessed_at TEXT, created_at TEXT NOT NULL,
                     updated_at TEXT NOT NULL
                 );
                 INSERT INTO memories (id, scope, kind, title, content, valid_from, created_at, updated_at)
                 VALUES ('mem_legacy', 'global', 'fact', '旧版SPI规则', '串口波特率默认115200', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');",
            )
            .unwrap();
        }

        // Verify migration backfills FTS5 and keeps user_version == 0
        let hits = search_memories(
            &dir,
            &MemorySearchInput {
                query: "波特率".to_string(),
                top_k: 10,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["id"], "mem_legacy");
        let conn = open_readonly_db(&db_path).unwrap();
        let uv: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(uv, 0);
        drop(conn);

        // 2. Add memory with Privacy Gate + Markdown mirror + auto-dedupe
        let m1 = add_memory(
            &dir,
            MemoryCreateInput {
                title: "SPI 分频 SECRET_CHIP".to_string(),
                content: "调试 SPI_CLK 时钟分频必须先确认分频系数为偶数".to_string(),
                scope: Some("project".to_string()),
                project_id: Some("proj-a".to_string()),
                kind: Some("directive".to_string()),
                tags: Some(vec!["spi".to_string()]),
                importance: Some(5),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!m1["title"].as_str().unwrap().contains("SECRET_CHIP"));
        assert!(markdown_path(&dir, &m1).is_file());

        let m_dup = add_memory(
            &dir,
            MemoryCreateInput {
                title: "SPI 分频 SECRET_CHIP".to_string(),
                content: "调试 SPI_CLK 时钟分频必须先确认分频系数为偶数".to_string(),
                scope: Some("project".to_string()),
                project_id: Some("proj-a".to_string()),
                kind: Some("directive".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(m_dup["id"], m1["id"]);
        assert_eq!(m_dup["deduped"], true);

        let stats = memory_stats(&dir).unwrap();
        assert_eq!(stats["total"], 2);
        assert_eq!(stats["active"], 2);

        let _ = invalidate_memory(&dir, m1["id"].as_str().unwrap()).unwrap();
        let md_txt = fs::read_to_string(markdown_path(&dir, &m1)).unwrap();
        assert!(md_txt.contains("status: invalidated"));

        let cjk_hits = search_memories(
            &dir,
            &MemorySearchInput {
                query: "时钟分频".to_string(),
                project_id: Some("proj-a".to_string()),
                include_invalidated: true,
                top_k: 5,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(cjk_hits.iter().any(|h| h["id"] == m1["id"]));

        assert!(delete_memory_checked(&dir, m1["id"].as_str().unwrap()).unwrap());
        assert!(!markdown_path(&dir, &m1).exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn extract_from_session_distills_directive_decision_and_episode() {
        let dir = std::env::temp_dir().join(format!("ade_mem_ext_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();
        let mut sess = crate::store::SupervisorSessionRow {
            session_id: "thr_ext1".to_string(),
            run_id: None,
            step_id: None,
            scope_kind: "thread".to_string(),
            title: "时钟排查".to_string(),
            project_id: Some("proj-x".to_string()),
            cwd: None,
            worktree_path: None,
            provider_id: "mock-acp".to_string(),
            acp_session_id: None,
            status: "READY".to_string(),
            permission_policy: "ask_all".to_string(),
            supervision_mode: "dev".to_string(),
            agent_info: json!({}),
            config_options: json!([]),
            usage: json!({}),
            error: None,
            created_at: now_iso_utc(),
            updated_at: now_iso_utc(),
            closed_at: None,
        };
        crate::store::save_supervisor_session(&dir, &mut sess).unwrap();
        crate::store::append_supervisor_event(
            &dir,
            "thr_ext1",
            None,
            None,
            "user_message",
            &json!({ "text": "请记住以后统一使用 115200 波特率排查串口" }),
        )
        .unwrap();
        crate::store::append_supervisor_event(
            &dir,
            "thr_ext1",
            None,
            None,
            "assistant_message",
            &json!({ "text": "最终决定：统一采用外部晶振分频方案并保留 115200 波特率默认值。" }),
        )
        .unwrap();
        crate::store::append_supervisor_event(
            &dir,
            "thr_ext1",
            None,
            None,
            "user_message",
            &json!({ "text": "好的，把结论沉淀一下" }),
        )
        .unwrap();

        let ext = extract_from_session(&dir, "thr_ext1").unwrap();
        assert_eq!(ext["ok"], true);
        let mems = ext["memories"].as_array().unwrap();
        assert!(mems.iter().any(|m| m["kind"] == "preference" || m["kind"] == "directive"));
        assert!(mems.iter().any(|m| m["kind"] == "decision"));
        assert!(mems.iter().any(|m| m["kind"] == "episode"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn agent_extract_and_silent_tick_redact_dedupe_and_track_cursor() {
        let dir = std::env::temp_dir().join(format!("ade_mem_r4_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::write(dir.join(".orlo-test-mode"), "1\n").unwrap();

        let (tx, _) = tokio::sync::broadcast::channel(32);
        let sup = crate::supervisor::SupervisorManager::new(dir.clone(), tx);

        // 1. Active Agent extract from text with fake sk-... secret -> redacted + deduped on repeat
        let r1 = extract_with_agent(
            &dir,
            &sup,
            AgentExtractRequest {
                text: Some("记住我的偏好：代码风格采用 Rust 零拷贝，不要泄露 sk-secret1234567890abcdef".to_string()),
                provider_id: Some("mock-acp".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(r1["ok"], true);
        assert_eq!(r1["extraction_mode"], "agent_mock");
        assert!(r1["added"].as_u64().unwrap() >= 1);
        let first_content = r1["items"][0]["content"].as_str().unwrap();
        assert!(!first_content.contains("sk-secret1234567890abcdef"), "got: {}", first_content);

        // Repeat call deduplicates cleanly
        let r2 = extract_with_agent(
            &dir,
            &sup,
            AgentExtractRequest {
                text: Some("记住我的偏好：代码风格采用 Rust 零拷贝，不要泄露 sk-secret1234567890abcdef".to_string()),
                provider_id: Some("mock-acp".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(r2["added"].as_u64().unwrap(), 0);
        assert!(r2["skipped"].as_u64().unwrap() >= 1);

        // 2. Silent tick: create 1 RUNNING session (must be skipped) and 1 IDLE session (must be extracted once)
        let mut s_run = crate::store::SupervisorSessionRow {
            session_id: "sess_running_r4".to_string(),
            run_id: None,
            step_id: None,
            scope_kind: "thread".to_string(),
            title: "Running Session".to_string(),
            project_id: Some("proj_demo".to_string()),
            cwd: None,
            worktree_path: None,
            provider_id: "mock-acp".to_string(),
            acp_session_id: None,
            status: "RUNNING".to_string(),
            permission_policy: "auto_safe_all".to_string(),
            supervision_mode: "dev".to_string(),
            agent_info: json!({}),
            config_options: json!([]),
            usage: json!({}),
            error: None,
            created_at: now_iso_utc(),
            updated_at: now_iso_utc(),
            closed_at: None,
        };
        crate::store::save_supervisor_session(&dir, &mut s_run).unwrap();
        crate::store::append_supervisor_event(&dir, "sess_running_r4", None, None, "user_message", &json!({ "text": "正在运行中的讨论偏好设置" })).unwrap();
        crate::store::append_supervisor_event(&dir, "sess_running_r4", None, None, "assistant_message", &json!({ "text": "收到运行中的任务指令" })).unwrap();

        let mut s_idle = crate::store::SupervisorSessionRow {
            session_id: "sess_idle_r4".to_string(),
            run_id: None,
            step_id: None,
            scope_kind: "thread".to_string(),
            title: "Idle Session".to_string(),
            project_id: Some("proj_demo".to_string()),
            cwd: None,
            worktree_path: None,
            provider_id: "mock-acp".to_string(),
            acp_session_id: None,
            status: "IDLE".to_string(),
            permission_policy: "auto_safe_all".to_string(),
            supervision_mode: "dev".to_string(),
            agent_info: json!({}),
            config_options: json!([]),
            usage: json!({}),
            error: None,
            created_at: now_iso_utc(),
            updated_at: now_iso_utc(),
            closed_at: None,
        };
        crate::store::save_supervisor_session(&dir, &mut s_idle).unwrap();
        crate::store::append_supervisor_event(&dir, "sess_idle_r4", None, None, "user_message", &json!({ "text": "决定采用纯 Rust SQLite WAL 方案处理所有本地状态" })).unwrap();
        crate::store::append_supervisor_event(&dir, "sess_idle_r4", None, None, "assistant_message", &json!({ "text": "已确认决定采用纯 Rust SQLite WAL 架构并记录到设计文档中" })).unwrap();

        let tick1 = run_silent_extraction_tick(&dir, &sup, "manual", true, None).await;
        assert_eq!(tick1["ok"], true);
        assert_eq!(tick1["sessions_scanned"], 1);
        assert_eq!(tick1["sessions_extracted"], 1);
        assert!(tick1["added_count"].as_u64().unwrap() >= 1);
        assert!(get_extract_cursor(&dir, "sess_idle_r4") > 0);
        assert_eq!(get_extract_cursor(&dir, "sess_running_r4"), 0);

        // Second tick immediately after -> cursor prevents re-extracting already-processed events
        let tick2 = run_silent_extraction_tick(&dir, &sup, "manual", true, None).await;
        assert_eq!(tick2["sessions_scanned"], 0);
        assert_eq!(tick2["added_count"], 0);

        sup.shutdown_all_blocking();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn silent_tick_extracts_idle_ready_sessions_and_skips_fresh_ready() {
        let dir = std::env::temp_dir().join(format!("ade_mem_ready_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::write(dir.join(".orlo-test-mode"), "1\n").unwrap();

        let (tx, _) = tokio::sync::broadcast::channel(16);
        let sup = crate::supervisor::SupervisorManager::new(dir.clone(), tx);

        // Old READY session (updated 1 hour ago) MUST be scanned when force=false
        let mut s_old_ready = crate::store::SupervisorSessionRow {
            session_id: "sess_ready_old".to_string(),
            run_id: None,
            step_id: None,
            scope_kind: "thread".to_string(),
            title: "Long PCB Design Session".to_string(),
            project_id: Some("proj_hw".to_string()),
            cwd: None,
            worktree_path: None,
            provider_id: "mock-acp".to_string(),
            acp_session_id: None,
            status: "READY".to_string(),
            permission_policy: "auto_safe_all".to_string(),
            supervision_mode: "dev".to_string(),
            agent_info: json!({}),
            config_options: json!([]),
            usage: json!({}),
            error: None,
            created_at: "2020-01-01T00:00:00Z".to_string(),
            updated_at: "2020-01-01T00:00:00Z".to_string(),
            closed_at: None,
        };
        crate::store::save_supervisor_session(&dir, &mut s_old_ready).unwrap();
        // Force updated_at back to an old timestamp in SQLite (save_supervisor_session refreshes updated_at)
        {
            let conn = rusqlite::Connection::open(dir.join("runs").join("runtime.db")).unwrap();
            conn.execute(
                "UPDATE supervisor_sessions SET updated_at = '2020-01-01T00:00:00Z' WHERE session_id = 'sess_ready_old'",
                [],
            )
            .unwrap();
        }
        crate::store::append_supervisor_event(&dir, "sess_ready_old", None, None, "user_message", &json!({ "text": "记住：四层板 L2 必须保留完整无切割地平面" })).unwrap();
        crate::store::append_supervisor_event(&dir, "sess_ready_old", None, None, "assistant_message", &json!({ "text": "已确认：保留 L2 作为 100% 完整 GND 参考面并完成布线验证。" })).unwrap();

        // Fresh READY session (just updated now) MUST be skipped by idle_after_sec when force=false
        let mut s_fresh_ready = s_old_ready.clone();
        s_fresh_ready.session_id = "sess_ready_fresh".to_string();
        s_fresh_ready.updated_at = now_iso_utc();
        crate::store::save_supervisor_session(&dir, &mut s_fresh_ready).unwrap();
        crate::store::append_supervisor_event(&dir, "sess_ready_fresh", None, None, "user_message", &json!({ "text": "记住：新会话正在交互中暂不要提取" })).unwrap();
        crate::store::append_supervisor_event(&dir, "sess_ready_fresh", None, None, "assistant_message", &json!({ "text": "明白，当前仍在交互中。" })).unwrap();

        let tick = run_silent_extraction_tick(&dir, &sup, "scheduler", false, None).await;
        assert_eq!(tick["ok"], true);
        assert_eq!(tick["sessions_scanned"], 1);
        assert_eq!(tick["sessions_extracted"], 1);
        assert!(get_extract_cursor(&dir, "sess_ready_old") > 0);
        assert_eq!(get_extract_cursor(&dir, "sess_ready_fresh"), 0);

        sup.shutdown_all_blocking();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn long_session_with_700_tool_events_extracts_trailing_directives_and_filters_greetings() {
        let dir = std::env::temp_dir().join(format!("ade_mem_long_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();

        let mut sess = crate::store::SupervisorSessionRow {
            session_id: "thr_long_700".to_string(),
            run_id: None,
            step_id: None,
            scope_kind: "thread".to_string(),
            title: "长会话工具密集测试".to_string(),
            project_id: Some("proj_long".to_string()),
            cwd: None,
            worktree_path: None,
            provider_id: "mock-acp".to_string(),
            acp_session_id: None,
            status: "READY".to_string(),
            permission_policy: "auto_safe_all".to_string(),
            supervision_mode: "dev".to_string(),
            agent_info: json!({}),
            config_options: json!([]),
            usage: json!({}),
            error: None,
            created_at: now_iso_utc(),
            updated_at: now_iso_utc(),
            closed_at: None,
        };
        crate::store::save_supervisor_session(&dir, &mut sess).unwrap();
        crate::store::append_supervisor_event(&dir, "thr_long_700", None, None, "user_message", &json!({ "text": "你好" })).unwrap();
        crate::store::append_supervisor_event(&dir, "thr_long_700", None, None, "assistant_message", &json!({ "text": "你好！有什么可以帮你的吗？" })).unwrap();
        for i in 0..650 {
            crate::store::append_supervisor_event(
                &dir,
                "thr_long_700",
                None,
                None,
                "tool_call",
                &json!({ "tool_call_id": format!("tc_{}", i), "title": "read_file", "status": "completed" }),
            )
            .unwrap();
        }
        crate::store::append_supervisor_event(&dir, "thr_long_700", None, None, "user_message", &json!({ "text": "记住：所有串口日志解析默认使用 UTF-8 并保留时间戳" })).unwrap();
        crate::store::append_supervisor_event(&dir, "thr_long_700", None, None, "assistant_message", &json!({ "text": "核心原因：长会话超过 500 条工具事件后旧查询被截断；最终方案：SQL 直接过滤消息类型并取最新窗口。" })).unwrap();

        let ext = extract_from_session(&dir, "thr_long_700").unwrap();
        let mems = ext["memories"].as_array().unwrap();
        assert!(mems.iter().any(|m| m["content"].as_str().unwrap_or("").contains("UTF-8")));
        assert!(mems.iter().any(|m| m["kind"] == "decision"));
        assert!(!mems.iter().any(|m| m["content"].as_str().unwrap_or("").contains("有什么可以帮你")));

        // Verify incremental sync picks up newly added memories strictly after an earlier timestamp
        let sync_block = build_incremental_memory_sync(&dir, Some("proj_long"), "2020-01-01T00:00:00Z", 6, 1600);
        assert!(sync_block.contains("持久化记忆库·增量同步"));
        assert!(sync_block.contains("UTF-8"));
        let empty_sync = build_incremental_memory_sync(&dir, Some("proj_long"), "2099-01-01T00:00:00Z", 6, 1600);
        assert!(empty_sync.is_empty());

        assert!(is_trivial_greeting_or_ack("USER: 你好"));
        assert!(is_trivial_greeting_or_ack("ASSISTANT: 你好！有什么可以帮你的吗？"));
        assert!(!is_trivial_greeting_or_ack("记住：始终使用 Rust 纯原生引擎"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn daily_schedule_runs_once_after_target_local_time() {
        // UTC+8 (28800s): 2026-12-23 00:00:00 UTC == 2026-12-23 08:00:00 local
        let offset = 8 * 3600;
        let base_local_midnight_utc: i64 = 1797955200; // 2026-12-23 00:00:00+08:00 in UTC
        let at_2159 = base_local_midnight_utc + 21 * 3600 + 59 * 60;
        let at_2200 = base_local_midnight_utc + 22 * 3600;
        let at_2215 = base_local_midnight_utc + 22 * 3600 + 15 * 60;
        let at_1000 = base_local_midnight_utc + 10 * 3600;
        let next_day_2200 = at_2200 + 86_400;

        // Before 22:00 local -> must not run
        assert!(!should_run_daily_extract(at_2159, offset, "22:00", None));
        // At 22:00 local with no prior run -> runs
        assert!(should_run_daily_extract(at_2200, offset, "22:00", None));
        // If only a manual scan happened earlier at 10:00 -> still runs at 22:00
        assert!(should_run_daily_extract(
            at_2200,
            offset,
            "22:00",
            Some(at_1000 as f64)
        ));
        // After 22:00 run completed -> does not re-run at 22:15
        assert!(!should_run_daily_extract(
            at_2215,
            offset,
            "22:00",
            Some(at_2200 as f64)
        ));
        // Next day at 22:00 -> runs again
        assert!(should_run_daily_extract(
            next_day_2200,
            offset,
            "22:00",
            Some(at_2200 as f64)
        ));
    }

    #[test]
    fn fts5_recall_survives_beyond_200_memories_and_supports_hybrid_rrf_and_consolidation() {
        let dir = std::env::temp_dir().join(format!("ade_mem_200_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();

        // Insert target memory first (will become the oldest record)
        let oldest = add_memory(
            &dir,
            MemoryCreateInput {
                title: "关键早期架构决策".to_string(),
                content: "芯片时钟树校准参数 KALIB_OMEGA_991 必须保持为 48MHz".to_string(),
                scope: Some("project".to_string()),
                project_id: Some("proj_big".to_string()),
                kind: Some("decision".to_string()),
                auto_dedupe: false,
                ..Default::default()
            },
        )
        .unwrap();
        let oldest_id = oldest["id"].as_str().unwrap().to_string();

        // Insert 215 newer filler memories so oldest sits past row 200
        for idx in 0..215 {
            let _ = add_memory(
                &dir,
                MemoryCreateInput {
                    title: format!("日常记录 #{}", idx),
                    content: format!("普通流水日志条目编号 FILLER_ITEM_{}", idx),
                    scope: Some("global".to_string()),
                    kind: Some("fact".to_string()),
                    auto_dedupe: false,
                    ..Default::default()
                },
            )
            .unwrap();
        }

        // Oldest record past LIMIT 200 MUST still be recalled via FTS5 candidate union!
        let hits = search_memories(
            &dir,
            &MemorySearchInput {
                query: "KALIB_OMEGA_991".to_string(),
                project_id: Some("proj_big".to_string()),
                top_k: 5,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(
            hits.iter().any(|h| h["id"] == oldest_id),
            "Expected oldest FTS5 match beyond LIMIT 200 to be recalled, got: {:?}",
            hits
        );

        // Hybrid RRF semantic recall: match via embedding even with zero lexical overlap
        let sem_target = add_memory(
            &dir,
            MemoryCreateInput {
                title: "UART 通信稳定性".to_string(),
                content: "串口波特率漂移会导致帧尾校验失败".to_string(),
                scope: Some("project".to_string()),
                project_id: Some("proj_big".to_string()),
                kind: Some("lesson".to_string()),
                auto_dedupe: false,
                ..Default::default()
            },
        )
        .unwrap();
        let sem_id = sem_target["id"].as_str().unwrap().to_string();
        set_memory_embedding(&dir, &sem_id, &[0.9, 0.4, 0.1, 0.0]).unwrap();
        let sem_hits = search_memories(
            &dir,
            &MemorySearchInput {
                query: "completely different english tokens xyz".to_string(),
                project_id: Some("proj_big".to_string()),
                top_k: 5,
                query_embedding: Some(vec![0.89, 0.41, 0.12, 0.0]),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(sem_hits.first().and_then(|h| h["id"].as_str()), Some(sem_id.as_str()));

        // Consolidation: conflicting newer directive supersedes older one bi-temporally
        let old_dir = add_memory(
            &dir,
            MemoryCreateInput {
                title: "串口默认波特率规则".to_string(),
                content: "UART_CLK 调试串口默认波特率统一设为 9600".to_string(),
                scope: Some("project".to_string()),
                project_id: Some("proj_cons".to_string()),
                kind: Some("directive".to_string()),
                auto_dedupe: false,
                ..Default::default()
            },
        )
        .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(15));
        let new_dir = add_memory(
            &dir,
            MemoryCreateInput {
                title: "串口默认波特率规则".to_string(),
                content: "UART_CLK 调试串口默认波特率统一改为 115200，不再使用 9600".to_string(),
                scope: Some("project".to_string()),
                project_id: Some("proj_cons".to_string()),
                kind: Some("directive".to_string()),
                auto_dedupe: false,
                ..Default::default()
            },
        )
        .unwrap();
        let cons = consolidate_memories(&dir, Some("proj_cons")).unwrap();
        assert_eq!(cons["consolidated_count"].as_u64(), Some(1));
        assert_eq!(cons["superseded_pairs"][0]["older_id"], old_dir["id"]);
        assert_eq!(cons["superseded_pairs"][0]["newer_id"], new_dir["id"]);

        let active = list_memories(&dir, Some("project"), Some("proj_cons"), None, false, 10).unwrap();
        let active_arr = active["memories"].as_array().unwrap();
        assert_eq!(active_arr.len(), 1);
        assert_eq!(active_arr[0]["id"], new_dir["id"]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn build_memory_preamble_and_incremental_sync_exclude_ephemeral_episodes() {
        let dir = std::env::temp_dir().join(format!("ade_mem_no_ep_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();
        let _durable = add_memory(
            &dir,
            MemoryCreateInput {
                title: "长期架构规范".to_string(),
                content: "所有跨会话配置必须保持向后兼容 DURABLE_RULE_99".to_string(),
                scope: Some("project".to_string()),
                project_id: Some("proj_iso".to_string()),
                kind: Some("decision".to_string()),
                auto_dedupe: false,
                ..Default::default()
            },
        )
        .unwrap();
        let _ep = add_memory(
            &dir,
            MemoryCreateInput {
                title: "临时会话快照".to_string(),
                content: "会话 A 的未完成临时排查 EPHEMERAL_EPISODE_LEAK_77".to_string(),
                scope: Some("episode".to_string()),
                project_id: Some("proj_iso".to_string()),
                kind: Some("episode".to_string()),
                auto_dedupe: false,
                ..Default::default()
            },
        )
        .unwrap();

        let preamble = build_memory_preamble(
            &dir,
            Some("proj_iso"),
            "EPHEMERAL_EPISODE_LEAK_77 DURABLE_RULE_99",
            8,
            2200,
        );
        assert!(
            preamble.contains("DURABLE_RULE_99"),
            "durable project decision must appear in preamble: {}",
            preamble
        );
        assert!(
            !preamble.contains("EPHEMERAL_EPISODE_LEAK_77"),
            "ephemeral episode must never bleed into other sessions' preamble: {}",
            preamble
        );

        let inc = build_incremental_memory_sync(&dir, Some("proj_iso"), "2000-01-01T00:00:00Z", 8, 2200);
        assert!(inc.contains("DURABLE_RULE_99"));
        assert!(
            !inc.contains("EPHEMERAL_EPISODE_LEAK_77"),
            "incremental memory sync must exclude episode records: {}",
            inc
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn strip_attached_context_scaffolding_excludes_mention_wrapper_and_legacy_root_macro_expands() {
        let wrapped = "【附加聚焦上下文】\n- 引用历史会话: `thr_8d8b14a5b3` (记住校验代号)\n- 引用文件: `src/main.rs`\n\n请结合引用的会话，告诉我里面记住的校验代号是什么？";
        assert_eq!(
            strip_attached_context_scaffolding(wrapped),
            "请结合引用的会话，告诉我里面记住的校验代号是什么？"
        );
        let only_ctx = "【附加聚焦上下文】\n- 引用历史会话: `thr_8d8b14a5b3` (记住校验代号)\n";
        assert_eq!(strip_attached_context_scaffolding(only_ctx), "");
        assert_eq!(
            strip_attached_context_scaffolding("普通用户输入保持不变"),
            "普通用户输入保持不变"
        );

        let dir = std::env::temp_dir().join(format!("ade_macro_exp_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let resolved = crate::git::expand_path("${WORKFLOW_ROOT}", &dir);
        assert!(resolved.is_dir(), "legacy ${{WORKFLOW_ROOT}} must resolve to root_dir");
        let _ = fs::remove_dir_all(&dir);
    }
}
