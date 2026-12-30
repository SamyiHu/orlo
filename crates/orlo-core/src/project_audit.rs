//! Generic project-audit helpers used by `builtin_op` script nodes.
//!
//! Everything here is domain-agnostic: no chip names, COM ports, or workflow
//! business rules. Workflows supply paths and thresholds through node config.
//!
//! - `git_diff_audit`: reviewable diff surface (strip generated files, ignore CRLF noise)
//! - `hex_array_parity`: Intel-HEX image vs. C array initializer byte parity
//! - `encoding_check`: BOM / UTF-8 validity / EOL consistency report
//! - `symbol_map_lookup`: linker `.map` symbol address lookup

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

// ---------------------------------------------------------------------------
// wildcard helpers
// ---------------------------------------------------------------------------

fn wildcard_match(pattern: &str, text: &str) -> bool {
    let pb: Vec<char> = pattern.to_ascii_lowercase().chars().collect();
    let tb: Vec<char> = text.to_ascii_lowercase().chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star: Option<usize> = None;
    let mut mark = 0usize;
    while ti < tb.len() {
        if pi < pb.len() && (pb[pi] == '?' || pb[pi] == tb[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < pb.len() && pb[pi] == '*' {
            star = Some(pi);
            mark = ti;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    while pi < pb.len() && pb[pi] == '*' {
        pi += 1;
    }
    pi == pb.len()
}

fn matched_any(globs: &[String], path: &str) -> bool {
    let base = path.rsplit('/').next().unwrap_or(path);
    globs
        .iter()
        .filter(|g| !g.trim().is_empty())
        .any(|g| wildcard_match(g.trim(), path) || wildcard_match(g.trim(), base))
}

// ---------------------------------------------------------------------------
// 1. git diff audit surface
// ---------------------------------------------------------------------------

/// Reviewable diff surface between two refs: total files/lines, plus the same
/// numbers after excluding generated files (e.g. embedded image arrays).
pub fn git_diff_audit(
    repo: &Path,
    base_ref: &str,
    head_ref: &str,
    exclude_globs: &[String],
    max_reviewable_lines: usize,
) -> Result<Value, String> {
    if base_ref.trim().is_empty() {
        return Err("base_ref must not be empty".to_string());
    }
    let mut args: Vec<String> = vec![
        "-C".to_string(),
        repo.to_string_lossy().into_owned(),
        "diff".to_string(),
        "--numstat".to_string(),
        "--ignore-cr-at-eol".to_string(),
        base_ref.trim().to_string(),
    ];
    if !head_ref.trim().is_empty() {
        args.push(head_ref.trim().to_string());
    }
    let out = Command::new("git")
        .args(&args)
        .output()
        .map_err(|e| format!("failed to spawn git: {}", e))?;
    if !out.status.success() {
        return Err(format!(
            "git diff failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let text = String::from_utf8_lossy(&out.stdout).to_string();

    let mut files: Vec<Value> = Vec::new();
    let mut total_files = 0usize;
    let mut total_added = 0usize;
    let mut total_deleted = 0usize;
    let mut reviewable_files = 0usize;
    let mut reviewable_lines = 0usize;
    let mut excluded_files = 0usize;
    let mut excluded_lines = 0usize;
    let mut binary_files: Vec<String> = Vec::new();

    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() < 3 {
            continue;
        }
        let (added, deleted) = match (cols[0].trim().parse::<usize>(), cols[1].trim().parse::<usize>()) {
            (Ok(a), Ok(d)) => (a, d),
            _ => {
                binary_files.push(cols[2].to_string());
                (0, 0)
            }
        };
        let path = cols[2].to_string();
        let excluded = matched_any(exclude_globs, &path);
        total_files += 1;
        total_added += added;
        total_deleted += deleted;
        if excluded {
            excluded_files += 1;
            excluded_lines += added + deleted;
        } else {
            reviewable_files += 1;
            reviewable_lines += added + deleted;
        }
        files.push(json!({
            "path": path,
            "added": added,
            "deleted": deleted,
            "excluded": excluded,
        }));
    }

    Ok(json!({
        "total_files": total_files,
        "total_added_lines": total_added,
        "total_deleted_lines": total_deleted,
        "reviewable_files": reviewable_files,
        "reviewable_changed_lines": reviewable_lines,
        "excluded_files": excluded_files,
        "excluded_changed_lines": excluded_lines,
        "exceeds_limit": reviewable_lines > max_reviewable_lines,
        "max_reviewable_lines": max_reviewable_lines,
        "binary_files": binary_files,
        "files": files,
    }))
}

// ---------------------------------------------------------------------------
// 2. Intel HEX ↔ C array parity
// ---------------------------------------------------------------------------

/// Parse an Intel-HEX image into (base_address, flat bytes). Address holes are
/// filled with `0x00` so the result is positionally comparable to a C array.
pub fn parse_intel_hex(text: &str) -> Result<(u32, Vec<u8>), String> {
    let mut mem: HashMap<u32, u8> = HashMap::new();
    let mut upper: u32 = 0;
    for (ln, raw) in text.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if !line.starts_with(':') {
            return Err(format!("line {}: not an intel-hex record", ln + 1));
        }
        let body = &line[1..];
        if body.len() % 2 != 0 {
            return Err(format!("line {}: odd number of hex digits", ln + 1));
        }
        let mut bytes = Vec::with_capacity(body.len() / 2);
        for i in (0..body.len()).step_by(2) {
            let v = u8::from_str_radix(&body[i..i + 2], 16)
                .map_err(|_| format!("line {}: invalid hex digits", ln + 1))?;
            bytes.push(v);
        }
        if bytes.len() < 5 {
            return Err(format!("line {}: record too short", ln + 1));
        }
        let len = bytes[0] as usize;
        if bytes.len() < len + 5 {
            return Err(format!("line {}: record length mismatch", ln + 1));
        }
        let sum: u32 = bytes[..len + 5].iter().map(|b| *b as u32).sum();
        if (sum & 0xFF) != 0 {
            return Err(format!("line {}: checksum mismatch", ln + 1));
        }
        let addr = ((bytes[1] as u32) << 8) | bytes[2] as u32;
        let rtype = bytes[3];
        let data = &bytes[4..4 + len];
        match rtype {
            0x00 => {
                for (i, b) in data.iter().enumerate() {
                    mem.insert(upper.wrapping_add(addr).wrapping_add(i as u32), *b);
                }
            }
            0x01 => break,
            0x02 => {
                if data.len() >= 2 {
                    upper = (((data[0] as u32) << 8) | data[1] as u32) << 4;
                }
            }
            0x04 => {
                if data.len() >= 2 {
                    upper = (((data[0] as u32) << 8) | data[1] as u32) << 16;
                }
            }
            _ => {}
        }
    }
    let (Some(&min), Some(&max)) = (mem.keys().min(), mem.keys().max()) else {
        return Err("hex image contains no data records".to_string());
    };
    let size = (max - min + 1) as usize;
    let mut flat = vec![0u8; size];
    for (a, b) in mem {
        flat[(a - min) as usize] = b;
    }
    Ok((min, flat))
}

fn strip_c_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '/' && chars.peek() == Some(&'/') {
            for n in chars.by_ref() {
                if n == '\n' {
                    out.push('\n');
                    break;
                }
            }
        } else if c == '/' && chars.peek() == Some(&'*') {
            chars.next();
            let mut prev = '\0';
            for n in chars.by_ref() {
                if prev == '*' && n == '/' {
                    break;
                }
                prev = n;
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Extract a numeric C array initializer: declared length (if any) + byte values.
pub fn parse_c_array(text: &str, symbol: &str) -> Result<(Option<usize>, Vec<u8>), String> {
    let cleaned = strip_c_comments(text);
    let idx = cleaned
        .find(symbol)
        .ok_or_else(|| format!("symbol '{}' not found", symbol))?;
    let rest = &cleaned[idx + symbol.len()..];
    let open = rest
        .find('{')
        .ok_or_else(|| format!("initializer '{{' not found for '{}'", symbol))?;
    let head = &rest[..open];
    let declared = match (head.find('['), head.find(']')) {
        (Some(a), Some(b)) if b > a => head[a + 1..b].trim().parse::<usize>().ok(),
        _ => None,
    };
    let close = rest[open..]
        .find('}')
        .ok_or_else(|| format!("initializer '}}' not found for '{}'", symbol))?
        + open;
    let body = &rest[open + 1..close];
    let mut vals: Vec<u8> = Vec::new();
    for tok in body.split(',') {
        let t = tok.trim();
        if t.is_empty() {
            continue;
        }
        let parsed = if let Some(h) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
            u32::from_str_radix(h.trim(), 16)
        } else {
            t.parse::<u32>()
        };
        let v = parsed.map_err(|_| format!("invalid array element '{}'", t))?;
        if v > 0xFF {
            return Err(format!("array element out of byte range: 0x{:X}", v));
        }
        vals.push(v as u8);
    }
    Ok((declared, vals))
}

/// Compare an Intel-HEX image against a C array initializer.
pub fn hex_array_parity(
    hex_path: &Path,
    array_file: &Path,
    symbol: &str,
) -> Result<Value, String> {
    let hex_text = fs::read_to_string(hex_path)
        .map_err(|e| format!("read hex file failed ({}): {}", hex_path.display(), e))?;
    let (base, hex_bytes) = parse_intel_hex(&hex_text)?;
    let raw = fs::read(array_file)
        .map_err(|e| format!("read array file failed ({}): {}", array_file.display(), e))?;
    let arr_text = String::from_utf8_lossy(&raw).to_string();
    let (declared, arr_bytes) = parse_c_array(&arr_text, symbol)?;

    let common = hex_bytes.len().min(arr_bytes.len());
    let mut diff_count = 0usize;
    let mut diffs: Vec<Value> = Vec::new();
    for i in 0..common {
        if hex_bytes[i] != arr_bytes[i] {
            diff_count += 1;
            if diffs.len() < 8 {
                diffs.push(json!({
                    "offset": i,
                    "address": format!("0x{:08X}", base + i as u32),
                    "hex": format!("0x{:02X}", hex_bytes[i]),
                    "array": format!("0x{:02X}", arr_bytes[i]),
                }));
            }
        }
    }
    let length_delta = hex_bytes.len() as i64 - arr_bytes.len() as i64;
    diff_count += (hex_bytes.len() as i64 - arr_bytes.len() as i64).unsigned_abs() as usize;

    Ok(json!({
        "hex_base_address": format!("0x{:08X}", base),
        "hex_bytes": hex_bytes.len(),
        "array_bytes": arr_bytes.len(),
        "array_declared_len": declared,
        "declared_len_matches": declared.map(|d| d == arr_bytes.len()),
        "length_delta": length_delta,
        "diff_count": diff_count,
        "first_diffs": diffs,
        "parity_ok": diff_count == 0,
    }))
}

// ---------------------------------------------------------------------------
// 3. text encoding / EOL check
// ---------------------------------------------------------------------------

fn classify_encoding(bytes: &[u8]) -> (&'static str, Option<&'static str>) {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return ("utf8", Some("utf8_bom"));
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        return ("utf16", Some("utf16_le_bom"));
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        return ("utf16", Some("utf16_be_bom"));
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => {
            if s.is_ascii() {
                ("ascii", None)
            } else {
                ("utf8", None)
            }
        }
        Err(_) => ("legacy", None),
    }
}

/// Scan files under `target` and report encoding/BOM/EOL consistency.
pub fn encoding_check(
    target: &Path,
    extensions: &[String],
    expect_encoding: &str,
    expect_eol: &str,
    max_files: usize,
) -> Result<Value, String> {
    if !target.exists() {
        return Err(format!("target path does not exist: {}", target.display()));
    }
    let mut stack = vec![target.to_path_buf()];
    let mut scanned = 0usize;
    let mut findings: Vec<Value> = Vec::new();
    let mut bom_files = 0usize;
    let mut mixed_eol_files = 0usize;
    let mut wrong_eol_files = 0usize;
    let mut encoding_mismatch_files = 0usize;

    while let Some(cur) = stack.pop() {
        if scanned >= max_files {
            break;
        }
        if cur.is_dir() {
            if let Ok(rd) = fs::read_dir(&cur) {
                for entry in rd.flatten() {
                    let p: PathBuf = entry.path();
                    let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
                    if name.starts_with('.') || name == "node_modules" || name == "target" {
                        continue;
                    }
                    stack.push(p);
                }
            }
            continue;
        }
        let name_low = cur
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !extensions.is_empty()
            && !extensions
                .iter()
                .any(|e| name_low.ends_with(&e.to_ascii_lowercase()))
        {
            continue;
        }
        let Ok(bytes) = fs::read(&cur) else { continue };
        scanned += 1;
        let (kind, bom) = classify_encoding(&bytes);
        if bom.is_some() {
            bom_files += 1;
        }
        let mut crlf = 0usize;
        let mut lf_only = 0usize;
        let mut i = 0usize;
        while i < bytes.len() {
            if bytes[i] == b'\r' && i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                crlf += 1;
                i += 2;
            } else if bytes[i] == b'\n' {
                lf_only += 1;
                i += 1;
            } else {
                i += 1;
            }
        }
        let mixed = crlf > 0 && lf_only > 0;
        if mixed {
            mixed_eol_files += 1;
        }
        let eol_ok = match expect_eol {
            "crlf" => lf_only == 0,
            "lf" => crlf == 0,
            _ => true,
        };
        if !eol_ok {
            wrong_eol_files += 1;
        }
        let enc_ok = match expect_encoding {
            "utf8" => kind == "utf8" || kind == "ascii",
            "ascii" => kind == "ascii",
            "legacy" => kind == "legacy",
            _ => true,
        };
        if !enc_ok {
            encoding_mismatch_files += 1;
        }
        if bom.is_some() || mixed || !eol_ok || !enc_ok {
            findings.push(json!({
                "file": cur.file_name().and_then(|s| s.to_str()).unwrap_or(""),
                "encoding": kind,
                "bom": bom,
                "crlf_lines": crlf,
                "lf_only_lines": lf_only,
                "mixed_eol": mixed,
                "eol_ok": eol_ok,
                "encoding_ok": enc_ok,
            }));
        }
    }

    Ok(json!({
        "files_scanned": scanned,
        "expect_encoding": expect_encoding,
        "expect_eol": expect_eol,
        "bom_files": bom_files,
        "mixed_eol_files": mixed_eol_files,
        "wrong_eol_files": wrong_eol_files,
        "encoding_mismatch_files": encoding_mismatch_files,
        "findings_count": findings.len(),
        "findings": findings,
        "clean": findings.is_empty(),
    }))
}

// ---------------------------------------------------------------------------
// 4. linker .map symbol lookup
// ---------------------------------------------------------------------------

/// Look up symbols (name → address/kind/size) in a linker map file.
pub fn symbol_map_lookup(map_path: &Path, symbols: &[String]) -> Result<Value, String> {
    let raw = fs::read(map_path)
        .map_err(|e| format!("read map file failed ({}): {}", map_path.display(), e))?;
    let text = String::from_utf8_lossy(&raw).to_string();
    let mut wanted: HashMap<String, usize> = HashMap::new();
    for (i, s) in symbols.iter().enumerate() {
        if !s.trim().is_empty() {
            wanted.insert(s.trim().to_string(), i);
        }
    }
    let mut found: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for line in text.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 3 {
            continue;
        }
        let name = parts[0];
        if !wanted.contains_key(name) || seen.iter().any(|s| s == name) {
            continue;
        }
        if !parts[1].starts_with("0x") && !parts[1].starts_with("0X") {
            continue;
        }
        let size = parts
            .get(3)
            .and_then(|p| p.parse::<u64>().ok())
            .unwrap_or(0);
        seen.push(name.to_string());
        found.push(json!({
            "symbol": name,
            "address": parts[1],
            "kind": parts[2],
            "size": size,
        }));
    }
    let missing: Vec<String> = symbols
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && !seen.iter().any(|f| f == s))
        .collect();
    Ok(json!({
        "symbols_requested": wanted.len(),
        "found": found,
        "missing": missing,
        "all_found": missing.is_empty(),
    }))
}

// ---------------------------------------------------------------------------
// 5. Generic binary / release-directory guard
// ---------------------------------------------------------------------------

fn parse_hex_pattern(spec: &str) -> Result<Vec<u8>, String> {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return Err("empty hex pattern".to_string());
    }
    let low = trimmed.to_ascii_lowercase();
    if let Some(rest) = low.strip_prefix("le16:") {
        let cleaned = rest.trim().trim_start_matches("0x").replace('_', "");
        let v = u16::from_str_radix(&cleaned, 16)
            .map_err(|_| format!("invalid le16 hex pattern '{}'", spec))?;
        return Ok(v.to_le_bytes().to_vec());
    }
    if let Some(rest) = low.strip_prefix("be16:") {
        let cleaned = rest.trim().trim_start_matches("0x").replace('_', "");
        let v = u16::from_str_radix(&cleaned, 16)
            .map_err(|_| format!("invalid be16 hex pattern '{}'", spec))?;
        return Ok(v.to_be_bytes().to_vec());
    }
    if let Some(rest) = low.strip_prefix("le32:") {
        let cleaned = rest.trim().trim_start_matches("0x").replace('_', "");
        let v = u32::from_str_radix(&cleaned, 16)
            .map_err(|_| format!("invalid le32 hex pattern '{}'", spec))?;
        return Ok(v.to_le_bytes().to_vec());
    }
    if let Some(rest) = low.strip_prefix("be32:") {
        let cleaned = rest.trim().trim_start_matches("0x").replace('_', "");
        let v = u32::from_str_radix(&cleaned, 16)
            .map_err(|_| format!("invalid be32 hex pattern '{}'", spec))?;
        return Ok(v.to_be_bytes().to_vec());
    }
    let mut hex_chars = String::new();
    for tok in low.split(|c: char| c.is_whitespace() || c == ',' || c == ':' || c == '-') {
        let t = tok.trim().trim_start_matches("0x").replace('_', "");
        hex_chars.push_str(&t);
    }
    if hex_chars.is_empty() || hex_chars.len() % 2 != 0 {
        return Err(format!("hex pattern '{}' must contain an even number of hex digits", spec));
    }
    let mut out = Vec::with_capacity(hex_chars.len() / 2);
    for i in (0..hex_chars.len()).step_by(2) {
        let b = u8::from_str_radix(&hex_chars[i..i + 2], 16)
            .map_err(|_| format!("invalid hex byte in '{}'", spec))?;
        out.push(b);
    }
    Ok(out)
}

fn find_subslice_offsets(haystack: &[u8], needle: &[u8]) -> Vec<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return Vec::new();
    }
    let mut hits = Vec::new();
    for i in 0..=(haystack.len() - needle.len()) {
        if &haystack[i..i + needle.len()] == needle {
            hits.push(i);
        }
    }
    hits
}

/// Generic binary / artifact hygiene guard:
/// - Inspects a `.bin` (raw) or `.hex` (Intel HEX) image for SHA256, 24-bit byte sum,
///   required byte patterns (`must_contain`), and forbidden byte patterns (`forbid`).
/// - Optionally scans `clean_dir` for disallowed leftover files matching `forbid_globs`.
pub fn binary_guard(
    binary_path: Option<&Path>,
    must_contain: &[String],
    forbid: &[String],
    clean_dir: Option<&Path>,
    forbid_globs: &[String],
    max_scan_files: usize,
) -> Result<Value, String> {
    let mut byte_len: Option<usize> = None;
    let mut sha256_hex: Option<String> = None;
    let mut sum24_hex: Option<String> = None;
    let mut required_hits: Vec<Value> = Vec::new();
    let mut missing_required: Vec<String> = Vec::new();
    let mut forbidden_hits: Vec<Value> = Vec::new();

    if let Some(bp) = binary_path {
        let ext = bp
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let bytes: Vec<u8> = if ext == "hex" || ext == "ihex" {
            let text = fs::read_to_string(bp)
                .map_err(|e| format!("failed to read hex '{}': {}", bp.display(), e))?;
            let (_base, img) = parse_intel_hex(&text)?;
            img
        } else {
            fs::read(bp).map_err(|e| format!("failed to read binary '{}': {}", bp.display(), e))?
        };

        byte_len = Some(bytes.len());
        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        let digest = hasher.finalize();
        let mut hx = String::with_capacity(digest.len() * 2);
        for b in digest.iter() {
            hx.push_str(&format!("{:02x}", b));
        }
        sha256_hex = Some(hx);
        let sum24: u32 = bytes.iter().fold(0u32, |acc, &b| acc.wrapping_add(b as u32)) & 0x00FF_FFFF;
        sum24_hex = Some(format!("0x{:06X}", sum24));

        for spec in must_contain.iter().filter(|s| !s.trim().is_empty()) {
            let pat = parse_hex_pattern(spec)?;
            let offsets = find_subslice_offsets(&bytes, &pat);
            if offsets.is_empty() {
                missing_required.push(spec.trim().to_string());
            }
            required_hits.push(json!({
                "pattern": spec.trim(),
                "count": offsets.len(),
                "first_offset": offsets.first().map(|o| format!("0x{:X}", o)),
            }));
        }
        for spec in forbid.iter().filter(|s| !s.trim().is_empty()) {
            let pat = parse_hex_pattern(spec)?;
            let offsets = find_subslice_offsets(&bytes, &pat);
            if !offsets.is_empty() {
                forbidden_hits.push(json!({
                    "pattern": spec.trim(),
                    "count": offsets.len(),
                    "first_offset": offsets.first().map(|o| format!("0x{:X}", o)),
                }));
            }
        }
    }

    let mut forbidden_files: Vec<String> = Vec::new();
    let mut scanned_files = 0usize;
    if let Some(dir) = clean_dir {
        if !forbid_globs.is_empty() {
            let mut stack: Vec<PathBuf> = vec![dir.to_path_buf()];
            let limit = max_scan_files.clamp(1, 5000);
            while let Some(cur) = stack.pop() {
                let Ok(rd) = fs::read_dir(&cur) else {
                    continue;
                };
                for entry in rd.flatten() {
                    let p = entry.path();
                    if p.is_dir() {
                        let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
                        if matches!(name, ".git" | "node_modules" | "target" | ".venv") {
                            continue;
                        }
                        stack.push(p);
                    } else if p.is_file() {
                        scanned_files += 1;
                        let rel = p
                            .strip_prefix(dir)
                            .unwrap_or(&p)
                            .to_string_lossy()
                            .replace('\\', "/");
                        if matched_any(forbid_globs, &rel) {
                            forbidden_files.push(rel);
                        }
                        if scanned_files >= limit {
                            break;
                        }
                    }
                }
                if scanned_files >= limit {
                    break;
                }
            }
            forbidden_files.sort();
        }
    }

    let guard_ok = missing_required.is_empty()
        && forbidden_hits.is_empty()
        && forbidden_files.is_empty();

    Ok(json!({
        "guard_ok": guard_ok,
        "byte_len": byte_len,
        "sha256": sha256_hex,
        "sum24": sum24_hex,
        "required_hits": required_hits,
        "missing_required": missing_required,
        "forbidden_hits": forbidden_hits,
        "scanned_files": scanned_files,
        "forbidden_files": forbidden_files,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wildcard_basics() {
        assert!(wildcard_match("*.c", "MCU_CODE.c"));
        assert!(wildcard_match("src/*.c", "src/MCU_CODE.c"));
        assert!(!wildcard_match("*.h", "MCU_CODE.c"));
        assert!(matched_any(&["MCU_CODE.c".to_string()], "USER/src/MCU_CODE.c"));
    }

    #[test]
    fn intel_hex_parses_and_fills_holes() {
        // :02 0000 00 0A0B E9   (len 2, addr 0, type 00, data 0A 0B, checksum E9)
        // :02 0004 00 0C0D E1   (addr 4, data 0C 0D)
        // :00000001FF
        let hex = ":020000000A0BE9\n:020004000C0DE1\n:00000001FF\n";
        let (base, bytes) = parse_intel_hex(hex).unwrap();
        assert_eq!(base, 0);
        assert_eq!(bytes, vec![0x0A, 0x0B, 0x00, 0x00, 0x0C, 0x0D]);
    }

    #[test]
    fn c_array_parity_detects_mismatch() {
        let hex = ":020000000A0BE9\n:020004000C0DE1\n:00000001FF\n";
        let (base, hex_bytes) = parse_intel_hex(hex).unwrap();
        assert_eq!(base, 0);
        let text = "const u8 IMG[6] = {\n  0x0A, 0x0B, 0x00, 0x00, 0x0C, 0x0E /* typo */\n};\n";
        let (declared, arr) = parse_c_array(text, "IMG").unwrap();
        assert_eq!(declared, Some(6));
        assert_eq!(arr.len(), 6);
        let common = hex_bytes.len().min(arr.len());
        let diffs = (0..common).filter(|i| hex_bytes[*i] != arr[*i]).count();
        assert_eq!(diffs, 1);
    }

    #[test]
    fn encoding_check_classifies() {
        let dir = std::env::temp_dir().join(format!("ade_enc_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        // valid utf-8 CJK, CRLF
        fs::write(dir.join("a.c"), "// 中文注释\r\nint x;\r\n").unwrap();
        // invalid utf-8 bytes (legacy codepage), CRLF
        let mut legacy: Vec<u8> = Vec::new();
        legacy.extend_from_slice(b"// ");
        legacy.extend_from_slice(&[0xD6, 0xD0, 0xCE, 0xC4]); // GBK "中文"
        legacy.extend_from_slice(b"\r\nint y;\r\n");
        fs::write(dir.join("b.c"), &legacy).unwrap();
        // mixed EOL
        fs::write(dir.join("c.c"), "int z;\r\nint w;\n").unwrap();

        let rep = encoding_check(&dir, &[".c".to_string()], "legacy", "crlf", 200).unwrap();
        assert_eq!(rep["files_scanned"], 3);
        assert_eq!(rep["encoding_mismatch_files"], 2); // a.c (utf8) + c.c (ascii) mismatch legacy
        assert_eq!(rep["mixed_eol_files"], 1);
        assert_eq!(rep["wrong_eol_files"], 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn symbol_map_lookup_finds_and_reports_missing() {
        let dir = std::env::temp_dir().join(format!("ade_map_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let map = dir.join("app.map");
        fs::write(
            &map,
            "    MCUTestFlag                     0x20000348   Data        31  main.o\n    BinInfo                         0x20003ca4   Data       512  main.o\n",
        )
        .unwrap();
        let rep = symbol_map_lookup(&map, &["MCUTestFlag".to_string(), "Nope".to_string()]).unwrap();
        assert_eq!(rep["found"].as_array().unwrap().len(), 1);
        assert_eq!(rep["found"][0]["address"], "0x20000348");
        assert_eq!(rep["missing"][0], "Nope");
        assert_eq!(rep["all_found"], false);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn git_diff_audit_excludes_generated_files() {
        let dir = std::env::temp_dir().join(format!("ade_git_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let git = |args: &[&str]| {
            Command::new("git")
                .current_dir(&dir)
                .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
                .args(args)
                .output()
                .unwrap()
        };
        let init = git(&["init"]);
        if !init.status.success() {
            // git unavailable in this environment -> skip silently
            let _ = fs::remove_dir_all(&dir);
            return;
        }
        fs::write(dir.join("main.c"), "int a;\n").unwrap();
        fs::write(dir.join("MCU_CODE.c"), "const u8 IMG[]={0};\n").unwrap();
        git(&["add", "-A"]);
        git(&["commit", "-m", "base"]);
        fs::write(dir.join("main.c"), "int a;\nint b;\nint c;\n").unwrap();
        fs::write(dir.join("MCU_CODE.c"), "const u8 IMG[]={1,2,3,4};\n").unwrap();

        let rep = git_diff_audit(&dir, "HEAD", "", &["MCU_CODE.c".to_string()], 1000).unwrap();
        assert_eq!(rep["total_files"], 2);
        assert_eq!(rep["excluded_files"], 1);
        assert_eq!(rep["reviewable_files"], 1);
        assert!(rep["reviewable_changed_lines"].as_u64().unwrap() >= 2);
        assert_eq!(rep["exceeds_limit"], false);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn binary_guard_checks_le_patterns_sum24_and_clean_dir() {
        let dir = std::env::temp_dir().join(format!("ade_bguard_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let bin = dir.join("app.bin");
        // Contains 0x3BD1 in LE (D1 3B) and no 0x39E3 (E3 39)
        fs::write(&bin, [0x01, 0x02, 0xD1, 0x3B, 0x10]).unwrap();
        let rep = binary_guard(
            Some(&bin),
            &["le16:0x3BD1".to_string()],
            &["le16:0x39E3".to_string()],
            Some(&dir),
            &["build*.log".to_string()],
            200,
        )
        .unwrap();
        assert_eq!(rep["guard_ok"], true);
        assert_eq!(rep["byte_len"], 5);
        assert_eq!(rep["sum24"], "0x00011F");
        assert!(rep["sha256"].as_str().unwrap().len() == 64);

        // Add forbidden byte + forbidden temp log -> must fail guard
        fs::write(&bin, [0x01, 0xE3, 0x39, 0x10]).unwrap();
        fs::write(dir.join("build_tmp.log"), "noisy log").unwrap();
        let bad = binary_guard(
            Some(&bin),
            &["le16:0x3BD1".to_string()],
            &["le16:0x39E3".to_string()],
            Some(&dir),
            &["build*.log".to_string()],
            200,
        )
        .unwrap();
        assert_eq!(bad["guard_ok"], false);
        assert_eq!(bad["missing_required"][0], "le16:0x3BD1");
        assert_eq!(bad["forbidden_hits"].as_array().unwrap().len(), 1);
        assert_eq!(bad["forbidden_files"][0], "build_tmp.log");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn binary_guard_parses_intel_hex() {
        let dir = std::env::temp_dir().join(format!("ade_bguard_hex_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let hex_path = dir.join("fw.hex");
        fs::write(&hex_path, ":0400000090FB0FDC86\n:00000001FF\n").unwrap();
        let rep = binary_guard(
            Some(&hex_path),
            &["le32:0xDC0FFB90".to_string()],
            &[],
            None,
            &[],
            100,
        )
        .unwrap();
        assert_eq!(rep["guard_ok"], true);
        assert_eq!(rep["byte_len"], 4);
        let _ = fs::remove_dir_all(&dir);
    }
}
