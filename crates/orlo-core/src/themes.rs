//! Open persistent Theme Registry & strict CSS token sanitization (R5).
//!
//! Persists active theme state and user/agent custom themes in `<data_dir>/runs/themes.json`.
//! All CSS custom properties and color values are validated against a strict allowlist to
//! prevent CSS injection (`url(...)`, `expression(...)`, `javascript:`, `;`, `{`, `}`).

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub const VALID_MODES: &[&str] = &["dark", "light"];
pub const VALID_STYLES: &[&str] = &["apple", "google", "soft", "graphite"];
const RESERVED_THEME_IDS: &[&str] = &[
    "light", "dark", "apple", "google", "soft", "graphite", "default", "reset", "list", "apply",
];

pub const ALLOWED_THEME_TOKENS: &[&str] = &[
    "--bg",
    "--bg-elev",
    "--panel",
    "--panel-2",
    "--surface",
    "--border",
    "--text",
    "--text-muted",
    "--accent",
    "--accent-soft",
    "--accent-fg",
    "--ok",
    "--warn",
    "--danger",
    "--radius-md",
    "--radius-lg",
    "--chat-max-width",
];

const MAX_TOKENS_PER_THEME: usize = 24;
const MAX_WALLPAPER_BYTES: usize = 15 * 1024 * 1024;
pub const VALID_WALLPAPER_FITS: &[&str] = &["cover", "contain", "tile"];
pub const VALID_WALLPAPER_SCOPES: &[&str] = &["all", "chat"];

pub const CURRENT_THEME_SCHEMA_VERSION: u32 = 1;

fn default_theme_schema_version() -> u32 {
    CURRENT_THEME_SCHEMA_VERSION
}

fn default_wallpaper_opacity() -> f64 {
    0.24
}

fn default_wallpaper_fit() -> String {
    "cover".to_string()
}

fn default_wallpaper_scope() -> String {
    "all".to_string()
}

fn default_wallpaper_scrim() -> f64 {
    0.35
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ThemeWallpaper {
    #[serde(default)]
    pub image_url: String,
    #[serde(default = "default_wallpaper_opacity")]
    pub opacity: f64,
    #[serde(default)]
    pub blur_px: f64,
    #[serde(default = "default_wallpaper_fit")]
    pub fit: String,
    #[serde(default = "default_wallpaper_scope")]
    pub scope: String,
    #[serde(default = "default_wallpaper_scrim")]
    pub scrim: f64,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

impl Default for ThemeWallpaper {
    fn default() -> Self {
        Self {
            image_url: String::new(),
            opacity: default_wallpaper_opacity(),
            blur_px: 0.0,
            fit: default_wallpaper_fit(),
            scope: default_wallpaper_scope(),
            scrim: default_wallpaper_scrim(),
            extra: BTreeMap::new(),
        }
    }
}

fn theme_file_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn now_unix_f64() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ColorPalette {
    #[serde(default)]
    pub background: String,
    #[serde(default)]
    pub foreground: String,
    #[serde(default)]
    pub accent: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomColors {
    #[serde(default)]
    pub light: ColorPalette,
    #[serde(default)]
    pub dark: ColorPalette,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActiveTheme {
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default = "default_style")]
    pub style: String,
    #[serde(default)]
    pub custom_theme_id: Option<String>,
    #[serde(default)]
    pub custom_colors: CustomColors,
    #[serde(default)]
    pub tokens: BTreeMap<String, String>,
    #[serde(default)]
    pub wallpaper: ThemeWallpaper,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

fn default_mode() -> String {
    "dark".to_string()
}

fn default_style() -> String {
    "apple".to_string()
}

impl Default for ActiveTheme {
    fn default() -> Self {
        Self {
            mode: default_mode(),
            style: default_style(),
            custom_theme_id: None,
            custom_colors: CustomColors::default(),
            tokens: BTreeMap::new(),
            wallpaper: ThemeWallpaper::default(),
            extra: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CustomTheme {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_style")]
    pub base_style: String,
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default)]
    pub custom_colors: CustomColors,
    #[serde(default)]
    pub tokens: BTreeMap<String, String>,
    #[serde(default)]
    pub wallpaper: ThemeWallpaper,
    #[serde(default)]
    pub created_at: f64,
    #[serde(default)]
    pub updated_at: f64,
    #[serde(default = "default_source")]
    pub source: String,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

fn default_source() -> String {
    "user".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThemeStoreData {
    #[serde(default = "default_theme_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub active: ActiveTheme,
    #[serde(default)]
    pub custom_themes: Vec<CustomTheme>,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

impl Default for ThemeStoreData {
    fn default() -> Self {
        Self {
            schema_version: default_theme_schema_version(),
            active: ActiveTheme::default(),
            custom_themes: Vec::new(),
            extra: BTreeMap::new(),
        }
    }
}

pub fn built_in_styles_json() -> Value {
    json!([
        { "id": "apple", "label": "Apple 极简", "description": "高清晰度苹果原生极简质感" },
        { "id": "google", "label": "Google Material", "description": "清晰层次与明快蓝调交互" },
        { "id": "soft", "label": "柔和浅彩", "description": "低对比度柔和护眼微彩界面" },
        { "id": "graphite", "label": "深邃石墨", "description": "沉稳低眩光石墨工程面板" }
    ])
}

pub fn built_in_modes_json() -> Value {
    json!([
        { "id": "dark", "label": "深色 (Dark)" },
        { "id": "light", "label": "浅色 (Light)" }
    ])
}

fn validate_mode(raw: &str) -> Result<String, String> {
    let norm = raw.trim().to_ascii_lowercase();
    if VALID_MODES.contains(&norm.as_str()) {
        Ok(norm)
    } else {
        Err(format!("Invalid theme mode `{}` (expected dark or light)", raw))
    }
}

fn validate_style(raw: &str) -> Result<String, String> {
    let norm = raw.trim().to_ascii_lowercase();
    if VALID_STYLES.contains(&norm.as_str()) {
        Ok(norm)
    } else {
        Err(format!(
            "Invalid theme style `{}` (expected apple, google, soft, or graphite)",
            raw
        ))
    }
}

pub fn validate_hex_color(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let re = Regex::new(r"^#[0-9a-fA-F]{6}$").expect("valid hex regex");
    if re.is_match(trimmed) {
        Ok(trimmed.to_ascii_lowercase())
    } else {
        Err(format!(
            "Invalid hex color `{}` (expected empty or #RRGGBB)",
            raw
        ))
    }
}

fn validate_palette(p: &ColorPalette) -> Result<ColorPalette, String> {
    Ok(ColorPalette {
        background: validate_hex_color(&p.background)?,
        foreground: validate_hex_color(&p.foreground)?,
        accent: validate_hex_color(&p.accent)?,
    })
}

fn validate_custom_colors(cc: &CustomColors) -> Result<CustomColors, String> {
    Ok(CustomColors {
        light: validate_palette(&cc.light)?,
        dark: validate_palette(&cc.dark)?,
    })
}

pub fn validate_wallpaper(wp: &ThemeWallpaper) -> Result<ThemeWallpaper, String> {
    let url = wp.image_url.trim().to_string();
    if !url.is_empty() {
        if url.contains("..")
            || url.contains('\\')
            || url.contains(')')
            || url.contains('(')
            || url.contains('"')
            || url.contains('\'')
            || url.contains(';')
            || url.contains('\n')
            || url.contains('\r')
        {
            return Err("Invalid or unsafe wallpaper image_url".to_string());
        }
        static RE_LOCAL: OnceLock<Regex> = OnceLock::new();
        let re_local = RE_LOCAL.get_or_init(|| {
            Regex::new(r"^/api/themes/wallpapers/[a-zA-Z0-9._-]+\.(?:png|jpe?g|webp|gif)$")
                .expect("valid static local wallpaper url regex")
        });
        if !re_local.is_match(&url) {
            return Err(
                "Wallpaper image_url must be a locally uploaded /api/themes/wallpapers/<file> raster image"
                    .to_string(),
            );
        }
    }

    let fit = wp.fit.trim().to_ascii_lowercase();
    let fit_norm = if VALID_WALLPAPER_FITS.contains(&fit.as_str()) {
        fit
    } else {
        default_wallpaper_fit()
    };

    let scope = wp.scope.trim().to_ascii_lowercase();
    let scope_norm = if VALID_WALLPAPER_SCOPES.contains(&scope.as_str()) {
        scope
    } else {
        default_wallpaper_scope()
    };

    let opacity = if wp.opacity.is_finite() {
        wp.opacity.clamp(0.05, 1.0)
    } else {
        default_wallpaper_opacity()
    };
    let blur_px = if wp.blur_px.is_finite() {
        wp.blur_px.clamp(0.0, 32.0)
    } else {
        0.0
    };
    let scrim = if wp.scrim.is_finite() {
        wp.scrim.clamp(0.0, 0.85)
    } else {
        default_wallpaper_scrim()
    };

    Ok(ThemeWallpaper {
        image_url: url,
        opacity,
        blur_px,
        fit: fit_norm,
        scope: scope_norm,
        scrim,
        extra: wp.extra.clone(),
    })
}

fn parse_wallpaper_from_value(v: &Value) -> Result<ThemeWallpaper, String> {
    if v.is_null() {
        return Ok(ThemeWallpaper::default());
    }
    let parsed: ThemeWallpaper = serde_json::from_value(v.clone())
        .map_err(|e| format!("Invalid wallpaper config: {}", e))?;
    validate_wallpaper(&parsed)
}

fn wallpapers_dir(data_dir: &Path) -> std::path::PathBuf {
    data_dir.join("runs").join("theme_wallpapers")
}

fn detect_raster_image(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.len() >= 8 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        return Some(("png", "image/png"));
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some(("jpg", "image/jpeg"));
    }
    if bytes.len() >= 6 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        return Some(("gif", "image/gif"));
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(("webp", "image/webp"));
    }
    None
}

/// Validates magic bytes (PNG/JPEG/WebP/GIF) and persists a local theme wallpaper asset.
pub fn save_wallpaper_bytes(
    data_dir: &Path,
    original_name: &str,
    bytes: &[u8],
) -> Result<Value, String> {
    if bytes.is_empty() {
        return Err("Wallpaper image cannot be empty".to_string());
    }
    if bytes.len() > MAX_WALLPAPER_BYTES {
        return Err(format!(
            "Wallpaper exceeds maximum size of {} MB",
            MAX_WALLPAPER_BYTES / (1024 * 1024)
        ));
    }
    let Some((ext, mime)) = detect_raster_image(bytes) else {
        return Err("Unsupported image format (only PNG, JPEG, WebP, GIF are allowed)".to_string());
    };
    let dir = wallpapers_dir(data_dir);
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create wallpapers dir: {}", e))?;
    let stored_name = format!("wp_{}.{}", &uuid::Uuid::new_v4().simple().to_string()[..12], ext);
    let target = dir.join(&stored_name);
    fs::write(&target, bytes).map_err(|e| format!("Failed to save wallpaper file: {}", e))?;

    let clean_orig = Path::new(original_name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("wallpaper")
        .chars()
        .take(80)
        .collect::<String>();

    Ok(json!({
        "ok": true,
        "filename": stored_name,
        "original_name": clean_orig,
        "url": format!("/api/themes/wallpapers/{}", stored_name),
        "size_bytes": bytes.len(),
        "mime_type": mime,
    }))
}

pub fn resolve_wallpaper_path(
    data_dir: &Path,
    filename: &str,
) -> Result<(std::path::PathBuf, &'static str), String> {
    let trimmed = filename.trim();
    static RE_FILENAME: OnceLock<Regex> = OnceLock::new();
    let re = RE_FILENAME.get_or_init(|| {
        Regex::new(r"^[a-zA-Z0-9._-]+\.(png|jpe?g|webp|gif)$")
            .expect("valid static wallpaper filename regex")
    });
    if trimmed.contains("..") || trimmed.contains('/') || trimmed.contains('\\') || !re.is_match(trimmed) {
        return Err("Invalid wallpaper filename".to_string());
    }
    let path = wallpapers_dir(data_dir).join(trimmed);
    if !path.is_file() {
        return Err("Wallpaper not found".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    let mime = if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else {
        "image/gif"
    };
    Ok((path, mime))
}

pub fn list_wallpapers(data_dir: &Path) -> Vec<Value> {
    let dir = wallpapers_dir(data_dir);
    let Ok(rd) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut rows: Vec<(u64, Value)> = Vec::new();
    for entry in rd.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(fname) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if resolve_wallpaper_path(data_dir, fname).is_err() {
            continue;
        }
        let meta = entry.metadata().ok();
        let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
        let mtime = meta
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        rows.push((
            mtime,
            json!({
                "filename": fname,
                "url": format!("/api/themes/wallpapers/{}", fname),
                "size_bytes": size,
                "updated_at": mtime,
            }),
        ));
    }
    rows.sort_by(|a, b| b.0.cmp(&a.0));
    rows.into_iter().map(|(_, v)| v).collect()
}

pub fn delete_wallpaper(data_dir: &Path, filename: &str) -> Result<bool, String> {
    let (path, _) = resolve_wallpaper_path(data_dir, filename)?;
    fs::remove_file(&path).map_err(|e| format!("Failed to delete wallpaper: {}", e))?;
    Ok(true)
}

pub fn validate_css_token_value(key: &str, raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("Empty CSS token value for `{}`", key));
    }
    if trimmed.len() > 120 {
        return Err(format!("CSS token value too long for `{}`", key));
    }
    let lower = trimmed.to_ascii_lowercase();
    let forbidden = [
        "url(",
        "expression(",
        "javascript:",
        "@import",
        "behavior:",
        ";",
        "{",
        "}",
        "<",
        ">",
        "\\",
        "/*",
        "*/",
        "\n",
        "\r",
    ];
    for bad in forbidden {
        if lower.contains(bad) {
            return Err(format!(
                "Unsafe CSS token value rejected for `{}` (disallowed sequence `{}`)",
                key, bad
            ));
        }
    }

    static RE_HEX: OnceLock<Regex> = OnceLock::new();
    static RE_FUNC: OnceLock<Regex> = OnceLock::new();
    static RE_LEN: OnceLock<Regex> = OnceLock::new();
    let re_hex = RE_HEX.get_or_init(|| {
        Regex::new(r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$")
            .expect("valid static css hex regex")
    });
    let re_func = RE_FUNC.get_or_init(|| {
        Regex::new(
            r"^(?:rgb|rgba|hsl|hsla|color-mix|clamp|min|max)\([0-9a-zA-Z#%,.\s/+\-]+\)$",
        )
        .expect("valid static css func regex")
    });
    let re_len = RE_LEN.get_or_init(|| {
        Regex::new(r"^\d+(?:\.\d+)?(?:px|rem|em|vw|vh|%)$")
            .expect("valid static css length regex")
    });

    if re_hex.is_match(trimmed) || re_func.is_match(trimmed) || re_len.is_match(trimmed) {
        Ok(trimmed.to_string())
    } else {
        Err(format!(
            "Invalid CSS token value `{}` for `{}` (expected hex, rgb/rgba/hsl/color-mix, or px/rem/clamp)",
            trimmed, key
        ))
    }
}

pub fn validate_tokens(
    tokens: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>, String> {
    if tokens.len() > MAX_TOKENS_PER_THEME {
        return Err(format!(
            "Too many CSS tokens ({} > max {})",
            tokens.len(),
            MAX_TOKENS_PER_THEME
        ));
    }
    let mut out = BTreeMap::new();
    for (k, v) in tokens {
        let key = k.trim();
        if !ALLOWED_THEME_TOKENS.contains(&key) {
            return Err(format!("Unsupported or disallowed CSS token `{}`", key));
        }
        let clean_v = validate_css_token_value(key, v)?;
        out.insert(key.to_string(), clean_v);
    }
    Ok(out)
}

pub fn normalize_theme_id(raw_id: Option<&str>, fallback_name: &str) -> Result<String, String> {
    static RE_SLUG: OnceLock<Regex> = OnceLock::new();
    let re_slug = RE_SLUG.get_or_init(|| {
        Regex::new(r"^[a-z0-9][a-z0-9_-]{0,47}$").expect("valid static theme slug regex")
    });
    if let Some(raw) = raw_id.map(str::trim).filter(|s| !s.is_empty()) {
        let slug = raw.to_ascii_lowercase().replace(' ', "-");
        if RESERVED_THEME_IDS.contains(&slug.as_str()) {
            return Err(format!("Theme id `{}` is reserved", slug));
        }
        if !re_slug.is_match(&slug) {
            return Err(format!(
                "Invalid theme id `{}` (must match ^[a-z0-9][a-z0-9_-]{{0,47}}$)",
                raw
            ));
        }
        return Ok(slug);
    }

    // Derive slug from ASCII letters/digits in name, or generate deterministic-safe fallback
    let mut derived = String::new();
    let mut last_dash = false;
    for ch in fallback_name.chars() {
        if ch.is_ascii_alphanumeric() {
            derived.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if (ch == '-' || ch == '_' || ch.is_whitespace()) && !derived.is_empty() && !last_dash {
            derived.push('-');
            last_dash = true;
        }
        if derived.len() >= 36 {
            break;
        }
    }
    let derived = derived.trim_matches('-').to_string();
    if !derived.is_empty()
        && !RESERVED_THEME_IDS.contains(&derived.as_str())
        && re_slug.is_match(&derived)
    {
        return Ok(derived);
    }

    let suffix = &uuid::Uuid::new_v4().simple().to_string()[..8];
    Ok(format!("custom-{}", suffix))
}

fn themes_file_path(data_dir: &Path) -> std::path::PathBuf {
    data_dir.join("runs").join("themes.json")
}

fn read_store_unlocked(data_dir: &Path) -> ThemeStoreData {
    let fp = themes_file_path(data_dir);
    let mut store = fs::read_to_string(&fp)
        .ok()
        .and_then(|s| serde_json::from_str::<ThemeStoreData>(&s).ok())
        .unwrap_or_default();
    if !VALID_MODES.contains(&store.active.mode.as_str()) {
        store.active.mode = default_mode();
    }
    if !VALID_STYLES.contains(&store.active.style.as_str()) {
        store.active.style = default_style();
    }
    store
}

fn write_store_unlocked(data_dir: &Path, store: &ThemeStoreData) -> Result<(), String> {
    let fp = themes_file_path(data_dir);
    if let Some(parent) = fp.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create runs dir: {}", e))?;
    }
    let text = serde_json::to_string_pretty(store)
        .map_err(|e| format!("Failed to serialize themes.json: {}", e))?;
    fs::write(&fp, format!("{}\n", text))
        .map_err(|e| format!("Failed to write themes.json: {}", e))
}

pub fn load_themes(data_dir: &Path) -> ThemeStoreData {
    let _g = theme_file_lock().lock().unwrap_or_else(|e| e.into_inner());
    read_store_unlocked(data_dir)
}

pub fn get_active_theme(data_dir: &Path) -> ActiveTheme {
    load_themes(data_dir).active
}

pub fn list_themes_json(data_dir: &Path) -> Value {
    let store = load_themes(data_dir);
    json!({
        "schema_version": store.schema_version,
        "built_in_styles": built_in_styles_json(),
        "built_in_modes": built_in_modes_json(),
        "allowed_tokens": ALLOWED_THEME_TOKENS,
        "active": store.active,
        "custom_themes": store.custom_themes,
        "wallpapers": list_wallpapers(data_dir),
    })
}

fn parse_tokens_from_value(v: &Value) -> Result<BTreeMap<String, String>, String> {
    let Some(obj) = v.as_object() else {
        return Err("`tokens` must be an object mapping CSS custom property names to values".to_string());
    };
    let mut map = BTreeMap::new();
    for (k, val) in obj {
        let Some(s) = val.as_str() else {
            return Err(format!("Token `{}` value must be a string", k));
        };
        map.insert(k.clone(), s.to_string());
    }
    validate_tokens(&map)
}

fn parse_custom_colors_from_value(v: &Value) -> Result<CustomColors, String> {
    let parsed: CustomColors = serde_json::from_value(v.clone())
        .map_err(|e| format!("Invalid custom_colors format: {}", e))?;
    validate_custom_colors(&parsed)
}

/// Applies mode, style, custom_theme_id, custom_colors, and/or tokens into `active`.
pub fn apply_theme(data_dir: &Path, patch: &Value) -> Result<ActiveTheme, String> {
    let _g = theme_file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut store = read_store_unlocked(data_dir);
    let mut next = store.active.clone();

    if let Some(cid_val) = patch.get("custom_theme_id") {
        if cid_val.is_null() || cid_val.as_str().map(|s| s.trim().is_empty()).unwrap_or(false) {
            next.custom_theme_id = None;
        } else if let Some(cid) = cid_val.as_str().map(str::trim) {
            let found = store
                .custom_themes
                .iter()
                .find(|t| t.id.eq_ignore_ascii_case(cid))
                .cloned()
                .ok_or_else(|| format!("Custom theme `{}` not found", cid))?;
            next.custom_theme_id = Some(found.id.clone());
            next.mode = found.mode.clone();
            next.style = found.base_style.clone();
            next.custom_colors = found.custom_colors.clone();
            next.tokens = found.tokens.clone();
            next.wallpaper = found.wallpaper.clone();
        }
    }

    if let Some(m) = patch.get("mode").and_then(|v| v.as_str()) {
        let new_mode = validate_mode(m)?;
        let mode_changed = new_mode != next.mode;
        next.mode = new_mode.clone();
        if mode_changed
            && patch.get("tokens").is_none()
            && patch.get("custom_theme_id").is_none()
        {
            // Never leak single-mode inline CSS tokens (e.g. dark --bg/--text) into the opposite mode.
            // If an active custom theme defines tokens for `new_mode`, restore them; otherwise rely on
            // `custom_colors.{light,dark}` + base `[data-theme]` variables for clean contrast.
            if let Some(cid) = next.custom_theme_id.as_deref() {
                if let Some(found) = store
                    .custom_themes
                    .iter()
                    .find(|t| t.id.eq_ignore_ascii_case(cid))
                {
                    if found.mode == new_mode {
                        next.tokens = found.tokens.clone();
                    } else {
                        next.tokens.clear();
                    }
                } else {
                    next.tokens.clear();
                }
            } else {
                next.tokens.clear();
            }
        }
    }
    if let Some(s) = patch.get("style").and_then(|v| v.as_str()) {
        next.style = validate_style(s)?;
        // Explicit switch to a built-in preset without specifying custom_theme_id clears custom theme overlay
        if patch.get("custom_theme_id").is_none()
            && patch.get("tokens").is_none()
            && patch.get("custom_colors").is_none()
        {
            next.custom_theme_id = None;
            next.tokens.clear();
        }
    }
    if let Some(cc_val) = patch.get("custom_colors").filter(|v| !v.is_null()) {
        next.custom_colors = parse_custom_colors_from_value(cc_val)?;
    }
    if let Some(tok_val) = patch.get("tokens").filter(|v| !v.is_null()) {
        next.tokens = parse_tokens_from_value(tok_val)?;
    }
    if let Some(wp_val) = patch.get("wallpaper") {
        next.wallpaper = parse_wallpaper_from_value(wp_val)?;
    }

    store.active = next.clone();
    write_store_unlocked(data_dir, &store)?;
    Ok(next)
}

/// Upserts a custom theme and optionally applies it immediately.
pub fn save_custom_theme(
    data_dir: &Path,
    payload: &Value,
) -> Result<(CustomTheme, ActiveTheme), String> {
    let name = payload
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Theme `name` is required".to_string())?
        .chars()
        .take(64)
        .collect::<String>();

    let id = normalize_theme_id(payload.get("id").and_then(|v| v.as_str()), &name)?;
    let description = payload
        .get("description")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().chars().take(240).collect::<String>())
        .unwrap_or_default();

    let mode = match payload.get("mode").and_then(|v| v.as_str()) {
        Some(m) if !m.trim().is_empty() => validate_mode(m)?,
        _ => default_mode(),
    };
    let base_style = match payload
        .get("base_style")
        .or_else(|| payload.get("style"))
        .and_then(|v| v.as_str())
    {
        Some(s) if !s.trim().is_empty() => validate_style(s)?,
        _ => default_style(),
    };

    let custom_colors = match payload.get("custom_colors").filter(|v| !v.is_null()) {
        Some(v) => parse_custom_colors_from_value(v)?,
        None => CustomColors::default(),
    };
    let tokens = match payload.get("tokens").filter(|v| !v.is_null()) {
        Some(v) => parse_tokens_from_value(v)?,
        None => BTreeMap::new(),
    };
    let wallpaper = match payload.get("wallpaper") {
        Some(v) => parse_wallpaper_from_value(v)?,
        None => ThemeWallpaper::default(),
    };

    let source_raw = payload
        .get("source")
        .and_then(|v| v.as_str())
        .unwrap_or("user")
        .trim()
        .to_ascii_lowercase();
    let source = match source_raw.as_str() {
        "user" | "agent" | "api" => source_raw,
        _ => "api".to_string(),
    };

    let should_apply = payload
        .get("apply")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let _g = theme_file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut store = read_store_unlocked(data_dir);
    let now = now_unix_f64();

    let existing_theme = store.custom_themes.iter().find(|t| t.id == id);
    let created_at = existing_theme.map(|t| t.created_at).unwrap_or(now);
    let preserved_extra = existing_theme
        .map(|t| t.extra.clone())
        .unwrap_or_default();

    let theme = CustomTheme {
        id: id.clone(),
        name,
        description,
        base_style: base_style.clone(),
        mode: mode.clone(),
        custom_colors: custom_colors.clone(),
        tokens: tokens.clone(),
        wallpaper: wallpaper.clone(),
        created_at,
        updated_at: now,
        source,
        extra: preserved_extra,
    };

    if let Some(pos) = store.custom_themes.iter().position(|t| t.id == id) {
        store.custom_themes[pos] = theme.clone();
    } else {
        store.custom_themes.push(theme.clone());
    }

    if should_apply || store.active.custom_theme_id.as_deref() == Some(id.as_str()) {
        let active_extra = store.active.extra.clone();
        store.active = ActiveTheme {
            mode,
            style: base_style,
            custom_theme_id: Some(id),
            custom_colors,
            tokens,
            wallpaper,
            extra: active_extra,
        };
    }

    let active = store.active.clone();
    write_store_unlocked(data_dir, &store)?;
    Ok((theme, active))
}

/// Deletes a custom theme; if active, cleanly falls back without custom tokens.
pub fn delete_custom_theme(data_dir: &Path, theme_id: &str) -> Result<ActiveTheme, String> {
    let needle = theme_id.trim();
    if needle.is_empty() {
        return Err("theme_id is required".to_string());
    }
    let _g = theme_file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut store = read_store_unlocked(data_dir);
    let before = store.custom_themes.len();
    store
        .custom_themes
        .retain(|t| !t.id.eq_ignore_ascii_case(needle));
    if store.custom_themes.len() == before {
        return Err(format!("Custom theme `{}` not found", needle));
    }
    if store
        .active
        .custom_theme_id
        .as_deref()
        .map(|id| id.eq_ignore_ascii_case(needle))
        .unwrap_or(false)
    {
        store.active.custom_theme_id = None;
        store.active.custom_colors = CustomColors::default();
        store.active.tokens.clear();
        store.active.wallpaper = ThemeWallpaper::default();
    }
    let active = store.active.clone();
    write_store_unlocked(data_dir, &store)?;
    Ok(active)
}

/// Resets active theme back to default (`dark` + `apple`, zero custom overrides).
pub fn reset_theme(data_dir: &Path) -> Result<ActiveTheme, String> {
    let _g = theme_file_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut store = read_store_unlocked(data_dir);
    store.active = ActiveTheme::default();
    let active = store.active.clone();
    write_store_unlocked(data_dir, &store)?;
    Ok(active)
}

/// Parses a fenced ```` ```wf_theme_spec ... ``` ```` JSON object from an Agent response.
pub fn parse_theme_spec_from_text(text: &str) -> Option<Value> {
    let re = Regex::new(r"(?s)```wf_theme_spec\s*(\{.*?\})\s*```").ok()?;
    if let Some(cap) = re.captures(text) {
        if let Ok(val) = serde_json::from_str::<Value>(cap[1].trim()) {
            if val.is_object() {
                return Some(val);
            }
        }
    }
    // Fallback: fenced json block containing "name" and ("tokens" or "custom_colors")
    let re_json = Regex::new(r"(?s)```(?:json)?\s*(\{.*?\})\s*```").ok()?;
    for cap in re_json.captures_iter(text) {
        if let Ok(val) = serde_json::from_str::<Value>(cap[1].trim()) {
            if val.is_object()
                && val.get("name").and_then(|v| v.as_str()).is_some()
                && (val.get("tokens").is_some() || val.get("custom_colors").is_some())
            {
                return Some(val);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ade_themes_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();
        dir
    }

    #[test]
    fn theme_crud_apply_reset_and_css_injection_rejection() {
        let dir = mk_dir();
        let initial = get_active_theme(&dir);
        assert_eq!(initial.mode, "dark");
        assert_eq!(initial.style, "apple");

        // Reject CSS injection attempts
        assert!(save_custom_theme(
            &dir,
            &json!({
                "id": "evil-theme",
                "name": "Evil",
                "tokens": { "--bg": "url(javascript:alert(1))" }
            })
        )
        .is_err());

        assert!(save_custom_theme(
            &dir,
            &json!({
                "id": "evil-semi",
                "name": "Evil Semi",
                "tokens": { "--accent": "#ff0000; background: url(http://x)" }
            })
        )
        .is_err());

        assert!(save_custom_theme(
            &dir,
            &json!({
                "id": "dark",
                "name": "Reserved"
            })
        )
        .is_err());

        assert!(save_custom_theme(
            &dir,
            &json!({
                "id": "bad-token-key",
                "name": "Bad Key",
                "tokens": { "--unknown-prop": "#112233" }
            })
        )
        .is_err());

        // Valid custom theme save + apply
        let (saved, active) = save_custom_theme(
            &dir,
            &json!({
                "id": "forest-focus",
                "name": "护眼森林绿",
                "description": "Low glare green",
                "base_style": "soft",
                "mode": "dark",
                "custom_colors": {
                    "dark": { "background": "#0F1914", "foreground": "#e3efe8", "accent": "#4cc38a" }
                },
                "tokens": {
                    "--bg": "#0f1914",
                    "--accent": "#4cc38a",
                    "--radius-md": "10px"
                },
                "apply": true,
                "source": "agent"
            }),
        )
        .unwrap();
        assert_eq!(saved.id, "forest-focus");
        assert_eq!(active.custom_theme_id.as_deref(), Some("forest-focus"));
        assert_eq!(active.tokens.get("--accent").map(String::as_str), Some("#4cc38a"));
        assert_eq!(active.custom_colors.dark.background, "#0f1914");

        // Persists on reload
        let reloaded = get_active_theme(&dir);
        assert_eq!(reloaded.custom_theme_id.as_deref(), Some("forest-focus"));

        // Switching mode (dark -> light) clears single-mode dark tokens so contrast never breaks,
        // while switching back to dark restores forest-focus tokens cleanly
        let light_mode = apply_theme(&dir, &json!({ "mode": "light" })).unwrap();
        assert_eq!(light_mode.mode, "light");
        assert!(light_mode.tokens.is_empty());
        let dark_again = apply_theme(&dir, &json!({ "mode": "dark" })).unwrap();
        assert_eq!(dark_again.mode, "dark");
        assert_eq!(dark_again.tokens.get("--accent").map(String::as_str), Some("#4cc38a"));

        // Reset restores defaults cleanly
        let reset = reset_theme(&dir).unwrap();
        assert_eq!(reset.mode, "dark");
        assert_eq!(reset.style, "apple");
        assert!(reset.custom_theme_id.is_none());
        assert!(reset.tokens.is_empty());

        // Apply by custom_theme_id then delete active falls back cleanly
        let applied = apply_theme(&dir, &json!({ "custom_theme_id": "forest-focus" })).unwrap();
        assert_eq!(applied.custom_theme_id.as_deref(), Some("forest-focus"));
        let after_del = delete_custom_theme(&dir, "forest-focus").unwrap();
        assert!(after_del.custom_theme_id.is_none());
        assert!(after_del.tokens.is_empty());

        // Parse fenced wf_theme_spec
        let sample = "好的！\n```wf_theme_spec\n{\"name\":\"Ocean\",\"mode\":\"dark\",\"tokens\":{\"--accent\":\"#38bdf8\"}}\n```";
        let spec = parse_theme_spec_from_text(sample).unwrap();
        assert_eq!(spec["name"], "Ocean");

        // Wallpaper upload magic-byte check, security validation, and theme roundtrip
        assert!(save_wallpaper_bytes(&dir, "bad.svg", b"<svg></svg>").is_err());
        let fake_png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        let uploaded = save_wallpaper_bytes(&dir, "bg.png", fake_png).unwrap();
        let wp_url = uploaded["url"].as_str().unwrap().to_string();
        assert!(wp_url.starts_with("/api/themes/wallpapers/wp_"));
        assert_eq!(list_wallpapers(&dir).len(), 1);

        // Reject external SSRF / injection wallpaper URLs
        assert!(save_custom_theme(
            &dir,
            &json!({
                "id": "bad-wp",
                "name": "Bad WP",
                "wallpaper": { "image_url": "https://evil.example/x.png" }
            })
        )
        .is_err());

        // Save user custom theme with wallpaper & verify apply + reset
        let (wp_theme, wp_active) = save_custom_theme(
            &dir,
            &json!({
                "name": "我的深海壁纸主题",
                "mode": "dark",
                "base_style": "apple",
                "wallpaper": {
                    "image_url": wp_url,
                    "opacity": 0.35,
                    "blur_px": 6.0,
                    "fit": "cover",
                    "scope": "chat",
                    "scrim": 0.4
                },
                "apply": true,
                "source": "user"
            }),
        )
        .unwrap();
        assert_eq!(wp_active.wallpaper.image_url, wp_url);
        assert_eq!(wp_active.wallpaper.scope, "chat");
        let after_reset = reset_theme(&dir).unwrap();
        assert!(after_reset.wallpaper.image_url.is_empty());
        let reapplied = apply_theme(&dir, &json!({ "custom_theme_id": wp_theme.id })).unwrap();
        assert_eq!(reapplied.wallpaper.image_url, wp_url);

        let _ = fs::remove_dir_all(&dir);
    }
}
