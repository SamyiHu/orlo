//! Local SKILL.md discovery, safe content loading, and Skill-to-Graph IR v2.0 importer.
//!
//! 100% parity with `runtime/skills_discovery.py` and `runtime/ir/skill_importer.py`.

use crate::copilot::StudioCopilotManager;
use crate::ir::{
    validate_graph_for_dir, EdgeKind, GraphEdge, GraphIR, GraphNode, GraphUI, IrError, NodeKind,
    PortDef, PortType, RiskLevel, WorkspacePolicy,
};
use crate::paths::{norm_slash, user_home_dir};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

const SKILLS_CACHE_TTL: Duration = Duration::from_secs(60);

struct CachedSkillsEntry {
    fingerprint: String,
    cached_at: Instant,
    skills: Vec<Value>,
}

fn skills_cache() -> &'static Mutex<HashMap<PathBuf, CachedSkillsEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedSkillsEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn invalidate_skills_cache() {
    if let Ok(mut guard) = skills_cache().lock() {
        guard.clear();
    }
}

fn skills_roots_fingerprint(roots: &[PathBuf]) -> String {
    let mut parts = Vec::with_capacity(roots.len());
    for root in roots {
        match fs::metadata(root) {
            Ok(m) => {
                let mt = m
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                parts.push(format!("{}", mt));
            }
            Err(_) => parts.push("-".to_string()),
        }
    }
    parts.join("|")
}

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".venv",
    "venv",
    ".git",
    "__pycache__",
    "dist",
    "target",
    "build",
    ".next",
    ".cache",
];

fn parse_frontmatter(text: &str) -> (String, String) {
    if !text.starts_with("---") {
        return (String::new(), String::new());
    }
    let rest = &text[3..];
    let Some(end_idx) = rest.find("---") else {
        return (String::new(), String::new());
    };
    let fm = &rest[..end_idx];

    let mut name = String::new();
    let mut desc = String::new();

    let name_re = Regex::new(r#"(?m)^\s*name\s*:\s*['"]?(.+?)['"]?\s*$"#).expect("fm name re");
    if let Some(caps) = name_re.captures(fm) {
        name = caps[1].trim().to_string();
    }

    let lines: Vec<&str> = fm.lines().collect();
    let desc_re = Regex::new(r"^\s*description\s*:\s*(.*)$").expect("fm desc re");
    for (i, line) in lines.iter().enumerate() {
        if let Some(caps) = desc_re.captures(line) {
            let raw_val = caps[1].trim();
            if raw_val.is_empty() || matches!(raw_val, ">" | ">-" | ">+" | "|" | "|-" | "|+") {
                let mut buf = Vec::new();
                for nxt in lines.iter().skip(i + 1) {
                    if nxt.trim().is_empty() {
                        continue;
                    }
                    if nxt.starts_with(' ') || nxt.starts_with('\t') {
                        buf.push(nxt.trim());
                    } else {
                        break;
                    }
                }
                desc = buf.join(" ");
            } else {
                desc = raw_val.trim_matches(|c| c == '\'' || c == '"').to_string();
            }
            break;
        }
    }
    (name, desc)
}

fn scan_subfiles(base_dir: &Path, entry: &Path, limit: usize, max_depth: usize) -> Vec<String> {
    let mut results = Vec::new();
    fn walk(
        cur: &Path,
        entry: &Path,
        depth: usize,
        limit: usize,
        max_depth: usize,
        out: &mut Vec<String>,
    ) {
        if out.len() >= limit {
            return;
        }
        let Ok(rd) = fs::read_dir(cur) else {
            return;
        };
        let mut children: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
        children.sort_by_key(|p| {
            p.file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string()
        });
        let mut subdirs = Vec::new();
        for p in children {
            let fname = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if p.is_dir() {
                if depth < max_depth && !fname.starts_with('.') && !SKIP_DIRS.contains(&fname) {
                    subdirs.push(p);
                }
            } else if p.is_file() {
                if let Ok(rel) = p.strip_prefix(entry) {
                    out.push(norm_slash(rel));
                    if out.len() >= limit {
                        return;
                    }
                }
            }
        }
        for d in subdirs {
            walk(&d, entry, depth + 1, limit, max_depth, out);
            if out.len() >= limit {
                return;
            }
        }
    }
    walk(base_dir, entry, 0, limit, max_depth, &mut results);
    results
}

pub fn estimate_text_tokens(text: &str) -> usize {
    let mut ascii_chars = 0usize;
    let mut non_ascii_chars = 0usize;
    for ch in text.chars() {
        if ch.is_ascii() {
            ascii_chars += 1;
        } else {
            non_ascii_chars += 1;
        }
    }
    let est = (ascii_chars + 3) / 4 + (non_ascii_chars * 2 + 2) / 3;
    est.max(usize::from(!text.trim().is_empty()))
}

fn scan_single_skill_entry(
    source_tag: &str,
    scope: &str,
    entry: &Path,
    found: &mut HashMap<String, Value>,
) {
    if !entry.is_dir() {
        return;
    }
    let mut skill_file = entry.join("SKILL.md");
    if !skill_file.is_file() {
        skill_file = entry.join("skill.md");
    }
    if !skill_file.is_file() {
        return;
    }
    let Ok(text) = fs::read_to_string(&skill_file) else {
        return;
    };
    let (fm_name, fm_desc) = parse_frontmatter(&text);
    let dir_name = entry
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    let skill_name = if fm_name.is_empty() {
        dir_name.clone()
    } else {
        fm_name
    };
    if found.contains_key(&skill_name) {
        return;
    }
    let refs_dir = entry.join("references");
    let refs = if refs_dir.is_dir() {
        scan_subfiles(&refs_dir, entry, 25, 3)
    } else {
        Vec::new()
    };
    let scripts_dir = entry.join("scripts");
    let scripts = if scripts_dir.is_dir() {
        scan_subfiles(&scripts_dir, entry, 25, 3)
    } else {
        Vec::new()
    };
    let abs_file = fs::canonicalize(&skill_file).unwrap_or(skill_file);
    let abs_dir = fs::canonicalize(entry).unwrap_or_else(|_| entry.to_path_buf());
    let catalog_line = format!("{}: {}", skill_name, fm_desc);
    let est_tokens = estimate_text_tokens(&catalog_line).max(24);
    found.insert(
        skill_name.clone(),
        json!({
            "name": skill_name,
            "dir_name": dir_name,
            "description": fm_desc,
            "source": source_tag,
            "scope": scope,
            "skill_file": norm_slash(&abs_file),
            "skill_dir": norm_slash(&abs_dir),
            "references": refs,
            "scripts": scripts,
            "estimated_tokens": est_tokens,
        }),
    );
}

fn scan_skills_root(
    source_tag: &str,
    scope: &str,
    base: &Path,
    found: &mut HashMap<String, Value>,
) {
    if !base.is_dir() {
        return;
    }
    let Ok(rd) = fs::read_dir(base) else {
        return;
    };
    let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    entries.sort();
    for entry in entries {
        scan_single_skill_entry(source_tag, scope, &entry, found);
    }
}

pub fn discover_skills(data_dir: &Path) -> Vec<Value> {
    let home = PathBuf::from(user_home_dir());
    let mut root_paths = vec![
        data_dir.join("knowledge").join("skills"),
        data_dir.join(".agents").join("skills"),
        data_dir.join("registry").join("local.overrides.json"),
        home.join(".agents").join("skills"),
        home.join(".gemini").join("config").join("skills"),
        home.join(".dsh").join("skills"),
    ];
    for (_pid, sk_dir) in crate::plugin_hub::enabled_plugin_skill_dirs(data_dir) {
        root_paths.push(sk_dir.join("SKILL.md"));
        root_paths.push(sk_dir);
    }
    let key = fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    let fp = skills_roots_fingerprint(&root_paths);
    if let Ok(guard) = skills_cache().lock() {
        if let Some(entry) = guard.get(&key) {
            if entry.fingerprint == fp && entry.cached_at.elapsed() < SKILLS_CACHE_TTL {
                return entry.skills.clone();
            }
        }
    }
    let items = discover_skills_for_workspace(data_dir, &[]);
    if let Ok(mut guard) = skills_cache().lock() {
        if guard.len() >= 16 {
            guard.retain(|_, v| v.cached_at.elapsed() < SKILLS_CACHE_TTL);
        }
        guard.insert(
            key,
            CachedSkillsEntry {
                fingerprint: fp,
                cached_at: Instant::now(),
                skills: items.clone(),
            },
        );
    }
    items
}

pub fn discover_skills_for_workspace(data_dir: &Path, project_dirs: &[PathBuf]) -> Vec<Value> {
    let home = PathBuf::from(user_home_dir());
    let mut found: HashMap<String, Value> = HashMap::new();

    for proj_dir in project_dirs {
        for (tag, rel) in [
            ("project:agents", proj_dir.join(".agents").join("skills")),
            ("project:knowledge", proj_dir.join("knowledge").join("skills")),
            ("project:claude", proj_dir.join(".claude").join("skills")),
        ] {
            scan_skills_root(tag, "project", &rel, &mut found);
        }
    }

    scan_skills_root(
        "repo:knowledge",
        "global",
        &data_dir.join("knowledge").join("skills"),
        &mut found,
    );
    scan_skills_root(
        "repo:agents",
        "global",
        &data_dir.join(".agents").join("skills"),
        &mut found,
    );

    for (pid, sk_dir) in crate::plugin_hub::enabled_plugin_skill_dirs(data_dir) {
        scan_single_skill_entry(&format!("plugin:{}", pid), "global", &sk_dir, &mut found);
    }

    let user_roots = [
        ("user:agents", "global", home.join(".agents").join("skills")),
        (
            "user:agy",
            "global",
            home.join(".gemini").join("config").join("skills"),
        ),
        ("user:dsh", "global", home.join(".dsh").join("skills")),
    ];

    for (source_tag, scope, base) in user_roots {
        scan_skills_root(source_tag, scope, &base, &mut found);
    }

    let mut items: Vec<Value> = found.into_values().collect();
    items.sort_by(|a, b| {
        let sa = a.get("source").and_then(|v| v.as_str()).unwrap_or("");
        let sb = b.get("source").and_then(|v| v.as_str()).unwrap_or("");
        let pa = if sa.starts_with("project:") {
            0
        } else if sa.starts_with("repo:") {
            1
        } else if sa.starts_with("plugin:") {
            2
        } else {
            3
        };
        let pb = if sb.starts_with("project:") {
            0
        } else if sb.starts_with("repo:") {
            1
        } else if sb.starts_with("plugin:") {
            2
        } else {
            3
        };
        let na = a
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_lowercase();
        let nb = b
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_lowercase();
        (pa, na).cmp(&(pb, nb))
    });
    items
}

pub fn read_skill_content(data_dir: &Path, skill_name: &str, max_chars: usize) -> Option<Value> {
    for mut sk in discover_skills(data_dir) {
        let name = sk.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let dir_name = sk.get("dir_name").and_then(|v| v.as_str()).unwrap_or("");
        if name == skill_name || dir_name == skill_name {
            let fpath = sk.get("skill_file").and_then(|v| v.as_str())?;
            let text = fs::read_to_string(fpath).unwrap_or_default();
            let char_count = text.chars().count();
            let truncated = char_count > max_chars;
            let content: String = if truncated {
                text.chars().take(max_chars).collect()
            } else {
                text
            };
            if let Some(obj) = sk.as_object_mut() {
                obj.insert("content".to_string(), json!(content));
                obj.insert("truncated".to_string(), json!(truncated));
            }
            return Some(sk);
        }
    }
    None
}

// =========================================================================
// Skill-to-Graph Importer (deterministic zero-LLM + optional AI-assisted)
// =========================================================================

const SKIP_HEADING_KEYWORDS: &[&str] = &[
    "触发",
    "适用",
    "总览",
    "目录",
    "注意",
    "规范",
    "原则",
    "边界",
    "faq",
    "troubleshoot",
    "overview",
    "reference",
    "参考",
    "附录",
    "规则",
    "前提",
    "简介",
];

const GATE_KEYWORDS: &[&str] = &[
    "确认门", "人工确认", "门禁", "审批", "复核", "审核", "gate", "review", "g1", "g2", "g3", "g4",
];

fn stage_heading_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)(?:stage\s*\d+|phase\s*\d+|step\s*\d+|阶段\s*[0-9一二三四五六七八九十]+|步骤\s*[0-9一二三四五六七八九十]+|第[一二三四五六七八九十0-9]+步|g[1-4]\b|\d+\.\s+)")
            .expect("stage heading re")
    })
}

fn slugify_id(raw: &str, fallback: &str) -> String {
    let re = Regex::new(r"[^a-zA-Z0-9_]+").expect("slug re");
    let low = raw.trim().to_ascii_lowercase();
    let mut cleaned = re.replace_all(&low, "_").trim_matches('_').to_string();
    if cleaned.is_empty() {
        cleaned = fallback.to_string();
    } else if !cleaned
        .chars()
        .next()
        .map(|c| c.is_ascii_alphabetic())
        .unwrap_or(false)
    {
        cleaned = format!("wf_{}", cleaned);
    }
    cleaned.chars().take(48).collect()
}

fn infer_input_fields(text: &str) -> Vec<Value> {
    let lower = text.to_lowercase();
    let mut seen: HashSet<&'static str> = HashSet::new();
    seen.insert("work_dir");
    let mut fields = vec![json!({
        "key": "work_dir",
        "label": "工作目录",
        "type": "dir_path",
        "required": false,
        "default": "",
        "description": "可选：外部工程或输出目录；留空时使用独立 run 工作区"
    })];

    let mut add = |key: &'static str, label: &str, ftype: &str, accept: Option<Vec<&str>>, def: &str, desc: &str| {
        if !seen.insert(key) {
            return;
        }
        let mut item = json!({
            "key": key,
            "label": label,
            "type": ftype,
            "required": false,
            "default": def,
            "description": desc,
        });
        if let Some(acc) = accept {
            item.as_object_mut()
                .expect("obj")
                .insert("accept".to_string(), json!(acc));
        }
        fields.push(item);
    };

    if lower.contains(".pdf") || lower.contains("pdf") {
        add("spec_pdf", "规格文档 (PDF)", "file_path", Some(vec![".pdf", ".md", ".txt"]), "", "");
    }
    if lower.contains(".xlsx") || lower.contains("excel") {
        add("input_table", "输入表格 (Excel/CSV)", "file_path", Some(vec![".xlsx", ".csv", ".json"]), "", "");
    }
    if lower.contains(".h") || lower.contains("头文件") || lower.contains("header") {
        add("header_file", "头文件 (.h)", "file_path", Some(vec![".h"]), "", "");
    }
    if lower.contains(".svd") {
        add("reference_svd", "参考 SVD 文件", "file_path", Some(vec![".svd", ".xml"]), "", "");
    }
    if lower.contains(".log") || lower.contains("日志") {
        add("log_file", "输入日志 (.log/.txt)", "file_path", Some(vec![".log", ".txt"]), "", "");
    }
    add("target_name", "目标名称 / 批次标识", "string", None, "demo_target", "用于产物命名与上下文标注");
    fields
}

fn extract_sections(markdown: &str) -> Vec<(String, String)> {
    let mut body = markdown;
    if body.starts_with("---") {
        let rest = &body[3..];
        if let Some(idx) = rest.find("---") {
            body = &rest[idx + 3..];
        }
    }
    let hdr_re = Regex::new(r"^#{2,3}\s+(.+?)\s*$").expect("hdr re");
    let mut sections = Vec::new();
    let mut cur_title = String::new();
    let mut cur_lines: Vec<&str> = Vec::new();
    for line in body.lines() {
        if let Some(caps) = hdr_re.captures(line) {
            if !cur_title.is_empty() {
                sections.push((cur_title, cur_lines.join("\n").trim().to_string()));
            }
            cur_title = caps[1].trim().to_string();
            cur_lines.clear();
        } else {
            cur_lines.push(line);
        }
    }
    if !cur_title.is_empty() {
        sections.push((cur_title, cur_lines.join("\n").trim().to_string()));
    }
    sections
}

pub fn import_skill_to_graph_deterministic(
    data_dir: &Path,
    skill_name: &str,
    workflow_id: Option<&str>,
    provider_id: &str,
) -> Result<GraphIR, IrError> {
    let sk = read_skill_content(data_dir, skill_name, 20000)
        .ok_or_else(|| IrError::not_found(format!("未在本机发现 Skill：{}", skill_name)))?;
    let sk_name = sk
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or(skill_name)
        .to_string();
    let wf_id = slugify_id(
        workflow_id.unwrap_or(&format!("{}_workflow", sk_name)),
        "imported_skill_workflow",
    );
    let text = sk.get("content").and_then(|v| v.as_str()).unwrap_or("");
    let fields = infer_input_fields(text);
    let sections = extract_sections(text);

    let mut stage_sections: Vec<(String, String)> = Vec::new();
    for (title, content) in &sections {
        let tl = title.to_lowercase();
        let is_skip = SKIP_HEADING_KEYWORDS.iter().any(|kw| tl.contains(kw));
        if is_skip && !stage_heading_re().is_match(title) {
            continue;
        }
        if stage_heading_re().is_match(title) || GATE_KEYWORDS.iter().any(|kw| tl.contains(kw)) {
            stage_sections.push((title.clone(), content.clone()));
        }
    }
    if stage_sections.is_empty() {
        for (title, content) in &sections {
            let tl = title.to_lowercase();
            if !SKIP_HEADING_KEYWORDS.iter().any(|kw| tl.contains(kw)) && content.chars().count() > 40 {
                stage_sections.push((title.clone(), content.clone()));
            }
        }
    }
    stage_sections.truncate(6);
    if stage_sections.is_empty() {
        stage_sections.push((
            format!("执行 {} 核心流程", sk_name),
            format!("按照挂载 Skill `{}` 完成核心分析与产出。", sk_name),
        ));
        stage_sections.push((
            "人工确认与交付".to_string(),
            "核对核心产物后决定放行或打回修订。".to_string(),
        ));
    }

    let mut nodes = Vec::new();
    let mut edges = Vec::new();

    let input_outputs: Vec<PortDef> = fields
        .iter()
        .map(|f| PortDef {
            key: f.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            label: f.get("label").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            port_type: PortType::from_str_lossy(f.get("type").and_then(|v| v.as_str()).unwrap_or("string")),
            required: f.get("required").and_then(|v| v.as_bool()).unwrap_or(false),
            default: f.get("default").cloned().unwrap_or(Value::Null),
            accept: f
                .get("accept")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_default(),
            enum_options: Vec::new(),
            description: String::new(),
        })
        .collect();
    let mut input_cfg = Map::new();
    input_cfg.insert("fields".to_string(), Value::Array(fields));
    nodes.push(GraphNode {
        id: "input_setup".to_string(),
        kind: NodeKind::Input,
        name: "前置输入配置".to_string(),
        description: format!("为 {} 提供必需的文件、目录与运行参数", sk_name),
        risk: RiskLevel::L0,
        inputs: Map::new(),
        input_ports: Vec::new(),
        outputs: input_outputs,
        config: input_cfg,
        extra: Default::default(),
    });

    let mut prev_id = "input_setup".to_string();
    let mut last_ai_id: Option<String> = None;
    let scripts: Vec<String> = sk
        .get("scripts")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let skill_dir = sk.get("skill_dir").and_then(|v| v.as_str()).unwrap_or("");
    let title_clean_re = Regex::new(r"[`*_#]+").expect("title clean re");

    for (idx0, (title, content)) in stage_sections.iter().enumerate() {
        let idx = idx0 + 1;
        let tl = title.to_lowercase();
        let short_title: String = title_clean_re
            .replace_all(title, "")
            .trim()
            .chars()
            .take(36)
            .collect();
        let snippet: String = content.chars().take(900).collect::<String>().trim().to_string();
        let combined_low = format!("{} {}", title, content).to_lowercase();

        let matched_script = scripts.iter().find(|s| {
            let fname = Path::new(s)
                .file_name()
                .and_then(|x| x.to_str())
                .unwrap_or("")
                .to_lowercase();
            !fname.is_empty() && combined_low.contains(&fname)
        });

        let is_gate_heading = GATE_KEYWORDS.iter().any(|kw| tl.contains(kw))
            && matched_script.is_none()
            && content.chars().count() < 600;
        let embedded_low = format!("{}\n{}", title, content).to_lowercase();
        let has_embedded_gate = !is_gate_heading
            && ["确认门", "人工确认", "人工复核", "门禁"]
                .iter()
                .any(|kw| embedded_low.contains(kw));

        if let Some(script_rel) = matched_script {
            let nid = format!("stage{}_script", idx);
            let script_full = norm_slash(&Path::new(skill_dir).join(script_rel));
            let mut inputs = Map::new();
            inputs.insert("work_dir".to_string(), json!("{{workspace.dir}}"));
            inputs.insert("target_name".to_string(), json!("{{input.target_name}}"));
            let mut cfg = Map::new();
            cfg.insert("python_script".to_string(), json!(script_full));
            cfg.insert("args".to_string(), json!([]));
            cfg.insert("timeout_sec".to_string(), json!(120));
            nodes.push(GraphNode {
                id: nid.clone(),
                kind: NodeKind::Script,
                name: short_title,
                description: format!("运行 Skill 内置脚本 {}", script_rel),
                risk: RiskLevel::L0,
                inputs,
                input_ports: Vec::new(),
                outputs: vec![
                    PortDef {
                        key: "stdout".into(),
                        label: "脚本输出".into(),
                        port_type: PortType::String,
                        required: false,
                        default: Value::Null,
                        accept: vec![],
                        enum_options: vec![],
                        description: String::new(),
                    },
                    PortDef {
                        key: "report_path".into(),
                        label: "产出文件".into(),
                        port_type: PortType::FilePath,
                        required: false,
                        default: Value::Null,
                        accept: vec![],
                        enum_options: vec![],
                        description: String::new(),
                    },
                ],
                config: cfg,
                extra: Default::default(),
            });
            edges.push(GraphEdge {
                id: format!("e_{}_{}", prev_id, nid),
                source: prev_id,
                target: nid.clone(),
                source_port: None,
                target_port: None,
                source_handle: None,
                target_handle: None,
                kind: EdgeKind::Control,
                label: String::new(),
                extra: Default::default(),
            });
            prev_id = nid;
        } else if is_gate_heading {
            let nid = format!("gate{}_review", idx);
            let mut inputs = Map::new();
            let art_expr = if last_ai_id.as_deref() == Some(prev_id.as_str()) {
                format!("{{{{nodes.{}.outputs.artifact_path}}}}", prev_id)
            } else {
                "{{input.target_name}}".to_string()
            };
            inputs.insert("artifact".to_string(), json!(art_expr));
            let mut cfg = Map::new();
            cfg.insert("gate_level".to_string(), json!("L2_hard"));
            cfg.insert(
                "reason".to_string(),
                json!(format!("请审阅「{}」结果后决定放行或打回修订", short_title)),
            );
            cfg.insert("allow_rework".to_string(), json!(last_ai_id.is_some()));
            cfg.insert("max_reworks".to_string(), json!(5));
            cfg.insert("editable_fields".to_string(), json!(["target_name"]));
            nodes.push(GraphNode {
                id: nid.clone(),
                kind: NodeKind::Gate,
                name: short_title,
                description: "人工审阅阶段产出，可批准放行、修改字段或打回重做".to_string(),
                risk: RiskLevel::L2,
                inputs,
                input_ports: Vec::new(),
                outputs: vec![PortDef {
                    key: "approved_data".into(),
                    label: "确认后数据".into(),
                    port_type: PortType::Json,
                    required: false,
                    default: Value::Null,
                    accept: vec![],
                    enum_options: vec![],
                    description: String::new(),
                }],
                config: cfg,
                extra: Default::default(),
            });
            edges.push(GraphEdge {
                id: format!("e_{}_{}", prev_id, nid),
                source: prev_id,
                target: nid.clone(),
                source_port: None,
                target_port: None,
                source_handle: None,
                target_handle: None,
                kind: EdgeKind::Control,
                label: String::new(),
                extra: Default::default(),
            });
            if let Some(ref ai_id) = last_ai_id {
                edges.push(GraphEdge {
                    id: format!("e_rework_{}_{}", nid, ai_id),
                    source: nid.clone(),
                    target: ai_id.clone(),
                    source_port: None,
                    target_port: None,
                    source_handle: None,
                    target_handle: None,
                    kind: EdgeKind::Rework,
                    label: "打回修订".to_string(),
                    extra: Default::default(),
                });
            }
            prev_id = nid;
        } else {
            let nid = format!("stage{}_agent", idx);
            let mut inputs = Map::new();
            inputs.insert("target_name".to_string(), json!("{{input.target_name}}"));
            inputs.insert("work_dir".to_string(), json!("{{workspace.dir}}"));
            let mut cfg = Map::new();
            cfg.insert("provider_id".to_string(), json!(provider_id));
            cfg.insert("supervision_mode".to_string(), json!("dev"));
            cfg.insert("permission_policy".to_string(), json!("ask_all"));
            cfg.insert("exec_mode".to_string(), json!("supervised"));
            cfg.insert("skills".to_string(), json!([sk_name]));
            cfg.insert("max_self_fix".to_string(), json!(2));
            let body = if snippet.is_empty() { title.as_str() } else { snippet.as_str() };
            cfg.insert(
                "prompt_template".to_string(),
                json!(format!("执行阶段「{}」：\n{}", short_title, body)),
            );
            cfg.insert(
                "output_contract".to_string(),
                json!({
                    "artifact_path": { "type": "file_path", "required": true, "must_exist": true, "accept": [".json", ".md", ".xlsx"] },
                    "summary_md": { "type": "report_ref", "required": false, "must_exist": false, "accept": [".md"] }
                }),
            );
            nodes.push(GraphNode {
                id: nid.clone(),
                kind: NodeKind::AgentSkill,
                name: short_title.clone(),
                description: format!("挂载 Skill `{}` 执行本阶段 AI 推理与产出", sk_name),
                risk: RiskLevel::L1,
                inputs,
                input_ports: Vec::new(),
                outputs: vec![
                    PortDef {
                        key: "artifact_path".into(),
                        label: "阶段产物".into(),
                        port_type: PortType::FilePath,
                        required: false,
                        default: Value::Null,
                        accept: vec![],
                        enum_options: vec![],
                        description: String::new(),
                    },
                    PortDef {
                        key: "summary_md".into(),
                        label: "阶段摘要".into(),
                        port_type: PortType::ReportRef,
                        required: false,
                        default: Value::Null,
                        accept: vec![],
                        enum_options: vec![],
                        description: String::new(),
                    },
                ],
                config: cfg,
                extra: Default::default(),
            });
            edges.push(GraphEdge {
                id: format!("e_{}_{}", prev_id, nid),
                source: prev_id,
                target: nid.clone(),
                source_port: None,
                target_port: None,
                source_handle: None,
                target_handle: None,
                kind: EdgeKind::Control,
                label: String::new(),
                extra: Default::default(),
            });
            prev_id = nid.clone();
            last_ai_id = Some(nid.clone());

            if has_embedded_gate {
                let gid = format!("gate{}_confirm", idx);
                let mut g_inputs = Map::new();
                g_inputs.insert(
                    "artifact_path".to_string(),
                    json!(format!("{{{{nodes.{}.outputs.artifact_path}}}}", nid)),
                );
                let mut g_cfg = Map::new();
                g_cfg.insert("gate_level".to_string(), json!("L2_hard"));
                g_cfg.insert(
                    "reason".to_string(),
                    json!(format!("请复核「{}」阶段产物，确认无误后放行或附批注打回", short_title)),
                );
                g_cfg.insert("allow_rework".to_string(), json!(true));
                g_cfg.insert("max_reworks".to_string(), json!(5));
                let g_short: String = short_title.chars().take(16).collect();
                nodes.push(GraphNode {
                    id: gid.clone(),
                    kind: NodeKind::Gate,
                    name: format!("确认门 · {}", g_short),
                    description: "阶段结束后人工复核产物".to_string(),
                    risk: RiskLevel::L2,
                    inputs: g_inputs,
                    input_ports: Vec::new(),
                    outputs: vec![PortDef {
                        key: "approved_data".into(),
                        label: "确认结果".into(),
                        port_type: PortType::Json,
                        required: false,
                        default: Value::Null,
                        accept: vec![],
                        enum_options: vec![],
                        description: String::new(),
                    }],
                    config: g_cfg,
                    extra: Default::default(),
                });
                edges.push(GraphEdge {
                    id: format!("e_{}_{}", nid, gid),
                    source: nid.clone(),
                    target: gid.clone(),
                    source_port: None,
                    target_port: None,
                    source_handle: None,
                    target_handle: None,
                    kind: EdgeKind::Control,
                    label: String::new(),
                    extra: Default::default(),
                });
                edges.push(GraphEdge {
                    id: format!("e_rework_{}_{}", gid, nid),
                    source: gid.clone(),
                    target: nid,
                    source_port: None,
                    target_port: None,
                    source_handle: None,
                    target_handle: None,
                    kind: EdgeKind::Rework,
                    label: "打回重做".to_string(),
                    extra: Default::default(),
                });
                prev_id = gid;
            }
        }
    }

    if let Some(ref ai_id) = last_ai_id {
        if !nodes.iter().any(|n| n.kind == NodeKind::Gate) {
            let gid = "gate_final_review".to_string();
            let mut g_inputs = Map::new();
            g_inputs.insert(
                "artifact_path".to_string(),
                json!(format!("{{{{nodes.{}.outputs.artifact_path}}}}", ai_id)),
            );
            let mut g_cfg = Map::new();
            g_cfg.insert("gate_level".to_string(), json!("L2_hard"));
            g_cfg.insert(
                "reason".to_string(),
                json!("请核对 AI 产物文件，批准放行或填写修订意见打回重做"),
            );
            g_cfg.insert("allow_rework".to_string(), json!(true));
            g_cfg.insert("max_reworks".to_string(), json!(5));
            nodes.push(GraphNode {
                id: gid.clone(),
                kind: NodeKind::Gate,
                name: "人工审核门".to_string(),
                description: "审阅 AI/Skill 阶段产出并批准放行或打回修订".to_string(),
                risk: RiskLevel::L2,
                inputs: g_inputs,
                input_ports: Vec::new(),
                outputs: vec![PortDef {
                    key: "approved_data".into(),
                    label: "批准结果".into(),
                    port_type: PortType::Json,
                    required: false,
                    default: Value::Null,
                    accept: vec![],
                    enum_options: vec![],
                    description: String::new(),
                }],
                config: g_cfg,
                extra: Default::default(),
            });
            edges.push(GraphEdge {
                id: format!("e_{}_{}", prev_id, gid),
                source: prev_id,
                target: gid.clone(),
                source_port: None,
                target_port: None,
                source_handle: None,
                target_handle: None,
                kind: EdgeKind::Control,
                label: String::new(),
                extra: Default::default(),
            });
            edges.push(GraphEdge {
                id: format!("e_rework_{}_{}", gid, ai_id),
                source: gid,
                target: ai_id.clone(),
                source_port: None,
                target_port: None,
                source_handle: None,
                target_handle: None,
                kind: EdgeKind::Rework,
                label: "打回修订".to_string(),
                extra: Default::default(),
            });
        }
    }

    let mut positions = HashMap::new();
    for (i, n) in nodes.iter().enumerate() {
        let row = i / 4;
        let col = i % 4;
        let mut xy = HashMap::new();
        xy.insert("x".to_string(), 60.0 + col as f64 * 320.0);
        xy.insert("y".to_string(), 80.0 + row as f64 * 210.0);
        positions.insert(n.id.clone(), xy);
    }
    let mut viewport = HashMap::new();
    viewport.insert("x".to_string(), 0.0);
    viewport.insert("y".to_string(), 0.0);
    viewport.insert("zoom".to_string(), 0.92);

    let desc_raw = sk
        .get("description")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("从本地 Skill `{}` 导入的混合工作流草稿", sk_name));
    let description: String = desc_raw.chars().take(200).collect();

    Ok(GraphIR {
        schema_version: "2.0".to_string(),
        id: wf_id,
        name: format!("{} 工作流", sk_name),
        version: "1.0.0".to_string(),
        description,
        tags: vec!["imported-skill".to_string(), sk_name],
        editable: true,
        source_format: "graph_json".to_string(),
        session_strategy: "isolated_per_node".to_string(),
        canvas_mode: "hybrid".to_string(),
        default_tool_packs: Vec::new(),
        default_control_envelope: Map::new(),
        groups: Vec::new(),
        workspace_policy: WorkspacePolicy {
            mode: "external_bound".to_string(),
            workspace_dir_expr: "{{input.work_dir}}".to_string(),
            readonly_paths: Vec::new(),
            writable_paths: Vec::new(),
            deny_paths: vec![
                "runs/".to_string(),
                "runtime.db".to_string(),
                "local.overrides.json".to_string(),
            ],
        },
        nodes,
        edges,
        ui: GraphUI {
            positions,
            viewport,
            extra: Default::default(),
        },
        extra: Default::default(),
    })
}

pub async fn import_skill_to_graph(
    data_dir: &Path,
    copilot: &Arc<StudioCopilotManager>,
    skill_name: &str,
    workflow_id: Option<&str>,
    provider_id: &str,
    use_ai: bool,
) -> Result<Value, IrError> {
    let mut draft = import_skill_to_graph_deterministic(data_dir, skill_name, workflow_id, provider_id)?;
    let mut mode_used = "deterministic".to_string();
    let mut note = "已按 SKILL.md 结构生成可执行混合图草稿，可在画布上继续拖拽微调。".to_string();

    if use_ai {
        if let Some(sk) = read_skill_content(data_dir, skill_name, 10000) {
            match copilot.create_session(Some(provider_id)).await {
                Ok(created) => {
                    let sid = created["session_id"].as_str().unwrap_or("").to_string();
                    let prompt = format!(
                        "请把以下 SKILL.md 改造成一个更智能的 AI-First Graph IR v2.0（可包含 agent_router、foreach 并行扇出、self_heal、gate ai_prereview），\
                         并以 ```wf_graph_patch 的 replace_graph 格式输出。\n\
                         参考骨架 ID=`{}`, provider_id=`{}`。\n\n\
                         ### SKILL.md ({})\n{}",
                        draft.id,
                        provider_id,
                        sk.get("name").and_then(|v| v.as_str()).unwrap_or(skill_name),
                        sk.get("content").and_then(|v| v.as_str()).unwrap_or("")
                    );
                    let draft_val = serde_json::to_value(&draft).ok();
                    if let Ok(res) = copilot.chat(&sid, &prompt, draft_val, None, true).await {
                        if let Some(ng) = res
                            .get("proposal")
                            .and_then(|p| p.get("next_graph"))
                            .filter(|v| v.is_object())
                        {
                            if let Ok(mut parsed) = serde_json::from_value::<GraphIR>(ng.clone()) {
                                if let Some(wid) = workflow_id {
                                    parsed.id = slugify_id(wid, "imported_skill_workflow");
                                }
                                draft = parsed;
                                mode_used = format!("ai:{}", provider_id);
                                note = format!(
                                    "已由 {} 深度解析 SKILL.md 并生成 AI-First 混合工作流草稿。",
                                    provider_id
                                );
                            }
                        }
                    } else {
                        note = "AI 辅助解析未返回有效 GraphIR，已自动回退到结构化解析草稿。".to_string();
                    }
                    copilot.close_session(&sid).await;
                }
                Err(_) => {
                    note = "AI 辅助解析连接失败，已自动回退到结构化解析草稿。".to_string();
                }
            }
        }
    }

    let validation = validate_graph_for_dir(data_dir, &draft);
    Ok(json!({
        "graph": draft,
        "validation": validation,
        "mode": mode_used,
        "note": note,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovers_skills_and_imports_valid_graph() {
        let dir = std::env::temp_dir().join(format!("ade_skill_{}", uuid::Uuid::new_v4()));
        let sk_dir = dir.join("knowledge").join("skills").join("sample-triage");
        fs::create_dir_all(sk_dir.join("scripts")).unwrap();
        fs::write(sk_dir.join("scripts").join("parse.py"), "print('ok')\n").unwrap();
        fs::write(
            sk_dir.join("SKILL.md"),
            "---\nname: sample-triage\ndescription: >-\n  Multi-line skill\n  description.\n---\n\n## Stage 1 解析日志\n运行 parse.py 解析 .log 文件。\n\n## Stage 2 AI 归因分析\n定位根因并生成报告。\n\n## 人工确认门\n确认归因结论。\n",
        )
        .unwrap();

        let skills = discover_skills(&dir);
        let found = skills.iter().find(|s| s["name"] == "sample-triage").unwrap();
        assert_eq!(found["source"], "repo:knowledge");
        assert!(found["description"].as_str().unwrap().contains("Multi-line skill description."));
        assert_eq!(found["scripts"][0], "scripts/parse.py");

        let detail = read_skill_content(&dir, "sample-triage", 50).unwrap();
        assert_eq!(detail["truncated"], true);
        assert_eq!(detail["content"].as_str().unwrap().chars().count(), 50);

        let graph = import_skill_to_graph_deterministic(&dir, "sample-triage", None, "mock-acp").unwrap();
        assert!(graph.nodes.iter().any(|n| n.kind == NodeKind::Script));
        assert!(graph.nodes.iter().any(|n| n.kind == NodeKind::AgentSkill));
        assert!(graph.nodes.iter().any(|n| n.kind == NodeKind::Gate && n.risk == RiskLevel::L2));
        assert!(graph.edges.iter().any(|e| e.kind == EdgeKind::Rework));
        assert!(validate_graph_for_dir(&dir, &graph).valid);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn discovers_bundled_skills_only_for_enabled_plugins() {
        let dir = std::env::temp_dir().join(format!("orlo_plugin_skills_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::write(
            dir.join("registry").join("tools.json"),
            serde_json::to_string_pretty(&json!({
                "tools": {
                    "sample-media": {
                        "enabled": false,
                        "label": "Sample Media Plugin",
                        "client_script": "plugins/sample-media/client.js"
                    },
                    "sample-compute": {
                        "enabled": false,
                        "label": "Sample Compute Plugin",
                        "client_script": "plugins/sample-compute/client.js"
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let dst_media = dir
            .join("plugins")
            .join("sample-media")
            .join("skills")
            .join("sample-media-skill");
        let dst_compute = dir
            .join("plugins")
            .join("sample-compute")
            .join("skills")
            .join("sample-compute-skill");
        fs::create_dir_all(&dst_media).unwrap();
        fs::create_dir_all(&dst_compute).unwrap();
        fs::write(
            dst_media.join("SKILL.md"),
            "---\nname: sample-media-skill\ndescription: Bundled skill for sample media plugin\n---\n# Media Skill\n",
        )
        .unwrap();
        fs::write(
            dst_compute.join("SKILL.md"),
            "---\nname: sample-compute-skill\ndescription: Bundled skill for sample compute plugin\n---\n# Compute Skill\n",
        )
        .unwrap();

        // Disabled by default in registry/tools.json -> plugin skills must NOT be discovered yet.
        let before = discover_skills_for_workspace(&dir, &[]);
        assert!(
            !before.iter().any(|s| s["source"] == "plugin:sample-media"),
            "disabled plugin skill should not appear while plugin is disabled"
        );
        assert!(
            !before.iter().any(|s| s["source"] == "plugin:sample-compute"),
            "disabled plugin skill should not appear while plugin is disabled"
        );

        // Enable both via local.overrides.json -> both bundled skills must be discovered.
        fs::write(
            dir.join("registry").join("local.overrides.json"),
            serde_json::to_string_pretty(&json!({
                "tools": {
                    "sample-media": { "enabled": true },
                    "sample-compute": { "enabled": true }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let after = discover_skills_for_workspace(&dir, &[]);
        let found_media = after
            .iter()
            .find(|s| s["name"] == "sample-media-skill" && s["source"] == "plugin:sample-media")
            .expect("expected sample-media-skill when sample-media is enabled");
        let found_compute = after
            .iter()
            .find(|s| s["name"] == "sample-compute-skill" && s["source"] == "plugin:sample-compute")
            .expect("expected sample-compute-skill when sample-compute is enabled");
        assert!(!found_media["description"].as_str().unwrap_or("").is_empty());
        assert!(!found_compute["description"].as_str().unwrap_or("").is_empty());

        let _ = fs::remove_dir_all(&dir);
    }
}
