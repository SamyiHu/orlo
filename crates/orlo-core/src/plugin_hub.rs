//! Pure-Rust Plugin Package Installer, Static Marketplace Catalog, Archive Extractor/Packer,
//! Bundled Skill Discovery, and Starter Plugin Scaffolder.
//!
//! Design invariants:
//! - Zero hardcoded private/domain plugin names in `orlo-core`: all curated catalog items live in
//!   declarative `registry/plugins-index.json` or remote static JSON indexes (`plugins-index.json`).
//! - Managed external plugins install into `<data_dir>/.state/plugins/<plugin_id>/` (gitignored in
//!   repo checkouts and preserved across desktop installer upgrades) and register into
//!   `registry/local.overrides.json`.
//! - Pure-Rust `.zip` (Store + Deflate) and `.tgz` / `.tar.gz` extraction & `.zip` packaging via
//!   `flate2` — zero Python, zero external `unzip`/`tar` binary assumptions, strict Zip-Slip,
//!   symlink, and decompression bomb guards.
//! - Supports the "UI + MCP + Skill" triad: enabled plugins automatically expose bundled
//!   `skills/<skill>/SKILL.md` files to `skills::discover_skills_for_workspace`.

use crate::mcp::McpError;
use crate::paths::norm_slash;
use crate::settings::{self, append_log_entry, utc_now_iso};
use crate::updater::{
    is_newer_version, load_custom_token, normalize_version_tag, parse_github_repo,
    parse_sha256sums_for_file, probe_gh_cli_token, sha256_bytes_hex,
};
use flate2::read::{DeflateDecoder, GzDecoder};
use flate2::write::DeflateEncoder;
use flate2::Compression;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;
use url::Url;

const DEFAULT_API_BASE: &str = "https://api.github.com";
const DEFAULT_REMOTE_INDEX_URL: &str =
    "https://raw.githubusercontent.com/SamyiHu/orlo-plugins/main/plugins-index.json";
const USER_AGENT: &str = "Orlo-PluginHub/2.0";
const MAX_REDIRECT_HOPS: usize = 6;
const MAX_DOWNLOAD_BYTES: usize = 96 * 1024 * 1024; // 96 MB compressed cap
const MAX_ARCHIVE_FILES: usize = 1_500;
const MAX_ARCHIVE_UNCOMPRESSED_BYTES: u64 = 160 * 1024 * 1024; // 160 MB uncompressed cap

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginInstallRequest {
    /// GitHub repo (`owner/repo`, `github:owner/repo[@tag]`, `https://github.com/owner/repo`),
    /// direct `.zip` / `.tgz` / `.tar.gz` URL, or local archive / directory path.
    pub source: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub asset_pattern: Option<String>,
    #[serde(default)]
    pub companion_asset_pattern: Option<String>,
    #[serde(default)]
    pub plugin_overlay: Option<Value>,
    #[serde(default)]
    pub expected_id: Option<String>,
    #[serde(default = "default_true")]
    pub enable: bool,
}

impl Default for PluginInstallRequest {
    fn default() -> Self {
        Self {
            source: String::new(),
            version: None,
            sha256: None,
            asset_pattern: None,
            companion_asset_pattern: None,
            plugin_overlay: None,
            expected_id: None,
            enable: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginScaffoldRequest {
    pub plugin_id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub description: String,
    /// `"fullstack_ui_mcp"` | `"client_ui"` | `"stdio_mcp"` | `"python_bridge"`
    #[serde(default = "default_scaffold_template")]
    pub template: String,
    #[serde(default)]
    pub target_dir: Option<String>,
    #[serde(default = "default_true")]
    pub register_now: bool,
    #[serde(default = "default_true")]
    pub add_as_project: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct MarketplaceCatalogItem {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub name_en: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub description_en: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub repo: String,
    #[serde(default)]
    pub download_url: String,
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub homepage: String,
    #[serde(default)]
    pub license: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub asset_pattern: String,
    #[serde(default)]
    pub companion_asset_pattern: String,
    #[serde(default)]
    pub plugin_overlay: Option<Value>,
    #[serde(default)]
    pub index_source: String,
    #[serde(default)]
    pub installed: bool,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub installed_version: Option<String>,
    #[serde(default)]
    pub update_available: bool,
}

fn default_true() -> bool {
    true
}

fn default_scaffold_template() -> String {
    "fullstack_ui_mcp".to_string()
}

pub fn managed_plugins_root(data_dir: &Path) -> PathBuf {
    data_dir.join(".state").join("plugins")
}

pub fn default_dev_plugins_root(data_dir: &Path) -> PathBuf {
    data_dir.join("local_plugins")
}

fn validate_plugin_id(raw: &str) -> Result<String, McpError> {
    let tid = raw.trim();
    if tid.is_empty() {
        return Err(McpError::bad_request("插件 ID 不能为空"));
    }
    if tid == "orlo-runtime" {
        return Err(McpError::bad_request("内置核心引擎 orlo-runtime 不可修改或覆盖"));
    }
    if tid.len() > 64 || tid.starts_with('.') || tid.contains("..") {
        return Err(McpError::bad_request(
            "插件 ID 格式不合法（仅允许 1-64 位英文、数字、-、_、.）",
        ));
    }
    if !tid
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        return Err(McpError::bad_request("插件 ID 仅允许英文、数字、-、_、."));
    }
    Ok(tid.to_string())
}

fn slugify_plugin_id(raw: &str) -> String {
    let stripped = raw
        .trim()
        .rsplit('/')
        .next()
        .unwrap_or(raw.trim())
        .trim_start_matches('@');
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in stripped.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if (ch == '-' || ch == '_' || ch == ' ' || ch == '.') && !prev_dash && !out.is_empty()
        {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "custom-plugin".to_string()
    } else if trimmed.len() > 48 {
        trimmed[..48].trim_matches('-').to_string()
    } else {
        trimmed
    }
}

// =========================================================================
// Pure-Rust IEEE CRC-32 + Safe ZIP (Store/Deflate) & TAR.GZ Extractor/Packer
// =========================================================================

fn crc32_ieee(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0xEDB8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    !crc
}

fn read_u16_le(buf: &[u8], off: usize) -> Result<u16, String> {
    if off + 2 > buf.len() {
        return Err("ZIP header truncated (u16)".to_string());
    }
    Ok(u16::from_le_bytes([buf[off], buf[off + 1]]))
}

fn read_u32_le(buf: &[u8], off: usize) -> Result<u32, String> {
    if off + 4 > buf.len() {
        return Err("ZIP header truncated (u32)".to_string());
    }
    Ok(u32::from_le_bytes([
        buf[off],
        buf[off + 1],
        buf[off + 2],
        buf[off + 3],
    ]))
}

pub fn sanitize_archive_rel_path(raw_name: &str) -> Result<Option<PathBuf>, String> {
    if raw_name.contains('\0') {
        return Err("压缩包包含非法空字节路径".to_string());
    }
    let unified = raw_name.replace('\\', "/");
    let trimmed = unified.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == "/" {
        return Ok(None);
    }
    if trimmed.starts_with('/') || trimmed.contains(':') {
        return Err(format!("拒绝解压绝对或盘符路径: {}", raw_name));
    }
    let mut clean = PathBuf::new();
    for part in trimmed.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err(format!("拒绝路径穿越条目 (Zip-Slip): {}", raw_name));
        }
        clean.push(part);
    }
    if clean.as_os_str().is_empty() {
        Ok(None)
    } else {
        Ok(Some(clean))
    }
}

pub fn extract_zip_bytes(bytes: &[u8], dest_dir: &Path) -> Result<usize, String> {
    if bytes.len() < 22 {
        return Err("无效的 ZIP 文件（长度过短）".to_string());
    }
    // Locate End of Central Directory (0x06054b50) within the last 65,557 bytes
    let min_eocd_off = bytes.len().saturating_sub(65_557);
    let mut eocd_off_opt: Option<usize> = None;
    let mut i = bytes.len() - 22;
    loop {
        if bytes[i..i + 4] == [0x50, 0x4b, 0x05, 0x06] {
            eocd_off_opt = Some(i);
            break;
        }
        if i <= min_eocd_off {
            break;
        }
        i -= 1;
    }
    let eocd_off = eocd_off_opt.ok_or_else(|| "无效的 ZIP 文件（未找到中央目录尾记录）".to_string())?;
    let total_entries = read_u16_le(bytes, eocd_off + 10)? as usize;
    let cd_size = read_u32_le(bytes, eocd_off + 12)? as usize;
    let cd_offset = read_u32_le(bytes, eocd_off + 16)? as usize;

    if total_entries > MAX_ARCHIVE_FILES {
        return Err(format!(
            "压缩包文件数量超出安全上限（{} > {}）",
            total_entries, MAX_ARCHIVE_FILES
        ));
    }
    if cd_offset.saturating_add(cd_size) > bytes.len() {
        return Err("ZIP 中央目录偏移越界".to_string());
    }

    fs::create_dir_all(dest_dir).map_err(|e| format!("创建解压目录失败: {}", e))?;

    let mut pos = cd_offset;
    let cd_end = cd_offset + cd_size;
    let mut extracted_files = 0usize;
    let mut total_uncompressed: u64 = 0;

    for _ in 0..total_entries {
        if pos + 46 > cd_end || bytes[pos..pos + 4] != [0x50, 0x4b, 0x01, 0x02] {
            return Err("ZIP 中央目录条目头损坏".to_string());
        }
        let method = read_u16_le(bytes, pos + 10)?;
        let expected_crc = read_u32_le(bytes, pos + 16)?;
        let comp_size = read_u32_le(bytes, pos + 20)? as usize;
        let uncomp_size = read_u32_le(bytes, pos + 24)? as u64;
        let name_len = read_u16_le(bytes, pos + 28)? as usize;
        let extra_len = read_u16_le(bytes, pos + 30)? as usize;
        let comment_len = read_u16_le(bytes, pos + 32)? as usize;
        let ext_attrs = read_u32_le(bytes, pos + 38)?;
        let local_off = read_u32_le(bytes, pos + 42)? as usize;

        let name_end = pos + 46 + name_len;
        if name_end + extra_len + comment_len > bytes.len() {
            return Err("ZIP 中央目录文件名越界".to_string());
        }
        let raw_name = String::from_utf8_lossy(&bytes[pos + 46..name_end]).to_string();
        pos = name_end + extra_len + comment_len;

        // Reject Unix symlinks stored in external file attributes ((mode & 0o170000) == 0o120000)
        let unix_mode = (ext_attrs >> 16) & 0xFFFF;
        if (unix_mode & 0o170000) == 0o120000 {
            return Err(format!("拒绝解压符号链接条目: {}", raw_name));
        }

        let is_dir = raw_name.ends_with('/') || raw_name.ends_with('\\') || (unix_mode & 0o170000) == 0o040000;
        let Some(rel_path) = sanitize_archive_rel_path(&raw_name)? else {
            continue;
        };
        let out_path = dest_dir.join(&rel_path);
        if is_dir {
            fs::create_dir_all(&out_path).map_err(|e| format!("创建目录失败: {}", e))?;
            continue;
        }

        total_uncompressed = total_uncompressed.saturating_add(uncomp_size);
        if total_uncompressed > MAX_ARCHIVE_UNCOMPRESSED_BYTES {
            return Err("压缩包解压体积超出安全上限 (160 MB)".to_string());
        }

        if local_off + 30 > bytes.len() || bytes[local_off..local_off + 4] != [0x50, 0x4b, 0x03, 0x04] {
            return Err(format!("ZIP 本地文件头损坏: {}", raw_name));
        }
        let lf_name_len = read_u16_le(bytes, local_off + 26)? as usize;
        let lf_extra_len = read_u16_le(bytes, local_off + 28)? as usize;
        let data_start = local_off + 30 + lf_name_len + lf_extra_len;
        let data_end = data_start.saturating_add(comp_size);
        if data_end > bytes.len() {
            return Err(format!("ZIP 文件数据段越界: {}", raw_name));
        }
        let comp_slice = &bytes[data_start..data_end];

        let decoded: Vec<u8> = match method {
            0 => comp_slice.to_vec(),
            8 => {
                let mut decoder = DeflateDecoder::new(comp_slice);
                let mut out = Vec::with_capacity((uncomp_size as usize).min(8 * 1024 * 1024));
                let mut chunk = [0u8; 32 * 1024];
                loop {
                    let n = decoder
                        .read(&mut chunk)
                        .map_err(|e| format!("解压条目 {} 失败: {}", raw_name, e))?;
                    if n == 0 {
                        break;
                    }
                    if (out.len() + n) as u64 > MAX_ARCHIVE_UNCOMPRESSED_BYTES {
                        return Err("压缩包解压体积超出安全上限 (160 MB)".to_string());
                    }
                    out.extend_from_slice(&chunk[..n]);
                }
                out
            }
            other => {
                return Err(format!(
                    "不支持的 ZIP 压缩算法 (method={}) 于条目 {}",
                    other, raw_name
                ));
            }
        };

        if !decoded.is_empty() && expected_crc != 0 {
            let actual_crc = crc32_ieee(&decoded);
            if actual_crc != expected_crc {
                return Err(format!("ZIP 条目 CRC32 校验不匹配: {}", raw_name));
            }
        }

        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建父目录失败: {}", e))?;
        }
        fs::write(&out_path, &decoded)
            .map_err(|e| format!("写入文件 {} 失败: {}", out_path.display(), e))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if (unix_mode & 0o111) != 0 {
                let _ = fs::set_permissions(&out_path, fs::Permissions::from_mode(0o755));
            }
        }
        extracted_files += 1;
    }

    unwrap_single_root_dir(dest_dir)?;
    Ok(extracted_files)
}

fn parse_tar_octal(field: &[u8]) -> u64 {
    let s = String::from_utf8_lossy(field);
    let trimmed = s.trim_matches(|c: char| c == '\0' || c.is_ascii_whitespace());
    if trimmed.is_empty() {
        0
    } else {
        u64::from_str_radix(trimmed, 8).unwrap_or(0)
    }
}

pub fn extract_tar_gz_bytes(bytes: &[u8], dest_dir: &Path) -> Result<usize, String> {
    fs::create_dir_all(dest_dir).map_err(|e| format!("创建解压目录失败: {}", e))?;
    let mut gz = GzDecoder::new(bytes);
    let mut tar_bytes: Vec<u8> = Vec::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = gz
            .read(&mut buf)
            .map_err(|e| format!("Gzip 解压失败: {}", e))?;
        if n == 0 {
            break;
        }
        if (tar_bytes.len() + n) as u64 > MAX_ARCHIVE_UNCOMPRESSED_BYTES {
            return Err("TAR.GZ 解压体积超出安全上限 (160 MB)".to_string());
        }
        tar_bytes.extend_from_slice(&buf[..n]);
    }

    let mut pos = 0usize;
    let mut extracted_files = 0usize;
    let mut next_long_name: Option<String> = None;
    let mut next_pax_path: Option<String> = None;

    while pos + 512 <= tar_bytes.len() {
        let hdr = &tar_bytes[pos..pos + 512];
        pos += 512;
        if hdr.iter().all(|&b| b == 0) {
            break;
        }
        let size = parse_tar_octal(&hdr[124..136]) as usize;
        let typeflag = hdr[156];
        let data_end = pos.saturating_add(size);
        if data_end > tar_bytes.len() {
            return Err("TAR 条目数据越界".to_string());
        }
        let data_slice = &tar_bytes[pos..data_end];
        let padded = (size + 511) & !511;
        pos = pos.saturating_add(padded);

        if typeflag == b'L' {
            let s = String::from_utf8_lossy(data_slice)
                .trim_end_matches('\0')
                .to_string();
            next_long_name = Some(s);
            continue;
        }
        if typeflag == b'x' {
            // Parse PAX `len key=value\n` records for `path=`
            let text = String::from_utf8_lossy(data_slice);
            for line in text.lines() {
                if let Some((_len, kv)) = line.split_once(' ') {
                    if let Some(p) = kv.strip_prefix("path=") {
                        next_pax_path = Some(p.to_string());
                    }
                }
            }
            continue;
        }
        if typeflag == b'g' {
            continue;
        }
        if typeflag == b'1' || typeflag == b'2' {
            return Err("拒绝解压 TAR 软/硬链接条目".to_string());
        }

        let raw_name = if let Some(p) = next_pax_path.take() {
            next_long_name = None;
            p
        } else if let Some(l) = next_long_name.take() {
            l
        } else {
            let name_part = String::from_utf8_lossy(&hdr[0..100])
                .trim_end_matches('\0')
                .to_string();
            let is_ustar = &hdr[257..262] == b"ustar";
            let prefix_part = if is_ustar {
                String::from_utf8_lossy(&hdr[345..500])
                    .trim_end_matches('\0')
                    .to_string()
            } else {
                String::new()
            };
            if prefix_part.is_empty() {
                name_part
            } else {
                format!("{}/{}", prefix_part.trim_end_matches('/'), name_part)
            }
        };

        let Some(rel_path) = sanitize_archive_rel_path(&raw_name)? else {
            continue;
        };
        let out_path = dest_dir.join(&rel_path);
        if typeflag == b'5' || raw_name.ends_with('/') {
            fs::create_dir_all(&out_path).map_err(|e| format!("创建目录失败: {}", e))?;
            continue;
        }
        if typeflag == 0 || typeflag == b'0' {
            extracted_files += 1;
            if extracted_files > MAX_ARCHIVE_FILES {
                return Err(format!("压缩包文件数超出安全上限 ({})", MAX_ARCHIVE_FILES));
            }
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("创建父目录失败: {}", e))?;
            }
            fs::write(&out_path, data_slice)
                .map_err(|e| format!("写入文件 {} 失败: {}", out_path.display(), e))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = parse_tar_octal(&hdr[100..108]) as u32;
                if (mode & 0o111) != 0 {
                    let _ = fs::set_permissions(&out_path, fs::Permissions::from_mode(0o755));
                }
            }
        }
    }

    unwrap_single_root_dir(dest_dir)?;
    Ok(extracted_files)
}

pub fn extract_archive_bytes(filename_hint: &str, bytes: &[u8], dest_dir: &Path) -> Result<usize, String> {
    let lower = filename_hint.to_ascii_lowercase();
    let is_gzip_magic = bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b;
    let is_zip_magic = bytes.len() >= 4 && bytes[0..4] == [0x50, 0x4b, 0x03, 0x04];
    if is_zip_magic || lower.ends_with(".zip") {
        extract_zip_bytes(bytes, dest_dir)
    } else if is_gzip_magic || lower.ends_with(".tgz") || lower.ends_with(".tar.gz") {
        extract_tar_gz_bytes(bytes, dest_dir)
    } else {
        // Probe zip first, then tar.gz
        extract_zip_bytes(bytes, dest_dir).or_else(|_| extract_tar_gz_bytes(bytes, dest_dir))
    }
}

fn unwrap_single_root_dir(dest_dir: &Path) -> Result<(), String> {
    let entries: Vec<PathBuf> = fs::read_dir(dest_dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| n != "__MACOSX" && n != ".DS_Store")
                .unwrap_or(true)
        })
        .collect();
    if entries.len() != 1 || !entries[0].is_dir() {
        return Ok(());
    }
    let single = &entries[0];
    // Do not unwrap if the single child is a known sub-folder of an already-flat plugin (e.g. `skills` or `bin`)
    let child_name = single
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(
        child_name.as_str(),
        "skills" | "bin" | "engine" | "src" | "dist" | ".agents"
    ) {
        return Ok(());
    }
    let tmp_unwrap = dest_dir.with_extension("unwrap_tmp");
    let _ = fs::remove_dir_all(&tmp_unwrap);
    fs::rename(single, &tmp_unwrap).map_err(|e| format!("解包顶层目录失败: {}", e))?;
    for sub in fs::read_dir(&tmp_unwrap)
        .map_err(|e| e.to_string())?
        .flatten()
    {
        let target = dest_dir.join(sub.file_name());
        if target.exists() {
            if target.is_dir() {
                let _ = fs::remove_dir_all(&target);
            } else {
                let _ = fs::remove_file(&target);
            }
        }
        fs::rename(sub.path(), target).map_err(|e| format!("移动文件失败: {}", e))?;
    }
    let _ = fs::remove_dir_all(&tmp_unwrap);
    Ok(())
}

/// Packages a local plugin directory into a distributable `.zip` archive (skipping `.git`,
/// `node_modules`, `target`, `__pycache__`, `.venv`) and returns `(zip_path, sha256, index_entry)`.
pub fn pack_plugin_dir_to_zip(
    plugin_dir: &Path,
    out_zip_opt: Option<&Path>,
) -> Result<Value, McpError> {
    if !plugin_dir.is_dir() {
        return Err(McpError::not_found(format!(
            "插件目录不存在: {}",
            plugin_dir.display()
        )));
    }
    let inspected = inspect_plugin_directory(plugin_dir, None)?;
    let (primary_id, primary_cfg) = inspected
        .first()
        .ok_or_else(|| McpError::bad_request("未识别到有效插件清单"))?;
    let ver = primary_cfg
        .get("version")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("0.1.0");
    let out_zip = match out_zip_opt {
        Some(p) => p.to_path_buf(),
        None => plugin_dir.join(format!("{}-v{}.zip", primary_id, ver.trim_start_matches('v'))),
    };
    let canon_out = out_zip.canonicalize().ok();

    let mut files_to_pack: Vec<(String, Vec<u8>)> = Vec::new();
    fn collect_files(
        root: &Path,
        cur: &Path,
        skip_out: Option<&Path>,
        raw_out: &Path,
        acc: &mut Vec<(String, Vec<u8>)>,
    ) -> Result<(), String> {
        let rd = fs::read_dir(cur).map_err(|e| e.to_string())?;
        let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
        entries.sort();
        for p in entries {
            let fname = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if matches!(
                fname,
                ".git" | "node_modules" | "target" | "__pycache__" | ".venv" | "venv" | ".DS_Store"
            ) || fname.ends_with(".zip") && p == raw_out
            {
                continue;
            }
            if let (Some(co), Ok(cp)) = (skip_out, p.canonicalize()) {
                if co == cp {
                    continue;
                }
            }
            if p.is_dir() {
                collect_files(root, &p, skip_out, raw_out, acc)?;
            } else if p.is_file() {
                let rel = p
                    .strip_prefix(root)
                    .map_err(|e| e.to_string())?
                    .to_string_lossy()
                    .replace('\\', "/");
                let data = fs::read(&p).map_err(|e| format!("读取 {} 失败: {}", rel, e))?;
                acc.push((rel, data));
            }
        }
        Ok(())
    }
    collect_files(
        plugin_dir,
        plugin_dir,
        canon_out.as_deref(),
        &out_zip,
        &mut files_to_pack,
    )
    .map_err(McpError::internal)?;

    if files_to_pack.is_empty() {
        return Err(McpError::bad_request("插件目录中没有可打包的文件"));
    }

    let zip_bytes = build_zip_archive_bytes(&files_to_pack).map_err(McpError::internal)?;
    if let Some(parent) = out_zip.parent() {
        let _ = fs::create_dir_all(parent);
    }
    fs::write(&out_zip, &zip_bytes)
        .map_err(|e| McpError::internal(format!("写入 ZIP 文件失败: {}", e)))?;
    let sha256 = sha256_bytes_hex(&zip_bytes);

    let index_snippet = json!({
        "id": primary_id,
        "name": primary_cfg.get("label").and_then(|v| v.as_str()).unwrap_or(primary_id),
        "description": primary_cfg.get("description").and_then(|v| v.as_str()).unwrap_or(""),
        "author": primary_cfg.get("author").and_then(|v| v.as_str()).unwrap_or(""),
        "version": ver,
        "repo": "owner/repo",
        "sha256": sha256,
        "tags": primary_cfg.get("tags").cloned().unwrap_or_else(|| json!(["mcp", "ui"])),
    });

    Ok(json!({
        "ok": true,
        "plugin_id": primary_id,
        "version": ver,
        "zip_path": norm_slash(&out_zip),
        "size_bytes": zip_bytes.len(),
        "file_count": files_to_pack.len(),
        "sha256": sha256,
        "index_entry": index_snippet,
    }))
}

pub fn build_zip_archive_bytes(entries: &[(String, Vec<u8>)]) -> Result<Vec<u8>, String> {
    let mut out: Vec<u8> = Vec::new();
    struct CdRec {
        name_bytes: Vec<u8>,
        crc: u32,
        comp_len: u32,
        uncomp_len: u32,
        local_off: u32,
    }
    let mut cd_records: Vec<CdRec> = Vec::with_capacity(entries.len());

    for (rel, raw_data) in entries {
        let name_bytes = rel.replace('\\', "/").into_bytes();
        let crc = crc32_ieee(raw_data);
        let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
        encoder
            .write_all(raw_data)
            .map_err(|e| format!("压缩 {} 失败: {}", rel, e))?;
        let comp_data = encoder
            .finish()
            .map_err(|e| format!("完成压缩 {} 失败: {}", rel, e))?;

        let local_off = out.len() as u32;
        let comp_len = comp_data.len() as u32;
        let uncomp_len = raw_data.len() as u32;
        let name_len = name_bytes.len() as u16;

        // Local file header (0x04034b50), UTF-8 flag (0x0800), method=8 (Deflate)
        out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0x0800u16.to_le_bytes());
        out.extend_from_slice(&8u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&comp_len.to_le_bytes());
        out.extend_from_slice(&uncomp_len.to_le_bytes());
        out.extend_from_slice(&name_len.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&name_bytes);
        out.extend_from_slice(&comp_data);

        cd_records.push(CdRec {
            name_bytes,
            crc,
            comp_len,
            uncomp_len,
            local_off,
        });
    }

    let cd_offset = out.len() as u32;
    for rec in &cd_records {
        let name_len = rec.name_bytes.len() as u16;
        out.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0x0800u16.to_le_bytes());
        out.extend_from_slice(&8u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&rec.crc.to_le_bytes());
        out.extend_from_slice(&rec.comp_len.to_le_bytes());
        out.extend_from_slice(&rec.uncomp_len.to_le_bytes());
        out.extend_from_slice(&name_len.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&rec.local_off.to_le_bytes());
        out.extend_from_slice(&rec.name_bytes);
    }
    let cd_size = (out.len() as u32).saturating_sub(cd_offset);
    let count_u16 = cd_records.len() as u16;
    out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&count_u16.to_le_bytes());
    out.extend_from_slice(&count_u16.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    Ok(out)
}

// =========================================================================
// Plugin Directory Inspection, `${PLUGIN_DIR}` Resolution & Skill Discovery
// =========================================================================

fn discover_bridge_script(dir: &Path) -> Option<PathBuf> {
    for rel in ["bridge.py", "engine/bridge.py"] {
        let c = dir.join(rel);
        if c.is_file() {
            return Some(c);
        }
    }
    for sub in [dir.to_path_buf(), dir.join("engine")] {
        if let Ok(rd) = fs::read_dir(&sub) {
            for ent in rd.flatten() {
                let p = ent.path();
                if p.is_file() {
                    if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                        let lower = name.to_ascii_lowercase();
                        if lower.ends_with("_bridge.py") || lower.ends_with("-bridge.py") {
                            return Some(p);
                        }
                    }
                }
            }
        }
    }
    None
}

fn discover_client_script(dir: &Path, pkg_val: Option<&Value>) -> Option<PathBuf> {
    if let Some(pkg) = pkg_val {
        if let Some(exp_client) = pkg
            .get("exports")
            .and_then(|e| e.get("./client"))
            .and_then(|v| {
                v.as_str()
                    .or_else(|| v.get("default").and_then(|d| d.as_str()))
            })
        {
            let clean = exp_client.trim_start_matches("./");
            let candidate = dir.join(clean);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    for rel in ["client.js", "dsh-plugin/client.js", "dist/client.js"] {
        let c = dir.join(rel);
        if c.is_file() {
            return Some(c);
        }
    }
    None
}

pub fn discover_bundled_skill_files(plugin_dir: &Path) -> Vec<(String, PathBuf)> {
    let mut found: Vec<(String, PathBuf)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    // 1. `<plugin_dir>/skills/<skill_name>/SKILL.md`
    let skills_dir = plugin_dir.join("skills");
    if skills_dir.is_dir() {
        let direct = skills_dir.join("SKILL.md");
        if direct.is_file() {
            let fallback = plugin_dir
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("plugin-skill")
                .to_string();
            seen.insert(fallback.clone());
            found.push((fallback, skills_dir.clone()));
        }
        if let Ok(rd) = fs::read_dir(&skills_dir) {
            let mut subdirs: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
            subdirs.sort();
            for sub in subdirs {
                if sub.is_dir() && (sub.join("SKILL.md").is_file() || sub.join("skill.md").is_file())
                {
                    let name = sub
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("skill")
                        .to_string();
                    if seen.insert(name.clone()) {
                        found.push((name, sub));
                    }
                }
            }
        }
    }

    // 2. `<plugin_dir>/.agents/skills/<skill_name>/SKILL.md` (exclude scaffolding dev-only skills)
    let agents_skills = plugin_dir.join(".agents").join("skills");
    if agents_skills.is_dir() {
        if let Ok(rd) = fs::read_dir(&agents_skills) {
            let mut subdirs: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
            subdirs.sort();
            for sub in subdirs {
                if !sub.is_dir() {
                    continue;
                }
                let name = sub
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .to_string();
                if matches!(
                    name.as_str(),
                    "" | "orlo-plugin-dev" | "workflow-plugin-dev" | "dsh-plugin-ui"
                ) {
                    continue;
                }
                if (sub.join("SKILL.md").is_file() || sub.join("skill.md").is_file())
                    && seen.insert(name.clone())
                {
                    found.push((name, sub));
                }
            }
        }
    }
    found
}

/// Returns `(plugin_id, skill_entry_dir)` for every enabled external/installed plugin so
/// `skills::discover_skills_for_workspace` automatically mounts them!
pub fn enabled_plugin_skill_dirs(data_dir: &Path) -> Vec<(String, PathBuf)> {
    let tools = crate::mcp::load_tools_merged(data_dir);
    let mut out: Vec<(String, PathBuf)> = Vec::new();
    for (tid, cfg) in tools {
        if tid == "orlo-runtime" {
            continue;
        }
        let enabled = cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
        if !enabled {
            continue;
        }
        let plugin_dir_opt = resolve_plugin_root_dir(data_dir, &cfg);
        if let Some(pdir) = plugin_dir_opt {
            if pdir.is_dir() {
                for (_sk_name, sk_dir) in discover_bundled_skill_files(&pdir) {
                    out.push((tid.clone(), sk_dir));
                }
            }
        }
    }
    out
}

pub fn resolve_plugin_root_dir(data_dir: &Path, cfg: &Value) -> Option<PathBuf> {
    if let Some(inst_dir) = cfg
        .get("_install")
        .and_then(|m| m.get("install_dir"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let p = PathBuf::from(inst_dir);
        let abs = if p.is_absolute() { p } else { data_dir.join(p) };
        if abs.is_dir() {
            return Some(abs);
        }
    }
    for key in ["client_script", "bridge_script"] {
        if let Some(raw) = cfg.get(key).and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
            let p = PathBuf::from(raw);
            let abs = if p.is_absolute() { p } else { data_dir.join(p) };
            if let Some(parent) = abs.parent() {
                if parent.file_name().and_then(|n| n.to_str()) == Some("engine")
                    || parent.file_name().and_then(|n| n.to_str()) == Some("dsh-plugin")
                {
                    if let Some(grand) = parent.parent() {
                        return Some(grand.to_path_buf());
                    }
                }
                return Some(parent.to_path_buf());
            }
        }
    }
    None
}

fn expand_plugin_dir_macros_in_entry(obj: &mut Map<String, Value>, plugin_dir: &Path) {
    let dir_slash = norm_slash(&fs::canonicalize(plugin_dir).unwrap_or_else(|_| plugin_dir.to_path_buf()));
    let resolve_rel_file = |raw: &str| -> String {
        let expanded = raw.trim().replace("${PLUGIN_DIR}", &dir_slash);
        let p = PathBuf::from(&expanded);
        if !p.is_absolute() && !expanded.contains("://") {
            let joined = plugin_dir.join(&p);
            if joined.exists() {
                return norm_slash(&fs::canonicalize(&joined).unwrap_or(joined));
            }
        }
        expanded
    };

    for field in ["bridge_script", "client_script", "uartd_bin"] {
        if let Some(raw) = obj.get(field).and_then(|v| v.as_str()).map(String::from) {
            if !raw.trim().is_empty() {
                obj.insert(field.to_string(), json!(resolve_rel_file(&raw)));
            }
        }
    }
    if let Some(Value::Object(ui_obj)) = obj.get_mut("ui") {
        if let Some(raw) = ui_obj.get("client_script").and_then(|v| v.as_str()).map(String::from) {
            if !raw.trim().is_empty() {
                ui_obj.insert("client_script".to_string(), json!(resolve_rel_file(&raw)));
            }
        }
    }
    if let Some(Value::Object(mcp_obj)) = obj.get_mut("mcp") {
        if let Some(cmd) = mcp_obj.get("command").and_then(|v| v.as_str()).map(String::from) {
            let expanded = cmd.trim().replace("${PLUGIN_DIR}", &dir_slash);
            let p = PathBuf::from(&expanded);
            let final_cmd = if !p.is_absolute() && (expanded.contains('/') || expanded.contains('\\') || plugin_dir.join(&p).is_file()) {
                let joined = plugin_dir.join(&p);
                if joined.is_file() {
                    norm_slash(&fs::canonicalize(&joined).unwrap_or(joined))
                } else {
                    expanded
                }
            } else {
                expanded
            };
            mcp_obj.insert("command".to_string(), json!(final_cmd));
        }
        if let Some(Value::Array(args)) = mcp_obj.get_mut("args") {
            for arg in args.iter_mut() {
                if let Some(s) = arg.as_str() {
                    let expanded = s.replace("${PLUGIN_DIR}", &dir_slash);
                    let p = PathBuf::from(&expanded);
                    let resolved = if !p.is_absolute()
                        && !expanded.starts_with('-')
                        && (expanded.ends_with(".mjs")
                            || expanded.ends_with(".js")
                            || expanded.ends_with(".py")
                            || expanded.ends_with(".exe"))
                        && plugin_dir.join(&p).is_file()
                    {
                        norm_slash(
                            &fs::canonicalize(plugin_dir.join(&p))
                                .unwrap_or_else(|_| plugin_dir.join(&p)),
                        )
                    } else {
                        expanded
                    };
                    *arg = json!(resolved);
                }
            }
        }
        if let Some(Value::Object(env_obj)) = mcp_obj.get_mut("env") {
            for val in env_obj.values_mut() {
                if let Some(s) = val.as_str() {
                    *val = json!(s.replace("${PLUGIN_DIR}", &dir_slash));
                }
            }
        }
    }
}

fn merge_overlay_fields(target: &mut Map<String, Value>, overlay: &Map<String, Value>) {
    for (k, v) in overlay {
        if matches!(k.as_str(), "tool_id" | "id" | "_install") {
            continue;
        }
        match (target.get_mut(k), v) {
            (Some(Value::Object(t_sub)), Value::Object(o_sub)) => {
                merge_overlay_fields(t_sub, o_sub);
            }
            (None, _) => {
                target.insert(k.clone(), v.clone());
            }
            (Some(cur), _) if cur.is_null() => {
                target.insert(k.clone(), v.clone());
            }
            _ => {
                target.insert(k.clone(), v.clone());
            }
        }
    }
}

pub fn inspect_plugin_directory(
    plugin_dir: &Path,
    overlay_opt: Option<&Value>,
) -> Result<Vec<(String, Map<String, Value>)>, McpError> {
    let manifest_candidates = [
        plugin_dir.join("plugin.json"),
        plugin_dir.join("orlo-plugin.json"),
        plugin_dir.join("manifest.json"),
        plugin_dir.join("tools.json"),
    ];
    let pkg_val = fs::read_to_string(plugin_dir.join("package.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok());

    let mut entries: Vec<(String, Map<String, Value>)> = Vec::new();

    if let Some(mf) = manifest_candidates.into_iter().find(|c| c.is_file()) {
        let text = fs::read_to_string(&mf)
            .map_err(|e| McpError::bad_request(format!("读取插件清单失败: {}", e)))?;
        let val: Value = serde_json::from_str(text.trim())
            .map_err(|e| McpError::bad_request(format!("插件清单 JSON 解析失败: {}", e)))?;
        if let Some(tools_obj) = val.get("tools").and_then(|v| v.as_object()) {
            for (tid, cfg) in tools_obj {
                if tid != "orlo-runtime" {
                    if let Some(obj) = cfg.as_object() {
                        let valid_id = validate_plugin_id(tid)?;
                        entries.push((valid_id, obj.clone()));
                    }
                }
            }
        } else if let Some(arr) = val.as_array() {
            for item in arr {
                if let Some(obj) = item.as_object() {
                    let raw_id = obj
                        .get("tool_id")
                        .or_else(|| obj.get("id"))
                        .or_else(|| obj.get("name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if !raw_id.is_empty() && raw_id != "orlo-runtime" {
                        let valid_id = validate_plugin_id(&slugify_plugin_id(raw_id))?;
                        entries.push((valid_id, obj.clone()));
                    }
                }
            }
        } else if let Some(obj) = val.as_object() {
            let raw_id = obj
                .get("tool_id")
                .or_else(|| obj.get("id"))
                .or_else(|| obj.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !raw_id.is_empty() {
                let valid_id = validate_plugin_id(&slugify_plugin_id(raw_id))?;
                entries.push((valid_id, obj.clone()));
            }
        }
    } else if let Some(orlo_cfg) = pkg_val
        .as_ref()
        .and_then(|p| p.get("orlo"))
        .and_then(|o| o.as_object())
    {
        let raw_id = orlo_cfg
            .get("id")
            .or_else(|| orlo_cfg.get("tool_id"))
            .or_else(|| pkg_val.as_ref().and_then(|p| p.get("name")))
            .and_then(|v| v.as_str())
            .unwrap_or("custom-plugin");
        let valid_id = validate_plugin_id(&slugify_plugin_id(raw_id))?;
        entries.push((valid_id, orlo_cfg.clone()));
    } else {
        // Auto-discover from `package.json` (`exports["./client"]` / `bin`) + `client.js` + `*_bridge.py` + `bin/*.exe`
        let client_js = discover_client_script(plugin_dir, pkg_val.as_ref());
        let bridge_py = discover_bridge_script(plugin_dir);
        let skills = discover_bundled_skill_files(plugin_dir);

        // Detect Node MCP bin script (`bin/mcp-*.mjs` or single `mcp_server.mjs`)
        let mut discovered_mcp: Option<Value> = None;
        if plugin_dir.join("mcp_server.mjs").is_file() {
            discovered_mcp = Some(json!({
                "command": "node",
                "args": ["${PLUGIN_DIR}/mcp_server.mjs"],
                "env": {}
            }));
        } else if let Some(bin_obj) = pkg_val.as_ref().and_then(|p| p.get("bin")).and_then(|b| b.as_object()) {
            for (_bname, bpath) in bin_obj {
                if let Some(rel) = bpath.as_str() {
                    let clean = rel.trim_start_matches("./");
                    if (clean.contains("mcp") || bin_obj.len() == 1)
                        && (clean.ends_with(".mjs") || clean.ends_with(".js"))
                        && plugin_dir.join(clean).is_file()
                    {
                        discovered_mcp = Some(json!({
                            "command": "node",
                            "args": [format!("${{PLUGIN_DIR}}/{}", clean)],
                            "env": {}
                        }));
                        break;
                    }
                }
            }
        }

        if client_js.is_none()
            && bridge_py.is_none()
            && discovered_mcp.is_none()
            && skills.is_empty()
            && overlay_opt.is_none()
        {
            return Err(McpError::bad_request(
                "未在插件包中找到 plugin.json、client.js、*_bridge.py、mcp_server.mjs 或 skills/SKILL.md",
            ));
        }

        let folder_name = plugin_dir
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("custom-plugin");
        let raw_name = pkg_val
            .as_ref()
            .and_then(|p| p.get("name").and_then(|v| v.as_str()))
            .unwrap_or(folder_name);
        let valid_id = validate_plugin_id(&slugify_plugin_id(raw_name))?;
        let mut obj = Map::new();
        obj.insert("enabled".to_string(), json!(true));
        obj.insert(
            "label".to_string(),
            json!(pkg_val
                .as_ref()
                .and_then(|p| p.get("displayName").or_else(|| p.get("name")))
                .and_then(|v| v.as_str())
                .unwrap_or(folder_name)),
        );
        obj.insert(
            "description".to_string(),
            json!(pkg_val
                .as_ref()
                .and_then(|p| p.get("description"))
                .and_then(|v| v.as_str())
                .unwrap_or("外部安装的扩展插件")),
        );
        if let Some(cs) = client_js {
            obj.insert("client_script".to_string(), json!(norm_slash(&cs)));
            obj.insert(
                "ui".to_string(),
                json!({
                    "surface": ["split_pane", "dock", "floating", "inline"],
                    "renderer": "client_js",
                    "dock_enabled": true,
                    "split_pane_enabled": true,
                    "bubble_enabled": false,
                    "default_width": 980,
                    "default_height": 640
                }),
            );
        }
        if let Some(bp) = bridge_py {
            obj.insert("bridge_script".to_string(), json!(norm_slash(&bp)));
        }
        if let Some(mcp_v) = discovered_mcp {
            obj.insert("mcp".to_string(), mcp_v);
        }
        entries.push((valid_id, obj));
    }

    if entries.is_empty() {
        return Err(McpError::bad_request("插件清单中未解析到有效的插件定义"));
    }

    let bundled_skill_names: Vec<String> = discover_bundled_skill_files(plugin_dir)
        .into_iter()
        .map(|(n, _)| n)
        .collect();

    for (_tid, obj) in entries.iter_mut() {
        obj.remove("tool_id");
        obj.remove("id");
        if let Some(pkg) = pkg_val.as_ref() {
            if !obj.contains_key("version") {
                if let Some(v) = pkg.get("version").and_then(|v| v.as_str()) {
                    obj.insert("version".to_string(), json!(v));
                }
            }
            if !obj.contains_key("author") {
                if let Some(a) = pkg.get("author").and_then(|v| {
                    v.as_str()
                        .or_else(|| v.get("name").and_then(|n| n.as_str()))
                }) {
                    obj.insert("author".to_string(), json!(a));
                }
            }
            if !obj.contains_key("homepage") {
                if let Some(h) = pkg.get("homepage").and_then(|v| v.as_str()) {
                    obj.insert("homepage".to_string(), json!(h));
                }
            }
        }
        if let Some(Value::Object(ov_map)) = overlay_opt {
            merge_overlay_fields(obj, ov_map);
        }
        if obj.get("client_script").is_none() {
            if let Some(cs) = discover_client_script(plugin_dir, pkg_val.as_ref()) {
                obj.insert("client_script".to_string(), json!(norm_slash(&cs)));
            }
        }
        if obj.get("bridge_script").is_none() {
            if let Some(bp) = discover_bridge_script(plugin_dir) {
                obj.insert("bridge_script".to_string(), json!(norm_slash(&bp)));
            }
        }
        expand_plugin_dir_macros_in_entry(obj, plugin_dir);
        if !bundled_skill_names.is_empty() {
            obj.insert("bundled_skills".to_string(), json!(bundled_skill_names));
        }
    }

    Ok(entries)
}

// =========================================================================
// HTTP Download Helper with 3-Tier GitHub Auth & Cross-Host Redirect Safety
// =========================================================================

fn resolve_initial_github_token(data_dir: &Path) -> Option<String> {
    if let Some(custom) = load_custom_token(data_dir) {
        return Some(custom);
    }
    for env_key in ["ORLO_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"] {
        if let Ok(val) = std::env::var(env_key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(60))
        .connect_timeout(Duration::from_secs(12))
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {}", e))
}

async fn http_get_bytes_with_github_auth(
    data_dir: &Path,
    initial_url: &str,
    accept_octet_stream: bool,
) -> Result<Vec<u8>, String> {
    let client = build_http_client()?;
    let mut token = resolve_initial_github_token(data_dir);
    let mut tried_gh_cli = false;

    'auth_retry: loop {
        let mut current_url =
            Url::parse(initial_url).map_err(|e| format!("无效的下载 URL {}: {}", initial_url, e))?;
        let origin_host = current_url.host_str().unwrap_or("").to_ascii_lowercase();

        for _hop in 0..=MAX_REDIRECT_HOPS {
            let cur_host = current_url.host_str().unwrap_or("").to_ascii_lowercase();
            let same_origin = !origin_host.is_empty() && cur_host == origin_host;
            let is_github_host =
                cur_host == "api.github.com" || cur_host == "github.com" || cur_host == "raw.githubusercontent.com";

            let mut req = client
                .get(current_url.clone())
                .header(reqwest::header::USER_AGENT, USER_AGENT);
            if accept_octet_stream && cur_host == "api.github.com" && current_url.path().contains("/releases/assets/") {
                req = req.header(reqwest::header::ACCEPT, "application/octet-stream");
            } else if cur_host == "api.github.com" && !current_url.path().contains("/zipball/") {
                req = req.header(reqwest::header::ACCEPT, "application/vnd.github+json");
            }
            if (same_origin || is_github_host) && token.is_some() {
                req = req.bearer_auth(token.as_deref().unwrap_or(""));
            }

            let resp = req
                .send()
                .await
                .map_err(|e| format!("网络请求失败 ({}): {}", current_url, e))?;
            let status = resp.status();

            if status.is_redirection() {
                let loc = resp
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| "重定向响应缺少 Location 头".to_string())?;
                current_url = current_url
                    .join(loc)
                    .map_err(|e| format!("重定向 URL 解析失败: {}", e))?;
                continue;
            }

            if matches!(status.as_u16(), 401 | 403 | 404) && is_github_host && !tried_gh_cli {
                tried_gh_cli = true;
                if let Some(gh_tok) = probe_gh_cli_token().await {
                    if Some(gh_tok.as_str()) != token.as_deref() {
                        token = Some(gh_tok);
                        continue 'auth_retry;
                    }
                }
            }

            if !status.is_success() {
                return Err(format!("请求 {} 返回 HTTP {}", current_url, status.as_u16()));
            }

            let bytes = resp
                .bytes()
                .await
                .map_err(|e| format!("读取响应数据失败: {}", e))?;
            if bytes.len() > MAX_DOWNLOAD_BYTES {
                return Err("下载文件超过 96 MB 安全上限".to_string());
            }
            return Ok(bytes.to_vec());
        }
        return Err("重定向次数过多".to_string());
    }
}

// =========================================================================
// Wildcard Asset Matcher & GitHub Release Resolution
// =========================================================================

fn glob_match_ci(pattern: &str, text: &str) -> bool {
    let p = pattern.trim().to_ascii_lowercase();
    let t = text.trim().to_ascii_lowercase();
    if p.is_empty() || p == "*" {
        return true;
    }
    let parts: Vec<&str> = p.split('*').collect();
    if parts.len() == 1 {
        return p == t;
    }
    let mut idx = 0usize;
    for (i, part) in parts.iter().enumerate() {
        if part.is_empty() {
            continue;
        }
        if i == 0 && !p.starts_with('*') {
            if !t.starts_with(part) {
                return false;
            }
            idx = part.len();
        } else if i == parts.len() - 1 && !p.ends_with('*') {
            return t[idx..].ends_with(part);
        } else if let Some(pos) = t[idx..].find(part) {
            idx += pos + part.len();
        } else {
            return false;
        }
    }
    true
}

fn current_os_keywords() -> &'static [&'static str] {
    #[cfg(target_os = "windows")]
    {
        &["win32-x64", "windows-x64", "win-x64", "win64", "windows", "win32"]
    }
    #[cfg(target_os = "macos")]
    {
        &["darwin-arm64", "darwin-x64", "macos", "darwin", "apple"]
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        &["linux-x64", "linux-gnu", "linux"]
    }
}

fn other_os_keywords() -> &'static [&'static str] {
    #[cfg(target_os = "windows")]
    {
        &["darwin", "macos", "apple", "linux"]
    }
    #[cfg(target_os = "macos")]
    {
        &["win32", "windows", "win64", "linux"]
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        &["win32", "windows", "win64", "darwin", "macos"]
    }
}

fn is_archive_name(name: &str) -> bool {
    let l = name.to_ascii_lowercase();
    l.ends_with(".zip") || l.ends_with(".tgz") || l.ends_with(".tar.gz")
}

struct SelectedReleaseAssets {
    #[allow(dead_code)]
    tag: String,
    version: String,
    primary_name: String,
    primary_url: String,
    primary_sha256: Option<String>,
    companion_name: Option<String>,
    companion_url: Option<String>,
    sums_url: Option<String>,
}

fn select_plugin_assets_from_release(
    repo: &str,
    rel_json: &Value,
    asset_pattern: Option<&str>,
    companion_pattern: Option<&str>,
    api_base: &str,
) -> SelectedReleaseAssets {
    let tag = rel_json
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or("main")
        .to_string();
    let version = normalize_version_tag(&tag);
    let repo_short = repo.rsplit('/').next().unwrap_or(repo).to_ascii_lowercase();
    let assets = rel_json
        .get("assets")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let sums_url = assets.iter().find_map(|a| {
        let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let low = name.to_ascii_lowercase();
        if low.contains("sha256") && low.ends_with(".txt") {
            a.get("url")
                .or_else(|| a.get("browser_download_url"))
                .and_then(|v| v.as_str())
                .map(String::from)
        } else {
            None
        }
    });

    let extract_asset_url = |a: &Value| -> String {
        a.get("url")
            .or_else(|| a.get("browser_download_url"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let extract_digest_sha = |a: &Value| -> Option<String> {
        a.get("digest")
            .and_then(|v| v.as_str())
            .and_then(|d| d.strip_prefix("sha256:"))
            .map(|h| h.trim().to_ascii_lowercase())
            .filter(|h| h.len() == 64)
    };

    let archive_assets: Vec<&Value> = assets
        .iter()
        .filter(|a| {
            let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
            is_archive_name(name)
        })
        .collect();

    // Pick primary package archive:
    // 1. Explicit `asset_pattern` if provided
    // 2. Archive starting with `<repo_name>-` or containing `plugin` (prefer `.zip` over `.tgz`)
    // 3. OS-matched archive not belonging to another OS
    let mut chosen_primary: Option<&Value> = None;
    if let Some(pat) = asset_pattern.map(str::trim).filter(|s| !s.is_empty()) {
        chosen_primary = archive_assets.iter().copied().find(|a| {
            let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
            glob_match_ci(pat, name)
        });
    }
    if chosen_primary.is_none() {
        let mut scored: Vec<(i32, &Value)> = archive_assets
            .iter()
            .copied()
            .filter_map(|a| {
                let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let low = name.to_ascii_lowercase();
                if other_os_keywords().iter().any(|kw| low.contains(kw)) {
                    return None;
                }
                let mut score = 10;
                if low.starts_with(&format!("{}-", repo_short)) || low.starts_with(&format!("{}_", repo_short)) {
                    score += 40;
                }
                if low.contains("orlo") || low.contains("plugin") {
                    score += 25;
                }
                if current_os_keywords().iter().any(|kw| low.contains(kw)) {
                    score += 15;
                }
                if low.ends_with(".zip") {
                    score += 8;
                }
                Some((score, a))
            })
            .collect();
        scored.sort_by(|a, b| b.0.cmp(&a.0));
        chosen_primary = scored.first().map(|(_, a)| *a);
    }

    let mut companion_name = None;
    let mut companion_url = None;
    if let Some(cpat) = companion_pattern.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(ca) = archive_assets.iter().copied().find(|a| {
            let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
            glob_match_ci(cpat, name)
        }) {
            companion_name = ca.get("name").and_then(|v| v.as_str()).map(String::from);
            companion_url = Some(extract_asset_url(ca));
        }
    } else if let Some(pri) = chosen_primary {
        // Auto-detect OS-specific binary companion zip (e.g. `uartd-win32-x64.zip` alongside `serialkit-0.3.5.tgz`)
        let pri_name = pri.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(ca) = archive_assets.iter().copied().find(|a| {
            let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let low = name.to_ascii_lowercase();
            name != pri_name && current_os_keywords().iter().any(|kw| low.contains(kw))
        }) {
            companion_name = ca.get("name").and_then(|v| v.as_str()).map(String::from);
            companion_url = Some(extract_asset_url(ca));
        }
    }

    if let Some(pri) = chosen_primary {
        SelectedReleaseAssets {
            tag,
            version,
            primary_name: pri
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("plugin.zip")
                .to_string(),
            primary_url: extract_asset_url(pri),
            primary_sha256: extract_digest_sha(pri),
            companion_name,
            companion_url,
            sums_url,
        }
    } else {
        let zipball_url = rel_json
            .get("zipball_url")
            .and_then(|v| v.as_str())
            .map(String::from)
            .unwrap_or_else(|| {
                format!(
                    "{}/repos/{}/zipball/{}",
                    api_base.trim_end_matches('/'),
                    repo,
                    tag
                )
            });
        SelectedReleaseAssets {
            primary_name: format!("{}-{}.zip", repo_short, tag),
            primary_url: zipball_url,
            primary_sha256: None,
            tag,
            version,
            companion_name: None,
            companion_url: None,
            sums_url: None,
        }
    }
}

// =========================================================================
// Core Plugin Lifecycle: Install, Update Check, Upgrade, Remove & Scaffold
// =========================================================================

fn parse_source_repo_and_version(raw: &str, explicit_ver: Option<&str>) -> Option<(String, Option<String>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let low = trimmed.to_ascii_lowercase();
    if low.ends_with(".zip") || low.ends_with(".tgz") || low.ends_with(".tar.gz") {
        return None;
    }
    if Path::new(trimmed).exists() {
        return None;
    }
    let stripped = trimmed
        .strip_prefix("github:")
        .or_else(|| trimmed.strip_prefix("gh:"))
        .unwrap_or(trimmed);
    let (repo_part, ver_part) = if !stripped.contains("://") {
        if let Some((r, v)) = stripped.split_once('@') {
            (r.trim(), Some(v.trim().to_string()))
        } else {
            (stripped, None)
        }
    } else {
        (stripped, None)
    };
    let repo = parse_github_repo(repo_part)?;
    let eff_ver = explicit_ver
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or(ver_part.filter(|s| !s.is_empty()));
    Some((repo, eff_ver))
}

pub async fn install_plugin(
    data_dir: &Path,
    req: PluginInstallRequest,
) -> Result<Value, McpError> {
    install_plugin_with_api_base(data_dir, req, DEFAULT_API_BASE).await
}

pub async fn install_plugin_with_api_base(
    data_dir: &Path,
    req: PluginInstallRequest,
    api_base: &str,
) -> Result<Value, McpError> {
    let src = req.source.trim();
    if src.is_empty() {
        return Err(McpError::bad_request(
            "请提供插件来源（GitHub 仓库 owner/repo、Release .zip 链接或本地路径）",
        ));
    }

    // Case A: Existing local directory (link in place without copying into `.state/plugins`)
    let local_path = PathBuf::from(src);
    if local_path.is_dir() {
        let canon_dir = fs::canonicalize(&local_path).unwrap_or(local_path);
        let entries = inspect_plugin_directory(&canon_dir, req.plugin_overlay.as_ref())?;
        let installed_ids = persist_installed_entries(
            data_dir,
            entries,
            &canon_dir,
            false,
            "local_dir",
            None,
            None,
            None,
            None,
            None,
            req.enable,
        )?;
        crate::skills::invalidate_skills_cache();
        return Ok(json!({
            "ok": true,
            "installed_ids": installed_ids,
            "source_kind": "local_dir",
            "install_dir": norm_slash(&canon_dir),
        }));
    }

    let managed_root = managed_plugins_root(data_dir);
    fs::create_dir_all(&managed_root)
        .map_err(|e| McpError::internal(format!("创建托管插件目录失败: {}", e)))?;
    let staging_dir = managed_root.join(format!(".staging-{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&staging_dir)
        .map_err(|e| McpError::internal(format!("创建临时解压目录失败: {}", e)))?;

    let install_outcome: Result<(String, Option<String>, Option<String>, Option<String>, Option<String>, String), McpError> = async {
        // Case B: Local `.zip` / `.tgz` / `.tar.gz` archive file
        if local_path.is_file() {
            let bytes = fs::read(&local_path)
                .map_err(|e| McpError::bad_request(format!("读取本地压缩包失败: {}", e)))?;
            let actual_sha = sha256_bytes_hex(&bytes);
            if let Some(exp) = req.sha256.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if !actual_sha.eq_ignore_ascii_case(exp) {
                    return Err(McpError::bad_request(format!(
                        "SHA-256 校验失败（期望 {}，实际 {}）",
                        exp, actual_sha
                    )));
                }
            }
            let fname = local_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("plugin.zip")
                .to_string();
            extract_archive_bytes(&fname, &bytes, &staging_dir)
                .map_err(McpError::bad_request)?;
            return Ok((
                "archive".to_string(),
                None,
                req.version.clone(),
                Some(fname),
                Some(norm_slash(&local_path)),
                actual_sha,
            ));
        }

        // Case C: GitHub repository (`owner/repo`, `github:owner/repo[@tag]`, `https://github.com/owner/repo`)
        if let Some((repo, ver_opt)) = parse_source_repo_and_version(src, req.version.as_deref()) {
            let base = api_base.trim_end_matches('/');
            let rel_endpoint = match ver_opt.as_deref() {
                Some(tag) => {
                    let exact = format!("{}/repos/{}/releases/tags/{}", base, repo, tag);
                    exact
                }
                None => format!("{}/repos/{}/releases/latest", base, repo),
            };
            let rel_res = http_get_bytes_with_github_auth(data_dir, &rel_endpoint, false).await;
            let selected = match rel_res {
                Ok(body) => {
                    let rel_val: Value = serde_json::from_slice(&body)
                        .map_err(|e| McpError::bad_request(format!("解析 GitHub Release JSON 失败: {}", e)))?;
                    select_plugin_assets_from_release(
                        &repo,
                        &rel_val,
                        req.asset_pattern.as_deref(),
                        req.companion_asset_pattern.as_deref(),
                        base,
                    )
                }
                Err(_) if ver_opt.is_none() => {
                    // Fallback to repository default branch zipball when repo has no published Releases yet
                    let repo_meta_url = format!("{}/repos/{}", base, repo);
                    let meta_bytes = http_get_bytes_with_github_auth(data_dir, &repo_meta_url, false)
                        .await
                        .map_err(McpError::bad_request)?;
                    let meta_val: Value = serde_json::from_slice(&meta_bytes)
                        .unwrap_or_else(|_| json!({}));
                    let branch = meta_val
                        .get("default_branch")
                        .and_then(|v| v.as_str())
                        .unwrap_or("main");
                    let repo_short = repo.rsplit('/').next().unwrap_or("plugin");
                    SelectedReleaseAssets {
                        tag: branch.to_string(),
                        version: branch.to_string(),
                        primary_name: format!("{}-{}.zip", repo_short, branch),
                        primary_url: format!("{}/repos/{}/zipball/{}", base, repo, branch),
                        primary_sha256: None,
                        companion_name: None,
                        companion_url: None,
                        sums_url: None,
                    }
                }
                Err(e) => {
                    // Try tag/branch zipball if user passed `@v1.0.0` or `@main`
                    if let Some(ref rtag) = ver_opt {
                        let repo_short = repo.rsplit('/').next().unwrap_or("plugin");
                        SelectedReleaseAssets {
                            tag: rtag.clone(),
                            version: normalize_version_tag(rtag),
                            primary_name: format!("{}-{}.zip", repo_short, rtag),
                            primary_url: format!("{}/repos/{}/zipball/{}", base, repo, rtag),
                            primary_sha256: None,
                            companion_name: None,
                            companion_url: None,
                            sums_url: None,
                        }
                    } else {
                        return Err(McpError::bad_request(format!("获取 GitHub 仓库 {} 失败: {}", repo, e)));
                    }
                }
            };

            let archive_bytes =
                http_get_bytes_with_github_auth(data_dir, &selected.primary_url, true)
                    .await
                    .map_err(McpError::bad_request)?;
            let actual_sha = sha256_bytes_hex(&archive_bytes);

            let mut expected_sha = req
                .sha256
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_ascii_lowercase())
                .or(selected.primary_sha256.clone());

            if expected_sha.is_none() {
                if let Some(ref surl) = selected.sums_url {
                    if let Ok(sum_bytes) = http_get_bytes_with_github_auth(data_dir, surl, true).await {
                        let sum_txt = String::from_utf8_lossy(&sum_bytes);
                        expected_sha = parse_sha256sums_for_file(&sum_txt, &selected.primary_name);
                    }
                }
            }
            if let Some(ref exp) = expected_sha {
                if !actual_sha.eq_ignore_ascii_case(exp) {
                    return Err(McpError::bad_request(format!(
                        "插件包 {} SHA-256 校验失败（期望 {}，实际 {}）",
                        selected.primary_name, exp, actual_sha
                    )));
                }
            }

            extract_archive_bytes(&selected.primary_name, &archive_bytes, &staging_dir)
                .map_err(McpError::bad_request)?;

            // Overlay optional OS-specific companion binary archive (e.g. `uartd-win32-x64.zip` -> `bin/`)
            if let (Some(cname), Some(curl)) = (&selected.companion_name, &selected.companion_url) {
                if let Ok(cbytes) = http_get_bytes_with_github_auth(data_dir, curl, true).await {
                    let bin_stage = staging_dir.join("bin");
                    let _ = extract_archive_bytes(cname, &cbytes, &bin_stage);
                }
            }

            return Ok((
                "github".to_string(),
                Some(repo),
                Some(selected.version),
                Some(selected.primary_name),
                Some(selected.primary_url),
                actual_sha,
            ));
        }

        // Case D: Direct HTTP/HTTPS archive URL
        let low = src.to_ascii_lowercase();
        if low.starts_with("https://") || low.starts_with("http://") {
            let parsed_url =
                Url::parse(src).map_err(|e| McpError::bad_request(format!("URL 格式无效: {}", e)))?;
            let host = parsed_url.host_str().unwrap_or("").to_ascii_lowercase();
            let is_loopback = matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1" | "[::1]");
            if parsed_url.scheme() == "http" && !is_loopback {
                return Err(McpError::bad_request(
                    "远程插件下载仅允许 HTTPS 链接（本地测试环回地址除外）",
                ));
            }
            let bytes = http_get_bytes_with_github_auth(data_dir, src, false)
                .await
                .map_err(McpError::bad_request)?;
            let actual_sha = sha256_bytes_hex(&bytes);
            if let Some(exp) = req.sha256.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if !actual_sha.eq_ignore_ascii_case(exp) {
                    return Err(McpError::bad_request(format!(
                        "SHA-256 校验失败（期望 {}，实际 {}）",
                        exp, actual_sha
                    )));
                }
            }
            let fname = parsed_url
                .path_segments()
                .and_then(|s| s.last())
                .filter(|s| !s.is_empty())
                .unwrap_or("plugin.zip")
                .to_string();
            extract_archive_bytes(&fname, &bytes, &staging_dir)
                .map_err(McpError::bad_request)?;
            return Ok((
                "url".to_string(),
                None,
                req.version.clone(),
                Some(fname),
                Some(src.to_string()),
                actual_sha,
            ));
        }

        Err(McpError::bad_request(format!(
            "无法识别的插件来源: {}（支持 owner/repo、https://.../.zip 或本地路径）",
            src
        )))
    }
    .await;

    let (source_kind, repo_opt, rel_ver_opt, asset_name_opt, dl_url_opt, sha256_hex) =
        match install_outcome {
            Ok(v) => v,
            Err(e) => {
                let _ = fs::remove_dir_all(&staging_dir);
                return Err(e);
            }
        };

    // Pre-inspect staging directory to determine primary `plugin_id`
    let pre_entries = match inspect_plugin_directory(&staging_dir, req.plugin_overlay.as_ref()) {
        Ok(ent) => ent,
        Err(e) => {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(e);
        }
    };
    let primary_id = match req
        .expected_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(exp_id) => validate_plugin_id(exp_id)?,
        None => pre_entries[0].0.clone(),
    };

    let final_dir = managed_root.join(&primary_id);
    let backup_dir = managed_root.join(format!(".backup-{}", primary_id));
    let _ = fs::remove_dir_all(&backup_dir);
    if final_dir.exists() {
        let _ = fs::rename(&final_dir, &backup_dir);
    }
    if let Err(e) = fs::rename(&staging_dir, &final_dir) {
        let _ = fs::remove_dir_all(&staging_dir);
        if backup_dir.exists() {
            let _ = fs::rename(&backup_dir, &final_dir);
        }
        return Err(McpError::internal(format!(
            "落盘插件目录 {} 失败: {}",
            final_dir.display(),
            e
        )));
    }
    let _ = fs::remove_dir_all(&backup_dir);

    // Re-inspect at the final canonical path so `${PLUGIN_DIR}` and relative script paths bind to `final_dir`
    let mut final_entries = inspect_plugin_directory(&final_dir, req.plugin_overlay.as_ref())?;
    if let Some(exp_id) = req
        .expected_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if final_entries.len() == 1 {
            final_entries[0].0 = validate_plugin_id(exp_id)?;
        }
    }

    // Auto-bind companion `bin/uartd(.exe)` if present
    let uartd_candidate = if cfg!(target_os = "windows") {
        final_dir.join("bin").join("uartd.exe")
    } else {
        final_dir.join("bin").join("uartd")
    };
    if uartd_candidate.is_file() {
        let u_slash = norm_slash(&fs::canonicalize(&uartd_candidate).unwrap_or(uartd_candidate));
        for (_tid, obj) in final_entries.iter_mut() {
            if obj.get("uartd_bin").map(|v| v.is_null()).unwrap_or(true) && obj.contains_key("uartd_bin") {
                obj.insert("uartd_bin".to_string(), json!(u_slash));
            }
            if obj.get("mcp").map(|v| v.is_null()).unwrap_or(false) {
                obj.insert(
                    "mcp".to_string(),
                    json!({
                        "command": u_slash,
                        "args": ["stdio"],
                        "env": {}
                    }),
                );
            }
        }
    }

    let installed_ids = persist_installed_entries(
        data_dir,
        final_entries,
        &final_dir,
        true,
        &source_kind,
        repo_opt.as_deref(),
        rel_ver_opt.as_deref(),
        asset_name_opt.as_deref(),
        dl_url_opt.as_deref(),
        Some(&sha256_hex),
        req.enable,
    )?;

    crate::skills::invalidate_skills_cache();
    append_log_entry(
        data_dir,
        "INFO",
        "workflow.plugin_hub",
        &format!(
            "Installed plugin(s) {:?} from {} into {}",
            installed_ids,
            source_kind,
            norm_slash(&final_dir)
        ),
    );

    Ok(json!({
        "ok": true,
        "installed_ids": installed_ids,
        "source_kind": source_kind,
        "repo": repo_opt,
        "version": rel_ver_opt,
        "sha256": sha256_hex,
        "install_dir": norm_slash(&final_dir),
    }))
}

#[allow(clippy::too_many_arguments)]
fn persist_installed_entries(
    data_dir: &Path,
    entries: Vec<(String, Map<String, Value>)>,
    install_dir: &Path,
    managed: bool,
    source_kind: &str,
    repo: Option<&str>,
    release_version: Option<&str>,
    asset_name: Option<&str>,
    download_url: Option<&str>,
    sha256: Option<&str>,
    enable: bool,
) -> Result<Vec<String>, McpError> {
    let reg_dir = data_dir.join("registry");
    fs::create_dir_all(&reg_dir)
        .map_err(|e| McpError::internal(format!("创建 registry 目录失败: {}", e)))?;
    let ov_path = reg_dir.join("local.overrides.json");
    let mut doc: Map<String, Value> = if ov_path.is_file() {
        let txt = fs::read_to_string(&ov_path)
            .map_err(|e| McpError::internal(format!("读取 local.overrides.json 失败: {}", e)))?;
        if txt.trim().is_empty() {
            Map::new()
        } else {
            serde_json::from_str::<Value>(&txt)
                .map_err(|e| McpError::bad_request(format!("local.overrides.json 解析失败: {}", e)))?
                .as_object()
                .cloned()
                .unwrap_or_default()
        }
    } else {
        Map::new()
    };

    let tools_val = doc
        .entry("tools".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    if !tools_val.is_object() {
        *tools_val = Value::Object(Map::new());
    }
    let tools_map = tools_val
        .as_object_mut()
        .ok_or_else(|| McpError::internal("tools 节点必须为对象"))?;

    let dir_slash = norm_slash(&fs::canonicalize(install_dir).unwrap_or_else(|_| install_dir.to_path_buf()));
    let now_iso = utc_now_iso();
    let mut installed_ids = Vec::with_capacity(entries.len());

    for (tid, mut cfg_obj) in entries {
        let manifest_ver = cfg_obj
            .get("version")
            .and_then(|v| v.as_str())
            .map(normalize_version_tag);
        let eff_version = release_version
            .map(normalize_version_tag)
            .filter(|s| !s.is_empty())
            .or(manifest_ver)
            .unwrap_or_else(|| "0.1.0".to_string());

        // Preserve existing user UI placement toggles across upgrades
        let prev_ui = tools_map
            .get(&tid)
            .and_then(|v| v.get("ui"))
            .and_then(|u| u.as_object())
            .cloned();
        let prev_enabled = tools_map
            .get(&tid)
            .and_then(|v| v.get("enabled"))
            .and_then(|b| b.as_bool());

        cfg_obj.insert(
            "enabled".to_string(),
            json!(prev_enabled.unwrap_or(enable)),
        );
        if let (Some(p_ui), Some(Value::Object(new_ui))) = (prev_ui, cfg_obj.get_mut("ui")) {
            for keep_key in [
                "dock_enabled",
                "header_enabled",
                "split_pane_enabled",
                "bubble_enabled",
                "workbench_enabled",
                "nav_label",
                "nav_after",
                "surface",
            ] {
                if let Some(pv) = p_ui.get(keep_key) {
                    new_ui.insert(keep_key.to_string(), pv.clone());
                }
            }
        }

        let install_meta = json!({
            "managed": managed,
            "install_dir": dir_slash,
            "version": eff_version,
            "source_kind": source_kind,
            "repo": repo,
            "asset_name": asset_name,
            "download_url": download_url,
            "sha256": sha256,
            "installed_at": now_iso,
        });
        cfg_obj.insert("_install".to_string(), install_meta);

        if let Some(Value::Object(existing)) = tools_map.get_mut(&tid) {
            for (k, v) in cfg_obj {
                existing.insert(k, v);
            }
        } else {
            tools_map.insert(tid.clone(), Value::Object(cfg_obj));
        }
        installed_ids.push(tid);
    }

    let pretty = serde_json::to_string_pretty(&Value::Object(doc))
        .map_err(|e| McpError::internal(e.to_string()))?;
    fs::write(&ov_path, format!("{}\n", pretty))
        .map_err(|e| McpError::internal(format!("保存 local.overrides.json 失败: {}", e)))?;
    Ok(installed_ids)
}

/// Removes a custom/installed plugin from `local.overrides.json` AND cleans up its managed
/// directory under `<data_dir>/.state/plugins/<id>` (never touches unmanaged external folders).
pub fn uninstall_plugin(data_dir: &Path, tool_id: &str) -> Result<Value, McpError> {
    let tid = validate_plugin_id(tool_id)?;
    let builtin_ids = crate::mcp::load_builtin_tool_ids(data_dir);
    if builtin_ids.contains(&tid) {
        return Err(McpError::bad_request(
            "内置基础插件不可卸载，可通过卡片右侧开关停用",
        ));
    }

    let ov_path = data_dir.join("registry").join("local.overrides.json");
    if !ov_path.is_file() {
        return Err(McpError::not_found(format!("未找到已安装插件: {}", tid)));
    }
    let txt = fs::read_to_string(&ov_path)
        .map_err(|e| McpError::internal(format!("读取 local.overrides.json 失败: {}", e)))?;
    let mut doc: Map<String, Value> = serde_json::from_str::<Value>(&txt)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();

    let removed_entry = doc
        .get_mut("tools")
        .and_then(|v| v.as_object_mut())
        .and_then(|m| m.remove(&tid))
        .ok_or_else(|| McpError::not_found(format!("未找到自定义插件: {}", tid)))?;

    let pretty = serde_json::to_string_pretty(&Value::Object(doc))
        .map_err(|e| McpError::internal(e.to_string()))?;
    fs::write(&ov_path, format!("{}\n", pretty))
        .map_err(|e| McpError::internal(format!("写入 local.overrides.json 失败: {}", e)))?;

    let mut deleted_files = false;
    let is_managed = removed_entry
        .get("_install")
        .and_then(|m| m.get("managed"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if is_managed {
        if let Some(inst_dir) = removed_entry
            .get("_install")
            .and_then(|m| m.get("install_dir"))
            .and_then(|v| v.as_str())
        {
            let managed_root = managed_plugins_root(data_dir);
            if let (Ok(canon_root), Ok(canon_target)) = (
                fs::canonicalize(&managed_root),
                fs::canonicalize(Path::new(inst_dir)),
            ) {
                if canon_target.starts_with(&canon_root) && canon_target != canon_root {
                    let _ = fs::remove_dir_all(&canon_target);
                    deleted_files = true;
                }
            }
        }
    }

    crate::skills::invalidate_skills_cache();
    Ok(json!({
        "ok": true,
        "removed": tid,
        "deleted_managed_files": deleted_files,
    }))
}

pub async fn check_installed_plugin_updates(data_dir: &Path) -> Value {
    check_installed_plugin_updates_with_api_base(data_dir, DEFAULT_API_BASE).await
}

pub async fn check_installed_plugin_updates_with_api_base(
    data_dir: &Path,
    api_base: &str,
) -> Value {
    let tools = crate::mcp::load_tools_merged(data_dir);
    let base = api_base.trim_end_matches('/');
    let mut updates: Vec<Value> = Vec::new();

    for (tid, cfg) in &tools {
        let Some(inst) = cfg.get("_install").and_then(|v| v.as_object()) else {
            continue;
        };
        let Some(repo) = inst.get("repo").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
            continue;
        };
        let cur_ver = inst
            .get("version")
            .and_then(|v| v.as_str())
            .unwrap_or("0.0.0");
        let url = format!("{}/repos/{}/releases/latest", base, repo);
        if let Ok(bytes) = http_get_bytes_with_github_auth(data_dir, &url, false).await {
            if let Ok(rel) = serde_json::from_slice::<Value>(&bytes) {
                if let Some(tag) = rel.get("tag_name").and_then(|v| v.as_str()) {
                    let latest = normalize_version_tag(tag);
                    let has_new = is_newer_version(cur_ver, &latest);
                    updates.push(json!({
                        "tool_id": tid,
                        "repo": repo,
                        "installed_version": cur_ver,
                        "latest_version": latest,
                        "release_tag": tag,
                        "update_available": has_new,
                    }));
                }
            }
        }
    }

    // Persist `latest_version` & `update_available` into `local.overrides.json` `_install`
    if !updates.is_empty() {
        let ov_path = data_dir.join("registry").join("local.overrides.json");
        if let Ok(txt) = fs::read_to_string(&ov_path) {
            if let Ok(Value::Object(mut doc)) = serde_json::from_str::<Value>(&txt) {
                if let Some(Value::Object(tmap)) = doc.get_mut("tools") {
                    for u in &updates {
                        let tid = u.get("tool_id").and_then(|v| v.as_str()).unwrap_or("");
                        if let Some(Value::Object(entry)) = tmap.get_mut(tid) {
                            if let Some(Value::Object(im)) = entry.get_mut("_install") {
                                im.insert(
                                    "latest_version".to_string(),
                                    u.get("latest_version").cloned().unwrap_or(Value::Null),
                                );
                                im.insert(
                                    "update_available".to_string(),
                                    u.get("update_available").cloned().unwrap_or(json!(false)),
                                );
                            }
                        }
                    }
                    if let Ok(pretty) = serde_json::to_string_pretty(&Value::Object(doc)) {
                        let _ = fs::write(&ov_path, format!("{}\n", pretty));
                    }
                }
            }
        }
    }

    let count = updates
        .iter()
        .filter(|u| u.get("update_available").and_then(|v| v.as_bool()).unwrap_or(false))
        .count();
    json!({
        "ok": true,
        "checked": updates.len(),
        "updates_available": count,
        "items": updates,
    })
}

pub async fn update_installed_plugin(
    data_dir: &Path,
    tool_id: &str,
) -> Result<Value, McpError> {
    update_installed_plugin_with_api_base(data_dir, tool_id, DEFAULT_API_BASE).await
}

pub async fn update_installed_plugin_with_api_base(
    data_dir: &Path,
    tool_id: &str,
    api_base: &str,
) -> Result<Value, McpError> {
    let tid = validate_plugin_id(tool_id)?;
    let tools = crate::mcp::load_tools_merged(data_dir);
    let cfg = tools
        .get(&tid)
        .ok_or_else(|| McpError::not_found(format!("未找到已安装插件: {}", tid)))?;
    let inst = cfg
        .get("_install")
        .and_then(|v| v.as_object())
        .ok_or_else(|| McpError::bad_request("该插件并非通过包管理器安装，无法自动升级"))?;
    let repo = inst
        .get("repo")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let dl_url = inst
        .get("download_url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let source = repo
        .or(dl_url)
        .ok_or_else(|| McpError::bad_request("该插件缺少远程仓库或下载源记录"))?;

    // Check catalog for optional `plugin_overlay` / `asset_pattern`
    let catalog = fetch_marketplace_catalog(data_dir, false).await;
    let matched_cat = catalog
        .get("plugins")
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter()
                .find(|item| item.get("id").and_then(|v| v.as_str()) == Some(&tid))
        });

    let enabled = cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
    install_plugin_with_api_base(
        data_dir,
        PluginInstallRequest {
            source,
            version: None,
            sha256: None,
            asset_pattern: matched_cat
                .and_then(|c| c.get("asset_pattern"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from),
            companion_asset_pattern: matched_cat
                .and_then(|c| c.get("companion_asset_pattern"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from),
            plugin_overlay: matched_cat.and_then(|c| c.get("plugin_overlay")).cloned(),
            expected_id: Some(tid),
            enable: enabled,
        },
        api_base,
    )
    .await
}

// =========================================================================
// Static JSON Marketplace Catalog (`plugins-index.json`)
// =========================================================================

pub fn load_marketplace_sources(data_dir: &Path) -> Vec<String> {
    let cfg = settings::load_app_settings(data_dir);
    if let Some(arr) = cfg
        .get("plugin_marketplace")
        .and_then(|m| m.get("sources"))
        .and_then(|v| v.as_array())
    {
        let custom: Vec<String> = arr
            .iter()
            .filter_map(|x| x.as_str().map(str::trim).filter(|s| !s.is_empty()))
            .map(String::from)
            .collect();
        if !custom.is_empty() {
            return custom;
        }
    }
    vec![DEFAULT_REMOTE_INDEX_URL.to_string()]
}

pub fn save_marketplace_sources(data_dir: &Path, sources: Vec<String>) -> Result<Vec<String>, McpError> {
    let cleaned: Vec<String> = sources
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let patch = json!({
        "plugin_marketplace": {
            "sources": cleaned
        }
    });
    let _ = settings::save_app_settings(data_dir, &patch);
    Ok(load_marketplace_sources(data_dir))
}

fn parse_catalog_items_from_json(val: &Value, source_label: &str) -> Vec<MarketplaceCatalogItem> {
    let arr_opt = if let Some(a) = val.as_array() {
        Some(a)
    } else {
        val.get("plugins").and_then(|p| p.as_array())
    };
    let Some(arr) = arr_opt else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(arr.len());
    for raw in arr {
        if let Ok(mut item) = serde_json::from_value::<MarketplaceCatalogItem>(raw.clone()) {
            if item.id.trim().is_empty() {
                continue;
            }
            if item.name.trim().is_empty() {
                item.name = item.id.clone();
            }
            item.index_source = source_label.to_string();
            out.push(item);
        }
    }
    out
}

pub async fn fetch_marketplace_catalog(data_dir: &Path, force_refresh: bool) -> Value {
    let cache_path = data_dir.join(".state").join("marketplace_cache.json");
    let local_index_path = data_dir.join("registry").join("plugins-index.json");
    let sources = load_marketplace_sources(data_dir);

    let mut by_id: HashMap<String, MarketplaceCatalogItem> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut source_statuses: Vec<Value> = Vec::new();

    // 1. Workspace / local `registry/plugins-index.json` (if present)
    if local_index_path.is_file() {
        if let Ok(txt) = fs::read_to_string(&local_index_path) {
            if let Ok(val) = serde_json::from_str::<Value>(&txt) {
                let items = parse_catalog_items_from_json(&val, "local:registry/plugins-index.json");
                source_statuses.push(json!({
                    "source": "registry/plugins-index.json",
                    "ok": true,
                    "count": items.len(),
                }));
                for it in items {
                    if !by_id.contains_key(&it.id) {
                        order.push(it.id.clone());
                    }
                    by_id.insert(it.id.clone(), it);
                }
            }
        }
    }

    // 2. Configured remote URLs or local `.json` index files (skip external network in `--test-mode` unless loopback/local file)
    let is_test = crate::auth::is_test_mode(data_dir);
    let mut remote_items_cache: Vec<MarketplaceCatalogItem> = Vec::new();
    let use_disk_cache = !force_refresh
        && cache_path.is_file()
        && fs::metadata(&cache_path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .map(|d| d < Duration::from_secs(600))
            .unwrap_or(false);

    if use_disk_cache {
        if let Ok(txt) = fs::read_to_string(&cache_path) {
            if let Ok(val) = serde_json::from_str::<Value>(&txt) {
                for it in parse_catalog_items_from_json(&val, "cache") {
                    if !by_id.contains_key(&it.id) {
                        order.push(it.id.clone());
                    }
                    by_id.insert(it.id.clone(), it);
                }
            }
        }
    } else {
        for src in &sources {
            let p = PathBuf::from(src);
            if p.is_file() {
                match fs::read_to_string(&p).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()) {
                    Some(val) => {
                        let items = parse_catalog_items_from_json(&val, src);
                        source_statuses.push(json!({ "source": src, "ok": true, "count": items.len() }));
                        for it in items {
                            if !by_id.contains_key(&it.id) {
                                order.push(it.id.clone());
                            }
                            remote_items_cache.push(it.clone());
                            by_id.insert(it.id.clone(), it);
                        }
                    }
                    None => {
                        source_statuses.push(json!({ "source": src, "ok": false, "error": "Invalid JSON file" }));
                    }
                }
                continue;
            }
            if is_test {
                let is_local_url = Url::parse(src)
                    .ok()
                    .and_then(|u| u.host_str().map(|h| matches!(h, "127.0.0.1" | "localhost" | "::1")))
                    .unwrap_or(false);
                if !is_local_url {
                    continue;
                }
            }
            match http_get_bytes_with_github_auth(data_dir, src, false).await {
                Ok(bytes) => {
                    if let Ok(val) = serde_json::from_slice::<Value>(&bytes) {
                        let items = parse_catalog_items_from_json(&val, src);
                        source_statuses.push(json!({ "source": src, "ok": true, "count": items.len() }));
                        for it in items {
                            if !by_id.contains_key(&it.id) {
                                order.push(it.id.clone());
                            }
                            remote_items_cache.push(it.clone());
                            by_id.insert(it.id.clone(), it);
                        }
                    } else {
                        source_statuses.push(json!({ "source": src, "ok": false, "error": "Invalid JSON payload" }));
                    }
                }
                Err(e) => {
                    source_statuses.push(json!({ "source": src, "ok": false, "error": e }));
                }
            }
        }
        if !remote_items_cache.is_empty() {
            if let Some(parent) = cache_path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if let Ok(txt) = serde_json::to_string_pretty(&json!({ "plugins": remote_items_cache })) {
                let _ = fs::write(&cache_path, format!("{}\n", txt));
            }
        }
    }

    // 3. Enrich catalog items against currently installed plugins
    let installed_tools = crate::mcp::load_tools_merged(data_dir);
    let mut plugins_out: Vec<MarketplaceCatalogItem> = Vec::with_capacity(order.len());
    for id in order {
        let Some(mut item) = by_id.remove(&id) else {
            continue;
        };
        if let Some(inst_cfg) = installed_tools.get(&item.id) {
            let has_install_meta = inst_cfg.get("_install").is_some();
            let has_real_binding = inst_cfg
                .get("client_script")
                .and_then(|v| v.as_str())
                .map(|s| Path::new(s).is_file())
                .unwrap_or(false)
                || inst_cfg
                    .get("bridge_script")
                    .and_then(|v| v.as_str())
                    .map(|s| Path::new(s).is_file())
                    .unwrap_or(false)
                || inst_cfg.get("mcp").is_some_and(|m| !m.is_null());
            item.installed = has_install_meta || has_real_binding;
            item.enabled = inst_cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
            item.installed_version = inst_cfg
                .get("_install")
                .and_then(|m| m.get("version"))
                .or_else(|| inst_cfg.get("version"))
                .and_then(|v| v.as_str())
                .map(String::from);
            if item.installed {
                if let Some(ref iv) = item.installed_version {
                    if !item.version.trim().is_empty() {
                        item.update_available = is_newer_version(iv, &item.version);
                    }
                }
            }
        }
        plugins_out.push(item);
    }

    json!({
        "ok": true,
        "plugins": plugins_out,
        "sources": sources,
        "source_statuses": source_statuses,
    })
}

// =========================================================================
// Starter Plugin Scaffold Generator ("One-Prompt AI Plugin Development")
// =========================================================================

pub fn scaffold_plugin_template(
    data_dir: &Path,
    req: PluginScaffoldRequest,
) -> Result<Value, McpError> {
    let pid = validate_plugin_id(&slugify_plugin_id(&req.plugin_id))?;
    let label = if req.label.trim().is_empty() {
        pid.clone()
    } else {
        req.label.trim().to_string()
    };
    let desc = if req.description.trim().is_empty() {
        format!("{} — Orlo 自定义扩展插件", label)
    } else {
        req.description.trim().to_string()
    };
    let template = match req.template.trim() {
        "client_ui" | "stdio_mcp" | "python_bridge" | "fullstack_ui_mcp" => req.template.trim(),
        _ => "fullstack_ui_mcp",
    };

    let target_dir = match req
        .target_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(custom) => {
            let base = PathBuf::from(custom);
            if base.file_name().and_then(|n| n.to_str()) == Some(pid.as_str()) {
                base
            } else {
                base.join(&pid)
            }
        }
        None => default_dev_plugins_root(data_dir).join(&pid),
    };

    if target_dir.join("plugin.json").exists() {
        return Err(McpError::bad_request(format!(
            "目标目录已存在 plugin.json: {}",
            target_dir.display()
        )));
    }
    fs::create_dir_all(&target_dir)
        .map_err(|e| McpError::internal(format!("创建插件目录失败: {}", e)))?;

    let tool_prefix = pid.replace('-', "_").replace('.', "_");
    let wants_ui = matches!(template, "fullstack_ui_mcp" | "client_ui");
    let wants_node_mcp = matches!(template, "fullstack_ui_mcp" | "stdio_mcp");
    let wants_py_bridge = template == "python_bridge";

    let mut created_files: Vec<String> = Vec::new();

    // 1. `plugin.json`
    let mut manifest = Map::new();
    manifest.insert("id".to_string(), json!(pid));
    manifest.insert("version".to_string(), json!("0.1.0"));
    manifest.insert("label".to_string(), json!(label));
    manifest.insert("description".to_string(), json!(desc));
    manifest.insert("enabled".to_string(), json!(true));
    let mut tags = Vec::new();
    if wants_ui {
        tags.push("ui");
        manifest.insert("client_script".to_string(), json!("client.js"));
        manifest.insert(
            "ui".to_string(),
            json!({
                "surface": ["split_pane", "dock", "floating", "inline"],
                "renderer": "client_js",
                "dock_enabled": true,
                "dock_label": label,
                "split_pane_enabled": true,
                "split_pane_title": label,
                "bubble_enabled": false,
                "tool_prefixes": [format!("{}_", tool_prefix)],
                "default_width": 920,
                "default_height": 620
            }),
        );
    }
    if wants_node_mcp {
        tags.push("mcp");
        manifest.insert(
            "mcp".to_string(),
            json!({
                "command": "node",
                "args": ["${PLUGIN_DIR}/mcp_server.mjs"],
                "env": {
                    "PLUGIN_DIR": "${PLUGIN_DIR}"
                }
            }),
        );
    }
    if wants_py_bridge {
        tags.push("bridge");
        manifest.insert("bridge_script".to_string(), json!("bridge.py"));
        if !wants_ui {
            manifest.insert("client_script".to_string(), json!("client.js"));
            manifest.insert(
                "ui".to_string(),
                json!({
                    "surface": ["split_pane", "dock", "floating"],
                    "renderer": "client_js",
                    "dock_enabled": true,
                    "split_pane_enabled": true
                }),
            );
        }
    }
    tags.push("skill");
    manifest.insert("tags".to_string(), json!(tags));

    let manifest_txt = serde_json::to_string_pretty(&Value::Object(manifest))
        .map_err(|e| McpError::internal(e.to_string()))?;
    fs::write(target_dir.join("plugin.json"), format!("{}\n", manifest_txt))
        .map_err(|e| McpError::internal(e.to_string()))?;
    created_files.push("plugin.json".to_string());

    // 2. `client.js` (Theme-compliant native React module)
    if wants_ui || wants_py_bridge {
        let client_src = generate_starter_client_js(&pid, &label, &tool_prefix, wants_py_bridge);
        fs::write(target_dir.join("client.js"), client_src)
            .map_err(|e| McpError::internal(e.to_string()))?;
        created_files.push("client.js".to_string());
    }

    // 3. `mcp_server.mjs` (Zero-dependency Node.js Stdio MCP server)
    if wants_node_mcp {
        let mcp_src = generate_starter_mcp_mjs(&pid, &label, &tool_prefix);
        fs::write(target_dir.join("mcp_server.mjs"), mcp_src)
            .map_err(|e| McpError::internal(e.to_string()))?;
        created_files.push("mcp_server.mjs".to_string());
    }

    // 4. `bridge.py` (Zero-dependency Python `--serve` JSONL worker)
    if wants_py_bridge {
        let py_src = generate_starter_bridge_py(&pid, &label);
        fs::write(target_dir.join("bridge.py"), py_src)
            .map_err(|e| McpError::internal(e.to_string()))?;
        created_files.push("bridge.py".to_string());
    }

    // 5. Bundled operational AI Skill (`skills/<pid>/SKILL.md`)
    let skill_dir = target_dir.join("skills").join(&pid);
    fs::create_dir_all(&skill_dir).map_err(|e| McpError::internal(e.to_string()))?;
    let user_skill_md = format!(
        "---\n\
name: {pid}\n\
description: Operate the {label} ({pid}) Orlo plugin tools and inspect its live panel state.\n\
---\n\n\
# {label} (`{pid}`)\n\n\
When the `{pid}` plugin is enabled in Orlo, use its `{tool_prefix}_*` MCP tools (such as `{tool_prefix}_status` and `{tool_prefix}_run`) to query state or execute domain actions.\n",
    );
    fs::write(skill_dir.join("SKILL.md"), user_skill_md)
        .map_err(|e| McpError::internal(e.to_string()))?;
    created_files.push(format!("skills/{}/SKILL.md", pid));

    // 6. Embedded Developer Skill (`.agents/skills/orlo-plugin-dev/SKILL.md`) for 1-prompt AI coding
    let dev_skill_dir = target_dir
        .join(".agents")
        .join("skills")
        .join("orlo-plugin-dev");
    fs::create_dir_all(&dev_skill_dir).map_err(|e| McpError::internal(e.to_string()))?;
    fs::write(dev_skill_dir.join("SKILL.md"), STARTER_DEV_SKILL_MD)
        .map_err(|e| McpError::internal(e.to_string()))?;
    created_files.push(".agents/skills/orlo-plugin-dev/SKILL.md".to_string());

    // 7. `README.md`
    let readme = format!(
        "# {label} (`{pid}`)\n\n\
{desc}\n\n\
## 目录结构\n\n\
- `plugin.json` — Orlo 插件清单（声明 UI 承载面、MCP 工具与元信息）\n\
- `client.js` — 原生嵌入式前端面板（自动适配明暗主题与 4 套设计语言）\n\
- `mcp_server.mjs` / `bridge.py` — 本地工具执行层\n\
- `skills/{pid}/SKILL.md` — 随插件自动挂载给 AI 的操作说明\n\
- `.agents/skills/orlo-plugin-dev/SKILL.md` — AI 开发规范（在 Orlo 中打开本目录即可让任意模型继续开发）\n\n\
## 打包与发布\n\n\
```powershell\n\
orlo plugin pack .\n\
```\n\
将生成的 `{pid}-v0.1.0.zip` 上传至你的 GitHub Release，即可让其他用户通过 `orlo plugin install <owner>/<repo>` 或在 Orlo「引擎与插件 → 插件市场」一键安装。\n"
    );
    fs::write(target_dir.join("README.md"), readme)
        .map_err(|e| McpError::internal(e.to_string()))?;
    created_files.push("README.md".to_string());

    let canon_target = fs::canonicalize(&target_dir).unwrap_or(target_dir.clone());
    let mut installed_ids = Vec::new();
    if req.register_now {
        let entries = inspect_plugin_directory(&canon_target, None)?;
        installed_ids = persist_installed_entries(
            data_dir,
            entries,
            &canon_target,
            false,
            "scaffold",
            None,
            Some("0.1.0"),
            None,
            None,
            None,
            true,
        )?;
        crate::skills::invalidate_skills_cache();
    }

    let project_id = if req.add_as_project {
        let _ = register_plugin_dir_as_project(data_dir, &pid, &label, &canon_target);
        Some(format!("plugin-{}", pid))
    } else {
        None
    };

    Ok(json!({
        "ok": true,
        "plugin_id": pid,
        "label": label,
        "template": template,
        "target_dir": norm_slash(&canon_target),
        "created_files": created_files,
        "registered_ids": installed_ids,
        "project_id": project_id,
    }))
}

fn register_plugin_dir_as_project(
    data_dir: &Path,
    pid: &str,
    label: &str,
    canon_target: &Path,
) -> Result<(), String> {
    let ov_path = data_dir.join("registry").join("local.overrides.json");
    let mut doc: Map<String, Value> = fs::read_to_string(&ov_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let projs_val = doc
        .entry("projects".to_string())
        .or_insert_with(|| Value::Array(Vec::new()));
    if !projs_val.is_array() {
        *projs_val = Value::Array(Vec::new());
    }
    let proj_id = format!("plugin-{}", pid);
    let target_slash = norm_slash(canon_target);
    if let Some(arr) = projs_val.as_array_mut() {
        let exists = arr.iter().any(|p| {
            p.get("id").and_then(|v| v.as_str()) == Some(&proj_id)
                || p.get("path").and_then(|v| v.as_str()) == Some(&target_slash)
        });
        if !exists {
            arr.push(json!({
                "id": proj_id,
                "name": format!("插件 · {}", label),
                "description": format!("Orlo 插件开发工程 ({})", pid),
                "path": target_slash,
                "default_branch": "main",
                "quick_actions": []
            }));
            if let Ok(pretty) = serde_json::to_string_pretty(&Value::Object(doc)) {
                let _ = fs::write(&ov_path, format!("{}\n", pretty));
            }
        }
    }
    Ok(())
}

fn generate_starter_client_js(
    pid: &str,
    label: &str,
    tool_prefix: &str,
    has_bridge: bool,
) -> String {
    format!(
        r#"(function () {{
  const PLUGIN_ID = {pid_json};
  const LABEL = {label_json};
  const HAS_BRIDGE = {has_bridge};

  function register(loader) {{
    loader.load({{
      id: PLUGIN_ID,
      factory: function (require) {{
        const React = require("react");
        const {{ useState, useEffect }} = React;

        function PluginPanel() {{
          const [note, setNote] = useState("");
          const [bridgeInfo, setBridgeInfo] = useState(null);
          const [sentCount, setSentCount] = useState(0);

          useEffect(function () {{
            if (!HAS_BRIDGE) return;
            fetch("/" + PLUGIN_ID + "/op", {{
              method: "POST",
              headers: {{ "Content-Type": "application/json" }},
              body: JSON.stringify({{ action: "ping" }}),
            }})
              .then(function (r) {{ return r.json(); }})
              .then(function (d) {{ setBridgeInfo(d); }})
              .catch(function () {{}});
          }}, []);

          return React.createElement(
            "div",
            {{ className: "orlo-plg-root" }},
            React.createElement(
              "div",
              {{ className: "orlo-plg-card" }},
              React.createElement(
                "div",
                {{ className: "orlo-plg-head" }},
                React.createElement("strong", null, LABEL),
                React.createElement("span", {{ className: "orlo-plg-badge" }}, "v0.1.0")
              ),
              React.createElement(
                "p",
                {{ className: "orlo-plg-desc" }},
                "插件骨架已就绪。你可以在 Orlo 中打开本插件目录，直接让任意 AI 模型帮你扩展界面与 ",
                React.createElement("code", null, "{tool_prefix}_*"),
                " 工具。"
              ),
              bridgeInfo &&
                React.createElement(
                  "div",
                  {{ className: "orlo-plg-meta" }},
                  "Bridge 在线: " + JSON.stringify(bridgeInfo)
                ),
              React.createElement(
                "div",
                {{ className: "orlo-plg-row" }},
                React.createElement("input", {{
                  className: "orlo-plg-input",
                  value: note,
                  placeholder: "输入上下文片段发送到当前对话输入框...",
                  onChange: function (e) {{ setNote(e.target.value); }},
                }}),
                React.createElement(
                  "button",
                  {{
                    type: "button",
                    className: "orlo-plg-btn",
                    onClick: function () {{
                      const wb = window.__ORLO_PLUGIN_CTX__ && window.__ORLO_PLUGIN_CTX__.get("workbench");
                      const text = (note || "").trim() || ("[" + LABEL + " 状态快照]");
                      if (wb && typeof wb.appendComposerContext === "function") {{
                        wb.appendComposerContext(text);
                      }}
                      setSentCount(function (c) {{ return c + 1; }});
                      setNote("");
                    }},
                  }},
                  "注入对话" + (sentCount > 0 ? " (" + sentCount + ")" : "")
                )
              )
            )
          );
        }}

        return {{
          apply: function (ctx) {{
            window.__ORLO_PLUGIN_CTX__ = ctx;
            ctx.effect(function () {{
              const style = document.createElement("style");
              style.textContent = [
                ".orlo-plg-root {{ padding: 14px; color: var(--dsw-alias-label-primary, var(--text)); font-family: var(--font-sans, system-ui); }}",
                ".orlo-plg-card {{ border: 1px solid var(--border); border-radius: var(--radius-card, 10px); background: var(--dsw-alias-bg-layer-1, var(--surface-card)); padding: 14px; display: flex; flex-direction: column; gap: 10px; }}",
                ".orlo-plg-head {{ display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 13.5px; }}",
                ".orlo-plg-badge {{ font-size: 11px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--border); white-space: nowrap; line-height: 1; }}",
                ".orlo-plg-desc {{ margin: 0; font-size: 12.5px; line-height: 1.55; opacity: 0.84; }}",
                ".orlo-plg-meta {{ font-size: 11.5px; font-family: var(--font-mono, monospace); padding: 6px 8px; border-radius: 6px; border: 1px solid var(--border); }}",
                ".orlo-plg-row {{ display: flex; gap: 8px; align-items: center; }}",
                ".orlo-plg-input {{ flex: 1; min-width: 0; height: 30px; padding: 0 9px; border-radius: var(--radius-input, 8px); border: 1px solid var(--border); background: transparent; color: inherit; font-size: 12.5px; }}",
                ".orlo-plg-btn {{ height: 30px; padding: 0 12px; border-radius: var(--radius-control, 8px); border: 1px solid var(--border); background: var(--accent, #2563eb); color: #fff; font-size: 12px; font-weight: 500; white-space: nowrap; cursor: pointer; }}"
              ].join("\n");
              document.head.appendChild(style);
              return function () {{ style.remove(); }};
            }});
            ctx.slots.register({{ name: "main" }}, PluginPanel);
            ctx.slots.register({{ name: "split_pane" }}, PluginPanel);
          }},
        }};
      }},
    }});
  }}

  if (window.__ModuleLoader__) {{
    register(window.__ModuleLoader__);
  }}
}})();
"#,
        pid_json = serde_json::to_string(pid).unwrap_or_else(|_| "\"plugin\"".to_string()),
        label_json = serde_json::to_string(label).unwrap_or_else(|_| "\"Plugin\"".to_string()),
        has_bridge = if has_bridge { "true" } else { "false" },
        tool_prefix = tool_prefix,
    )
}

fn generate_starter_mcp_mjs(pid: &str, label: &str, tool_prefix: &str) -> String {
    format!(
        r#"#!/usr/bin/env node
// Zero-dependency Stdio MCP Server for Orlo plugin `{pid}` ({label})
import readline from "node:readline";

const SERVER_INFO = {{ name: "{pid}", version: "0.1.0" }};

const TOOLS = [
  {{
    name: "{tool_prefix}_status",
    description: "Check status and metadata of the {label} ({pid}) plugin.",
    inputSchema: {{
      type: "object",
      properties: {{}},
    }},
  }},
  {{
    name: "{tool_prefix}_run",
    description: "Execute a sample action in the {label} ({pid}) plugin.",
    inputSchema: {{
      type: "object",
      properties: {{
        query: {{ type: "string", description: "Action parameter or message" }},
      }},
      required: ["query"],
    }},
  }},
];

function send(msg) {{
  process.stdout.write(JSON.stringify(msg) + "\n");
}}

const rl = readline.createInterface({{ input: process.stdin, terminal: false }});

rl.on("line", (line) => {{
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {{
    req = JSON.parse(trimmed);
  }} catch {{
    return;
  }}
  if (req.id === undefined || req.id === null) return;

  if (req.method === "initialize") {{
    send({{
      jsonrpc: "2.0",
      id: req.id,
      result: {{
        protocolVersion: "2024-11-05",
        capabilities: {{ tools: {{}} }},
        serverInfo: SERVER_INFO,
      }},
    }});
    return;
  }}

  if (req.method === "tools/list") {{
    send({{ jsonrpc: "2.0", id: req.id, result: {{ tools: TOOLS }} }});
    return;
  }}

  if (req.method === "tools/call") {{
    const name = req.params?.name || "";
    const args = req.params?.arguments || {{}};
    if (name === "{tool_prefix}_status") {{
      send({{
        jsonrpc: "2.0",
        id: req.id,
        result: {{
          content: [{{ type: "text", text: JSON.stringify({{ ok: true, plugin: "{pid}", label: "{label}" }}) }}],
        }},
      }});
      return;
    }}
    if (name === "{tool_prefix}_run") {{
      send({{
        jsonrpc: "2.0",
        id: req.id,
        result: {{
          content: [{{ type: "text", text: "[{pid}] executed with query: " + String(args.query || "") }}],
        }},
      }});
      return;
    }}
    send({{
      jsonrpc: "2.0",
      id: req.id,
      error: {{ code: -32601, message: "Unknown tool: " + name }},
    }});
    return;
  }}

  send({{
    jsonrpc: "2.0",
    id: req.id,
    error: {{ code: -32601, message: "Method not found: " + req.method }},
  }});
}});
"#
    )
}

fn generate_starter_bridge_py(pid: &str, label: &str) -> String {
    format!(
        r#"#!/usr/bin/env python3
"""Zero-dependency portless `--serve` JSONL worker for Orlo plugin `{pid}` ({label})."""
import json
import platform
import sys


def handle(req: dict) -> dict:
    action = req.get("action", "")
    if action == "ping":
        return {{
            "ok": True,
            "plugin": "{pid}",
            "engine": "0.1.0",
            "python": platform.python_version(),
            "pillow": False,
        }}
    return {{"ok": True, "plugin": "{pid}", "echo": req}}


def main() -> None:
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            resp = handle(req if isinstance(req, dict) else {{}})
        except Exception as exc:  # noqa: BLE001
            resp = {{"ok": False, "error": str(exc)}}
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
"#
    )
}

const STARTER_DEV_SKILL_MD: &str = r#"---
name: orlo-plugin-dev
description: Develop, style, and package native UI + MCP plugins for Orlo (`plugin.json`, `client.js`, Stdio MCP, `--serve` bridge, and bundled `skills/`).
---

# Orlo Plugin Development Rules

1. **Manifest (`plugin.json`)**:
   - Use `${PLUGIN_DIR}` in `mcp.args` / `mcp.command` / `mcp.env` so the plugin works from any install path.
   - Declare `ui.surface` (`["split_pane", "dock", "floating", "inline", "workbench"]`) and `ui.renderer: "client_js"` (or `"iframe"` for local `http://127.0.0.1:<port>` Web services).
2. **Native Panel (`client.js`)**:
   - Register via `window.__ModuleLoader__.load({ id, factory })` and `const React = require("react")` (never bundle a second React copy).
   - Inherit host theme CSS variables (`--dsw-alias-bg-layer-1, var(--surface-card)`, `--dsw-alias-label-primary, var(--text)`, `--border`, `--accent`, `--radius-card`) so Light/Dark modes and all 4 design presets look native.
   - Keep uniform `1px solid var(--border)` hairline card borders (no thick colored `border-left` stripes) and avoid native `<select>`.
   - Inject scoped `<style>` inside `ctx.effect(...)` and return a cleanup function removing it.
   - Use `ctx.get("workbench")?.appendComposerContext(text)` to push context snippets into the active chat composer, or `fetch("/<pluginId>/op", { method: "POST", body: ... })` to invoke `bridge.py`.
3. **Bundled AI Skill (`skills/<plugin-id>/SKILL.md`)**:
   - Document your MCP tool names and workflows here; Orlo automatically discovers this skill whenever the plugin is enabled.
4. **Packaging**:
   - Run `orlo plugin pack .` to build `<id>-v<version>.zip` and print its SHA-256 checksum + `plugins-index.json` catalog entry.
"#;

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };

    #[test]
    fn zip_pack_extract_unwrap_and_zip_slip_guards_work() {
        let tmp = std::env::temp_dir().join(format!("orlo_zip_test_{}", uuid::Uuid::new_v4().simple()));
        let src = tmp.join("src");
        let dst = tmp.join("dst");
        fs::create_dir_all(&src).unwrap();

        let entries = vec![
            (
                "my-plugin-1.0.0/plugin.json".to_string(),
                br#"{"id":"demo-zip","version":"1.0.0","label":"Demo Zip","client_script":"client.js"}"#.to_vec(),
            ),
            (
                "my-plugin-1.0.0/client.js".to_string(),
                b"console.log('ok');".to_vec(),
            ),
            (
                "my-plugin-1.0.0/skills/demo-skill/SKILL.md".to_string(),
                b"---\nname: demo-skill\ndescription: Demo bundled skill\n---\n# Demo\n".to_vec(),
            ),
        ];
        let zip_bytes = build_zip_archive_bytes(&entries).unwrap();
        let count = extract_zip_bytes(&zip_bytes, &dst).unwrap();
        assert_eq!(count, 3);
        // Single top-level `my-plugin-1.0.0/` must be auto-unwrapped
        assert!(dst.join("plugin.json").is_file());
        assert!(dst.join("client.js").is_file());
        assert!(dst.join("skills/demo-skill/SKILL.md").is_file());

        // Zip-Slip path traversal must be rejected
        let evil = build_zip_archive_bytes(&[("../evil.txt".to_string(), b"nope".to_vec())]).unwrap();
        let err = extract_zip_bytes(&evil, &tmp.join("evil_dst")).unwrap_err();
        assert!(err.contains("Zip-Slip") || err.contains("路径穿越"), "got: {}", err);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn scaffold_pack_mock_marketplace_install_bundled_skill_and_uninstall_roundtrip() {
        let data_dir = std::env::temp_dir().join(format!("orlo_phub_{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(data_dir.join("registry")).unwrap();
        fs::write(
            data_dir.join("registry/tools.json"),
            r#"{"tools":{"orlo-runtime":{"enabled":true}}}"#,
        )
        .unwrap();

        // 1. Scaffold a new fullstack plugin into an external dev dir (without registering yet)
        let dev_root = data_dir.join("ext_dev");
        let scaf = scaffold_plugin_template(
            &data_dir,
            PluginScaffoldRequest {
                plugin_id: "can-bus-inspector".to_string(),
                label: "CAN 总线分析仪".to_string(),
                description: "CAN 帧解码与波形分栏插件".to_string(),
                template: "fullstack_ui_mcp".to_string(),
                target_dir: Some(dev_root.to_string_lossy().to_string()),
                register_now: false,
                add_as_project: false,
            },
        )
        .unwrap();
        assert_eq!(scaf["ok"], true);
        let scaf_dir = PathBuf::from(scaf["target_dir"].as_str().unwrap());
        assert!(scaf_dir.join("plugin.json").is_file());
        assert!(scaf_dir.join("client.js").is_file());
        assert!(scaf_dir.join("mcp_server.mjs").is_file());
        assert!(scaf_dir.join("skills/can-bus-inspector/SKILL.md").is_file());
        assert!(scaf_dir.join(".agents/skills/orlo-plugin-dev/SKILL.md").is_file());

        // 2. Pack into a distributable `.zip` and compute SHA-256
        let packed = pack_plugin_dir_to_zip(&scaf_dir, None).unwrap();
        let zip_path = PathBuf::from(packed["zip_path"].as_str().unwrap());
        let zip_sha = packed["sha256"].as_str().unwrap().to_string();
        let zip_bytes = fs::read(&zip_path).unwrap();

        // 3. Spin up zero-dependency local mock HTTP server for Marketplace JSON + GitHub Release + ZIP download
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://{}", addr);
        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop_flag);
        let base_clone = base_url.clone();
        let sha_for_srv = zip_sha.clone();
        let zip_for_srv = zip_bytes.clone();

        let srv_handle = std::thread::spawn(move || {
            while !stop_clone.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let mut req_buf = [0u8; 4096];
                        let n = stream.read(&mut req_buf).unwrap_or(0);
                        let req_line = String::from_utf8_lossy(&req_buf[..n])
                            .lines()
                            .next()
                            .unwrap_or("")
                            .to_string();
                        let path = req_line.split_whitespace().nth(1).unwrap_or("/");
                        let (ct, body): (&str, Vec<u8>) = if path.starts_with("/plugins-index.json") {
                            (
                                "application/json",
                                serde_json::to_vec(&json!({
                                    "plugins": [
                                        {
                                            "id": "can-bus-inspector",
                                            "name": "CAN 总线分析仪",
                                            "author": "TestAuthor",
                                            "version": "0.2.0",
                                            "repo": "acme/can-bus-inspector",
                                            "download_url": format!("{}/downloads/can-bus-inspector-v0.1.0.zip", base_clone),
                                            "sha256": sha_for_srv,
                                            "tags": ["hardware", "mcp", "ui"]
                                        }
                                    ]
                                }))
                                .unwrap(),
                            )
                        } else if path.starts_with("/repos/acme/can-bus-inspector/releases/latest") {
                            (
                                "application/json",
                                serde_json::to_vec(&json!({
                                    "tag_name": "v0.2.0",
                                    "assets": [
                                        {
                                            "name": "can-bus-inspector-v0.2.0.zip",
                                            "url": format!("{}/downloads/can-bus-inspector-v0.1.0.zip", base_clone),
                                            "digest": format!("sha256:{}", sha_for_srv)
                                        }
                                    ]
                                }))
                                .unwrap(),
                            )
                        } else {
                            ("application/octet-stream", zip_for_srv.clone())
                        };
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            ct,
                            body.len()
                        );
                        let _ = stream.write_all(hdr.as_bytes());
                        let _ = stream.write_all(&body);
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        // 4. Configure custom marketplace index URL and fetch catalog
        save_marketplace_sources(&data_dir, vec![format!("{}/plugins-index.json", base_url)]).unwrap();
        let cat_before = fetch_marketplace_catalog(&data_dir, true).await;
        assert_eq!(cat_before["plugins"][0]["id"], "can-bus-inspector");
        assert_eq!(cat_before["plugins"][0]["installed"], false);

        // 5. Install from direct URL with SHA-256 verification (v0.1.0)
        let inst = install_plugin_with_api_base(
            &data_dir,
            PluginInstallRequest {
                source: format!("{}/downloads/can-bus-inspector-v0.1.0.zip", base_url),
                version: Some("0.1.0".to_string()),
                sha256: Some(zip_sha.clone()),
                ..Default::default()
            },
            &base_url,
        )
        .await
        .unwrap();
        assert_eq!(inst["ok"], true);
        assert_eq!(inst["installed_ids"][0], "can-bus-inspector");

        // Verify `${PLUGIN_DIR}` expanded in MCP args and bundled skill discovered via `skills::discover_skills`
        let merged = crate::mcp::load_tools_merged(&data_dir);
        let mcp_arg = merged["can-bus-inspector"]["mcp"]["args"][0].as_str().unwrap();
        assert!(Path::new(mcp_arg).is_file(), "MCP script path must resolve to extracted file: {}", mcp_arg);
        let discovered = crate::skills::discover_skills(&data_dir);
        assert!(
            discovered.iter().any(|sk| {
                sk.get("name").and_then(|v| v.as_str()) == Some("can-bus-inspector")
                    && sk.get("source").and_then(|v| v.as_str()) == Some("plugin:can-bus-inspector")
            }),
            "skills::discover_skills must include bundled plugin SKILL.md when enabled"
        );

        // Catalog now marks `installed: true` and `update_available: true` (0.1.0 < 0.2.0)
        let cat_after = fetch_marketplace_catalog(&data_dir, false).await;
        assert_eq!(cat_after["plugins"][0]["installed"], true);
        assert_eq!(cat_after["plugins"][0]["installed_version"], "0.1.0");
        assert_eq!(cat_after["plugins"][0]["update_available"], true);

        // Check updates & upgrade in-place from mock GitHub Release (`0.1.0` -> `0.2.0`)
        // First record `repo` so `check_installed_plugin_updates_with_api_base` queries `/repos/acme/can-bus-inspector/releases/latest`
        let inst_gh = install_plugin_with_api_base(
            &data_dir,
            PluginInstallRequest {
                source: "acme/can-bus-inspector".to_string(),
                ..Default::default()
            },
            &base_url,
        )
        .await
        .unwrap();
        assert_eq!(inst_gh["version"], "0.2.0");

        // 6. Uninstall removes managed `.state/plugins/can-bus-inspector` AND unmounts its bundled skill cleanly
        let managed_dir = managed_plugins_root(&data_dir).join("can-bus-inspector");
        assert!(managed_dir.is_dir());
        let uninst = uninstall_plugin(&data_dir, "can-bus-inspector").unwrap();
        assert_eq!(uninst["deleted_managed_files"], true);
        assert!(!managed_dir.exists());
        assert!(scaf_dir.is_dir(), "external scaffold dev folder must never be deleted");
        let discovered_after = crate::skills::discover_skills(&data_dir);
        assert!(
            !discovered_after
                .iter()
                .any(|sk| sk.get("source").and_then(|v| v.as_str()) == Some("plugin:can-bus-inspector")),
            "uninstalled plugin skill must disappear immediately from discover_skills"
        );

        stop_flag.store(true, Ordering::Relaxed);
        let _ = srv_handle.join();
        let _ = fs::remove_dir_all(&data_dir);
    }
}
