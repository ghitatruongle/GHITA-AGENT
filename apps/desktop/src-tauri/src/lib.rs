use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Emitter, Listener, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::UpdaterExt;
use tokio::sync::RwLock;

mod proxy;
use proxy::{get_proxy_port, start_proxy_server, stop_proxy_server, ProxyState};

mod computer_use;
use computer_use::ComputerUseState;

mod terminal;
use terminal::TerminalManager;

// v1.1.1 Track 8: native LCS diff-stat (UI no longer stalls on big AI edits)
mod diff;
mod mobile_adb;

// --- Server sidecar state ---
struct ServerState {
    child: Option<std::process::Child>,
    port: u16,
    http_client: reqwest::Client,
    /// Guard flag to prevent concurrent start_server calls (race-condition safe)
    starting: bool,
}

// --- Security state for IPC ---
struct SecurityState {
    session_token: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ApprovedCommandResult {
    stdout: String,
    stderr: String,
    code: Option<i32>,
    success: bool,
}

pub fn command_is_blocked(command: &str) -> bool {
    let normalized = command.to_ascii_lowercase();
    let compact = normalized.split_whitespace().collect::<Vec<_>>().join(" ");
    compact.contains("rm -rf /")
        || compact.contains("rm -rf ~")
        || compact.contains("rm -fr /")
        || compact.contains("rm -r -f /")
        || compact.contains("format c:")
        || compact.contains("format.com c:")
        || compact.contains("mkfs.")
        || compact.contains("dd if=")
        || compact.contains(":(){ :|:& };:")
        || compact.contains("shutdown ")
        || compact.contains("reboot")
        || compact.contains("remove-item c:\\ -recurse")
        || compact.contains("remove-item -recurse c:\\")
        || compact.contains("rd /s /q c:")
        || compact.contains("rd /s /q d:")
        || compact.contains("rmdir /s /q c:")
        || compact.contains("diskpart")
        || compact.contains("cipher /w")
        || compact.contains("bcdedit")
        || compact.contains("reg delete hklm")
        || compact.contains("reg delete hkcu")
        // Audit src-tauri #12 (defense-in-depth — the native approval dialog in
        // execute_approved_command is the PRIMARY gate; a blocklist is inherently
        // bypassable). Cover obvious variants the old list missed.
        || compact.contains("rm -rf $home")
        || compact.contains("rm -rf ${home}")
        || compact.contains("rm -rf %userprofile%")
        || compact.contains("del /f /s /q c:\\")
        || compact.contains("del /f /s /q d:\\")
        || compact.contains("remove-item -path c:\\")
}

pub fn clamp_command_timeout(timeout_ms: Option<u64>) -> u64 {
    timeout_ms.unwrap_or(120_000).clamp(1_000, 300_000)
}

// --- Filesystem scope for IPC ---
// Renderer-initiated FS mutations are only allowed inside folders the user
// explicitly granted through a native dialog (`fs_request_access`). Grants are
// persisted to app data so they survive restarts. Reads stay open so the
// editor can browse any folder the user navigates to.
struct FsScopeState {
    roots: std::sync::Mutex<std::collections::HashSet<PathBuf>>,
}

fn normalize_path(p: &Path) -> PathBuf {
    // Audit src-tauri #9: canonicalize fails on Windows for verbatim-long paths
    // (>260 chars without a \\?\ prefix); the old code fell back to the RAW path,
    // so a symlink/junction pointing into a credential dir (.ssh) bypassed the
    // secret-path guard. Retry with the \\?\ verbatim prefix (resolves long paths
    // AND symlinks) before falling back to raw.
    #[allow(clippy::bind_instead_of_map)]
    let c = p
        .canonicalize()
        .or_else(|_| {
            #[cfg(windows)]
            if p.is_absolute() {
                let verbatim = PathBuf::from(format!(r"\\?\{}", p.display()));
                return verbatim.canonicalize();
            }
            Err(std::io::Error::other("canonicalize failed"))
        })
        .unwrap_or_else(|_| p.to_path_buf());
    let s = c.to_string_lossy();
    match s.strip_prefix(r"\\?\") {
        Some(stripped) => PathBuf::from(stripped.to_string()),
        None => c,
    }
}

/// Normalize a path that may not exist yet (write/mkdir targets): canonicalize
/// the nearest existing ancestor and append the remainder verbatim.
fn normalize_loose(p: &Path) -> PathBuf {
    if p.exists() {
        return normalize_path(p);
    }
    match p.parent() {
        Some(parent) if parent != p => {
            normalize_loose(parent).join(p.file_name().unwrap_or_default())
        }
        _ => p.to_path_buf(),
    }
}

fn normalized_lower(p: &Path) -> String {
    let s = normalize_path(p).to_string_lossy().into_owned();
    s.trim_end_matches(['/', '\\']).to_lowercase()
}

/// True when `child` equals `root` or lives underneath it (component-safe,
/// case-insensitive for Windows).
pub fn is_within_root(child: &Path, root: &Path) -> bool {
    let c = normalized_lower(child);
    let r = normalized_lower(root);
    if r.is_empty() || c.is_empty() {
        return false;
    }
    c == r || (c.starts_with(&r) && c[r.len()..].starts_with(['/', '\\']))
}

/// Directories whose contents are credential material for this machine or for
/// other tools. Reads stay open by design (the editor must browse anywhere the
/// user navigates), but directory listings here would enumerate secrets for a
/// compromised renderer. The user can still open an individual file through an
/// explicit browser action, which goes through the granted-scope path.
const SECRET_BEARING_DIRS: &[&str] = &[
    ".ssh",
    ".aws",
    ".gnupg",
    ".azure",
    ".kube",
    ".docker",
    ".config/gh",
    ".config/ghita",
    ".ghita",
    "appdata/roaming/ghita",
    "appdata/local/ghita",
    // The app's REAL data dir uses the Tauri identifier `com.ghita.coding-agent`
    // (tauri.conf.json:5), NOT `ghita` — without these the fs_read_* guards miss
    // the app's own fs-scope.json / chat-sessions.json / plaintext api-config.json
    // (keyring at lib.rs:1569 already uses com.ghita.coding-agent). audit #2.
    "appdata/roaming/com.ghita.coding-agent",
    "appdata/local/com.ghita.coding-agent",
    ".config/com.ghita.coding-agent",
    ".local/share/com.ghita.coding-agent",
    ".local/share/keyrings",
    "library/keychains",
    "library/application support/ghita",
    "library/application support/com.ghita.coding-agent",
];

/// True when `path` is (or sits inside) a secret-bearing directory.
pub fn is_secret_bearing_path(path: &Path) -> bool {
    let lowered = normalized_lower(path);
    if lowered.is_empty() {
        return false;
    }
    // Normalize separators so a single contains-check covers both platforms.
    let slash = lowered.replace('\\', "/");
    let slash = slash.trim_end_matches('/');
    SECRET_BEARING_DIRS.iter().any(|dir| {
        slash == *dir || slash.ends_with(&format!("/{dir}")) || slash.contains(&format!("/{dir}/"))
    })
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

/// Refuse destructive operations on filesystem roots, the user's home
/// directory, and any ancestor of it (`C:\Users`, `C:\Users\<name>`, …).
pub fn is_protected_system_path(path: &Path) -> bool {
    let trimmed = normalized_lower(path);
    if trimmed.is_empty() {
        return true;
    }
    // Filesystem/drive roots have a single component ("c:", "/").
    if Path::new(&trimmed).components().count() <= 1 {
        return true;
    }
    if let Some(home) = home_dir() {
        let h = normalized_lower(&home);
        if !h.is_empty()
            && (trimmed == h
                || (h.starts_with(&trimmed) && h[trimmed.len()..].starts_with(['/', '\\'])))
        {
            return true;
        }
    }
    false
}

/// Write `contents` to `path` atomically: stage in a temp file in the SAME
/// directory, flush it to disk, then rename over the destination (same-volume
/// rename is atomic on Windows and POSIX). A crash mid-write therefore leaves
/// either the complete old file or the complete new one — never a truncated
/// JSON the loader would reject. On failure the temp file is removed on a
/// best-effort basis and the destination is left untouched.
fn write_file_atomic(path: &Path, contents: &str) -> Result<(), String> {
    use std::io::Write as _;

    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "state".to_string());
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let tmp = path.with_file_name(format!(".{file_name}.tmp-{stamp}-{pid}"));

    let stage = (|| -> Result<(), String> {
        let mut f = fs::File::create(&tmp)
            .map_err(|e| format!("Failed to create temp file {}: {e}", tmp.display()))?;
        f.write_all(contents.as_bytes())
            .map_err(|e| format!("Failed to write temp file {}: {e}", tmp.display()))?;
        f.sync_all()
            .map_err(|e| format!("Failed to flush temp file {}: {e}", tmp.display()))?;
        drop(f);
        // Same-directory rename: atomic on POSIX; on Windows it may refuse
        // to replace an existing destination. The staged content is already
        // fully written and flushed at this point, so if the rename fails
        // while the destination exists, clear the old file and retry once.
        let mut result = fs::rename(&tmp, path);
        if result.is_err() && path.exists() {
            let _ = fs::remove_file(path);
            result = fs::rename(&tmp, path);
        }
        result.map_err(|e| format!("Failed to replace {}: {e}", path.display()))
    })();
    if stage.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    stage
}

fn load_fs_scope(app: &tauri::AppHandle) -> std::collections::HashSet<PathBuf> {
    let Ok(file) = app_storage_path(app, "fs-scope.json") else {
        return Default::default();
    };
    let Ok(content) = fs::read_to_string(file) else {
        return Default::default();
    };
    serde_json::from_str::<serde_json::Value>(&content)
        .ok()
        .and_then(|v| {
            v.get("roots").and_then(|r| r.as_array()).map(|arr| {
                arr.iter()
                    .filter_map(|p| p.as_str())
                    .map(PathBuf::from)
                    .filter(|p| p.exists())
                    .collect::<std::collections::HashSet<PathBuf>>()
            })
        })
        .unwrap_or_default()
}

fn persist_fs_scope(
    app: &tauri::AppHandle,
    scope: &tauri::State<'_, FsScopeState>,
) -> Result<(), String> {
    let file = app_storage_path(app, "fs-scope.json")?;
    let roots: Vec<String> = scope
        .roots
        .lock()
        .map_err(|e| format!("Filesystem scope lock poisoned: {e}"))?
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    let json = serde_json::json!({ "roots": roots });
    write_file_atomic(&file, &json.to_string())
        .map_err(|e| format!("Failed to persist fs scope: {e}"))
}

fn ensure_fs_scoped(scope: &tauri::State<'_, FsScopeState>, path: &Path) -> Result<(), String> {
    let candidate = normalize_loose(path);
    let granted = scope
        .roots
        .lock()
        .map_err(|e| format!("Filesystem scope lock poisoned: {e}"))?;
    if granted.iter().any(|r| is_within_root(&candidate, r)) {
        return Ok(());
    }
    Err(format!(
        "Path is outside the granted filesystem scope ({candidate:?}). The user must approve access first (fs_request_access)."
    ))
}

/// Ask the user, via a native dialog, to grant GHITA file access to a folder
/// subtree. Returns false when declined.
#[tauri::command]
fn fs_request_access(
    app: tauri::AppHandle,
    scope: tauri::State<'_, FsScopeState>,
    path: String,
) -> Result<bool, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Access request requires a path.".to_string());
    }
    if is_protected_system_path(Path::new(trimmed)) {
        return Err("Refusing to grant access to a system-critical path.".to_string());
    }
    let approved = app
        .dialog()
        .message(format!(
            "Allow GHITA to read and edit files under:\n\n{trimmed}\n\nOnly approve folders you trust."
        ))
        .title("Grant folder access")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancel)
        .blocking_show();
    if !approved {
        return Ok(false);
    }
    let norm = normalize_path(Path::new(trimmed));
    scope
        .roots
        .lock()
        .map_err(|e| format!("Filesystem scope lock poisoned: {e}"))?
        .insert(norm);
    persist_fs_scope(&app, &scope)?;
    Ok(true)
}

#[tauri::command]
fn fs_scope_list(scope: tauri::State<'_, FsScopeState>) -> Vec<String> {
    scope
        .roots
        .lock()
        .map(|roots| {
            roots
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default()
}

// --- Native filesystem commands ---
// Reads are open so the editor can browse any folder the user navigates to.
// Mutations (write/mkdir/rename/remove) require the target to live inside a
// folder granted via `fs_request_access` (native dialog, persisted).

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeFsEntry {
    name: String,
    path: String,
    is_directory: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeFsMetadata {
    is_directory: bool,
    size: u64,
    modified_ms: u64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeFsReadText {
    content: String,
    encoding: String,
    is_binary: bool,
    /// True when the file is larger than the read cap and content was
    /// truncated. Callers MUST NOT write the truncated content back to disk.
    is_truncated: bool,
}

fn decode_utf16_bytes(bytes: &[u8], little_endian: bool) -> String {
    let (pairs, _) = bytes.as_chunks::<2>();
    let units: Vec<u16> = pairs
        .iter()
        .map(|c| {
            if little_endian {
                u16::from_le_bytes(*c)
            } else {
                u16::from_be_bytes(*c)
            }
        })
        .collect();
    String::from_utf16_lossy(&units)
}

/// List a directory using native std::fs.
/// Entries are sorted directories-first, then case-insensitively by name.
///
/// Reads are open by design so the editor can browse wherever the user goes,
/// but listings inside credential directories are refused: enumerating them
/// hands a compromised renderer the exact filenames it would then try to read.
#[tauri::command]
fn fs_read_dir(path: String) -> Result<Vec<NativeFsEntry>, String> {
    if is_secret_bearing_path(Path::new(&path)) {
        return Err(
            "Refusing to list a credential directory (.ssh, .aws, .gnupg, app data, …)."
                .to_string(),
        );
    }
    let dir = std::fs::read_dir(&path).map_err(|e| format!("Failed to read directory: {e}"))?;
    let mut entries: Vec<NativeFsEntry> = Vec::new();
    for entry in dir.flatten() {
        let p = entry.path();
        let is_directory = p.is_dir();
        entries.push(NativeFsEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: p.to_string_lossy().into_owned(),
            is_directory,
        });
    }
    entries.sort_by(|a, b| match (a.is_directory, b.is_directory) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });
    Ok(entries)
}

/// Read a text file with native std::fs. Detects UTF-8 BOM, UTF-16 LE/BE BOM,
/// or valid UTF-8; falls back to a lossless latin-1 decode otherwise. Flags
/// binary files by sniffing for NUL bytes in the first 8 KiB. `max_bytes`
/// caps the read (default 5 MiB) to avoid OOM on huge files; oversized files
/// are reported via `is_truncated` so callers never write the clipped content
/// back over the original.
#[tauri::command]
fn fs_read_text(path: String, max_bytes: Option<u64>) -> Result<NativeFsReadText, String> {
    use std::io::Read;
    if is_secret_bearing_path(Path::new(&path)) {
        return Err(
            "Refusing to read a file inside a credential directory (.ssh, .aws, .gnupg, app data, …)."
                .to_string(),
        );
    }
    let file = std::fs::File::open(&path).map_err(|e| format!("Failed to open file: {e}"))?;
    let metadata = file
        .metadata()
        .map_err(|e| format!("Failed to stat file: {e}"))?;
    // Clamp max_bytes to a sane ceiling (64 MiB): a renderer passing u64::MAX
    // would otherwise read the ENTIRE file into a Vec (OOM DoS). The 5 MiB
    // default is unchanged; this only bounds the explicit upper end, and keeps
    // `limit as usize` safe on 32-bit (64 MiB fits u32). (audit src-tauri #6)
    let limit = max_bytes.unwrap_or(5 * 1024 * 1024).min(64 * 1024 * 1024);
    let is_truncated = metadata.len() > limit;
    // If the file is oversized we still read exactly `limit` bytes for preview,
    // but is_truncated tells the frontend the content is incomplete.
    let read_bytes = if is_truncated {
        limit as usize
    } else {
        metadata.len() as usize
    };
    let mut buf = Vec::with_capacity(read_bytes);
    file.take(limit)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed to read file: {e}"))?;

    let (encoding, content) = if buf.starts_with(&[0xEF, 0xBB, 0xBF]) {
        ("utf-8-bom", String::from_utf8_lossy(&buf[3..]).into_owned())
    } else if buf.starts_with(&[0xFF, 0xFE]) {
        ("utf-16le", decode_utf16_bytes(&buf[2..], true))
    } else if buf.starts_with(&[0xFE, 0xFF]) {
        ("utf-16be", decode_utf16_bytes(&buf[2..], false))
    } else if std::str::from_utf8(&buf).is_ok() {
        ("utf-8", String::from_utf8_lossy(&buf).into_owned())
    } else {
        ("latin-1", buf.iter().map(|&b| b as char).collect())
    };

    // Binary sniff on DECODED text: UTF-16 payloads are full of 0x00 bytes and
    // would otherwise be mislabeled as binary, making the whole UTF-16 path
    // dead. NUL in decoded text reliably indicates a true binary file.
    // Byte-based sniff avoids slicing `content` at a non-char-boundary
    // (CJK/emoji at byte 8192 would panic with `content[..8192]`).
    let is_binary = content.as_bytes().iter().take(8192).any(|&b| b == 0);

    Ok(NativeFsReadText {
        content,
        encoding: encoding.to_string(),
        is_binary,
        is_truncated,
    })
}

/// Write text to a file with native std::fs. `encoding` must match the value
/// returned by `fs_read_text` (utf-8-bom / utf-16le / utf-16be / latin-1), so
/// the file is written back in its original encoding instead of being
/// corrupted; when omitted, plain UTF-8 is written.
#[tauri::command]
fn fs_write_text(
    scope: tauri::State<'_, FsScopeState>,
    path: String,
    content: String,
    encoding: Option<String>,
) -> Result<(), String> {
    ensure_fs_scoped(&scope, Path::new(&path))?;
    let bytes: Vec<u8> = match encoding.as_deref() {
        Some("utf-8-bom") => {
            let mut v = vec![0xEF, 0xBB, 0xBF];
            v.extend_from_slice(content.as_bytes());
            v
        }
        Some("utf-16le") => {
            let mut v = vec![0xFF, 0xFE];
            for u in content.encode_utf16() {
                v.extend_from_slice(&u.to_le_bytes());
            }
            v
        }
        Some("utf-16be") => {
            let mut v = vec![0xFE, 0xFF];
            for u in content.encode_utf16() {
                v.extend_from_slice(&u.to_be_bytes());
            }
            v
        }
        Some("latin-1") => content
            .chars()
            .map(|c| {
                if c.is_ascii() || (c as u32) < 256 {
                    c as u8
                } else {
                    b'?'
                }
            })
            .collect(),
        _ => content.into_bytes(),
    };
    std::fs::write(&path, bytes).map_err(|e| format!("Failed to write file: {e}"))?;
    Ok(())
}

/// Stat a file/dir with native std::fs. Credential directories are refused,
/// same guard as the read commands: even metadata (existence + size) inside
/// `.ssh` / `.aws` / app-data helps an attacker map what is worth stealing.
#[tauri::command]
fn fs_metadata(path: String) -> Result<NativeFsMetadata, String> {
    if is_secret_bearing_path(Path::new(&path)) {
        return Err(
            "Refusing to stat a path inside a credential directory (.ssh, .aws, .gnupg, app data, …)."
                .to_string(),
        );
    }
    let m = std::fs::metadata(&path).map_err(|e| format!("Failed to stat path: {e}"))?;
    let modified_ms = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Ok(NativeFsMetadata {
        is_directory: m.is_dir(),
        size: m.len(),
        modified_ms,
    })
}

/// Create a directory with native std::fs (`recursive` mirrors `mkdir -p`).
#[tauri::command]
fn fs_mkdir(
    scope: tauri::State<'_, FsScopeState>,
    path: String,
    recursive: Option<bool>,
) -> Result<(), String> {
    ensure_fs_scoped(&scope, Path::new(&path))?;
    let recursive = recursive.unwrap_or(false);
    if recursive {
        std::fs::create_dir_all(&path).map_err(|e| format!("Failed to create directory: {e}"))
    } else {
        std::fs::create_dir(&path).map_err(|e| format!("Failed to create directory: {e}"))
    }
}

/// Remove a file or directory with native std::fs. Refuses filesystem roots,
/// the user's home directory and its ancestors, and anything outside the
/// granted fs-scope; `recursive` still requires an explicit flag.
#[tauri::command]
fn fs_remove(
    scope: tauri::State<'_, FsScopeState>,
    path: String,
    recursive: Option<bool>,
) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Refusing to remove an empty path.".to_string());
    }
    if is_protected_system_path(Path::new(trimmed)) {
        return Err("Refusing to remove a filesystem root or system-critical path.".to_string());
    }
    ensure_fs_scoped(&scope, Path::new(trimmed))?;
    let recursive = recursive.unwrap_or(false);
    let meta = std::fs::symlink_metadata(&path).map_err(|e| format!("Failed to stat path: {e}"))?;
    if meta.is_dir() && !recursive {
        return Err("Directory is not empty; pass recursive to remove it.".to_string());
    }
    if meta.is_dir() {
        std::fs::remove_dir_all(&path).map_err(|e| format!("Failed to remove directory: {e}"))
    } else {
        std::fs::remove_file(&path).map_err(|e| format!("Failed to remove file: {e}"))
    }
}

/// Rename/move a file or directory with native std::fs.
#[tauri::command]
fn fs_rename(
    scope: tauri::State<'_, FsScopeState>,
    from: String,
    to: String,
) -> Result<(), String> {
    if from.trim().is_empty() || to.trim().is_empty() {
        return Err("Rename requires both source and destination paths.".to_string());
    }
    ensure_fs_scoped(&scope, Path::new(&from))?;
    ensure_fs_scoped(&scope, Path::new(&to))?;
    std::fs::rename(&from, &to).map_err(|e| format!("Failed to rename: {e}"))
}

/// Temp `.bat` carrying an approved command so cmd.exe parses it NATIVELY.
/// Rust's `Command::args` escapes each arg with msvcrt rules (`"` → `\"`), but
/// `cmd.exe /c` re-parses with its own rules and does not understand `\"` — so a
/// quote-bearing approved command (e.g. `dir "C:\Users"`) executed differently
/// from what the dialog showed (audit src-tauri #5, approval-integrity). Writing
/// the command into a `.bat` (prefixed `chcp 65001` so cmd reads it as UTF-8)
/// bypasses Rust's escaping entirely. RAII: the file is deleted on drop
/// (success, timeout, or error).
///
/// Runtime caveat: `chcp 65001` in a .bat has known Windows codepage quirks; a
/// cmd.exe parity test (quote/backslash/caret/non-ASCII) is a required follow-up.
/// ASCII commands — the common quoted case — are codepage-independent and correct
/// regardless.
struct TempBatGuard {
    #[cfg(target_os = "windows")]
    path: std::path::PathBuf,
}

#[cfg(target_os = "windows")]
impl TempBatGuard {
    fn create(command: &str) -> Result<Self, String> {
        use std::io::Write;
        static SEQ: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let mut path = std::env::temp_dir();
        // pid + seq => unique even for concurrent approved commands.
        path.push(format!("ghita-cmd-{}-{seq}.bat", std::process::id()));
        let body = format!("@echo off\r\nchcp 65001 >nul\r\n{command}\r\n");
        std::fs::File::create(&path)
            .and_then(|mut f| f.write_all(body.as_bytes()))
            .map_err(|e| format!("Failed to write temp cmd batch: {e}"))?;
        Ok(Self { path })
    }

    fn bat_arg(&self) -> Option<&str> {
        self.path.to_str()
    }
}

#[cfg(target_os = "windows")]
impl Drop for TempBatGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(not(target_os = "windows"))]
impl TempBatGuard {
    fn create(_command: &str) -> Result<Self, String> {
        Err("temp .bat is Windows-only".to_string())
    }
    fn bat_arg(&self) -> Option<&str> {
        None
    }
}

#[tauri::command]
async fn execute_approved_command(
    app: tauri::AppHandle,
    scope: tauri::State<'_, FsScopeState>,
    command: String,
    shell: String,
    cwd: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<ApprovedCommandResult, String> {
    if command.trim().is_empty() || command.len() > 16_384 {
        return Err("Command is empty or exceeds the 16 KiB safety limit.".to_string());
    }
    if command_is_blocked(&command) {
        return Err("Command blocked by the native security policy.".to_string());
    }

    // Renderer state is not a trust boundary. Always obtain approval from a
    // native dialog instead of accepting a caller-controlled boolean over IPC.
    // Long commands show BOTH head and tail so nothing can hide past the cut.
    // Elide only when there is genuinely more than the head(1500)+tail(600)
    // window, and use saturating_sub: a command of 2001-2100 chars previously
    // underflowed `count - 2_100` (panic in debug / huge number in release).
    // (audit src-tauri #10)
    let command_preview = if command.chars().count() > 2_100 {
        let elided = command.chars().count().saturating_sub(2_100);
        format!(
            "{}\n\n…[{} characters elided]…\n\n{}",
            command.chars().take(1_500).collect::<String>(),
            elided,
            command
                .chars()
                .skip(command.chars().count() - 600)
                .collect::<String>()
        )
    } else {
        command.clone()
    };
    let approved = app
        .dialog()
        .message(format!(
            "Allow GHITA to execute this command?\n\n{command_preview}"
        ))
        .title("Approve terminal command")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancel)
        .blocking_show();
    if !approved {
        return Err("Explicit user approval is required.".to_string());
    }

    // Audit src-tauri #14: on Windows, bash/sh fall back to powershell.exe (an
    // intentional fallback so a terminal always launches — audit-fix 3.5), but
    // bash-specific syntax may not behave identically under powershell. Surface
    // the substitution in the log instead of failing silently.
    #[cfg(target_os = "windows")]
    if matches!(shell.as_str(), "bash" | "sh") {
        eprintln!(
            "[GHITA] shell '{shell}' is unavailable on Windows — executing under powershell.exe; bash-specific syntax may behave differently."
        );
    }

    // Audit src-tauri #5: for the cmd shell, write the approved command to a
    // temp .bat so cmd.exe parses it natively (Rust's msvcrt argv-escaping does
    // not match cmd /c re-parsing for quote-bearing commands). Best-effort: if
    // the .bat cannot be written, cmd_bat is None → the branch below falls back
    // to the previous direct invocation (no regression).
    let cmd_bat = if shell == "cmd" {
        TempBatGuard::create(command.as_str()).ok()
    } else {
        None
    };

    let (program, args): (&str, Vec<&str>) = if cfg!(target_os = "windows") {
        match shell.as_str() {
            "powershell" | "bash" | "sh" => (
                "powershell.exe",
                vec![
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    command.as_str(),
                ],
            ),
            "cmd" => match cmd_bat.as_ref().and_then(|tb| tb.bat_arg()) {
                // .bat path available → cmd.exe parses the command natively
                // (fixes the approved≠executed quote mismatch). `/d` skips
                // AutoRun; no `/s` needed since the command is in a file.
                Some(bat) => ("cmd.exe", vec!["/d", "/c", bat]),
                // .bat unavailable (creation failed / non-Windows) → previous
                // direct invocation, so behaviour never regresses below status quo.
                None => ("cmd.exe", vec!["/d", "/s", "/c", command.as_str()]),
            },
            _ => return Err("Unsupported shell.".to_string()),
        }
    } else {
        match shell.as_str() {
            "bash" => ("bash", vec!["-c", command.as_str()]),
            "sh" | "cmd" | "powershell" => ("sh", vec!["-c", command.as_str()]),
            _ => return Err("Unsupported shell.".to_string()),
        }
    };

    let mut process = tokio::process::Command::new(program);
    process
        .args(args)
        .kill_on_drop(true)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Do not hand GHITA's environment (session token, provider keys) to a
    // shell that runs agent-proposed commands. Only the variables a shell
    // needs to operate are forwarded.
    process.env_clear();
    for (key, value) in pty_shell_environment() {
        process.env(key, value);
    }
    // Hide the console window on Windows so approved commands run in the
    // background without flashing a visible terminal (CREATE_NO_WINDOW).
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        process.as_std_mut().creation_flags(CREATE_NO_WINDOW);
    }
    if let Some(cwd) = cwd {
        let directory = std::path::PathBuf::from(&cwd);
        if !directory.is_dir() {
            return Err("Working directory does not exist or is not a directory.".to_string());
        }
        // An agent-chosen cwd must stay inside a folder the user granted,
        // otherwise a command could be steered to run from a credential
        // directory where relative paths resolve to secrets.
        ensure_fs_scoped(&scope, std::path::Path::new(&cwd))?;
        process.current_dir(directory);
    }

    let timeout_ms = clamp_command_timeout(timeout_ms);
    // Cap stdout/stderr so a chatty approved command (e.g. `type huge.log`)
    // can't OOM the sidecar. Spawn, read both pipes CONCURRENTLY (tokio::join!
    // — sequential reads deadlock when the child fills the other pipe), each
    // limited to MAX_OUTPUT_BYTES with a truncation marker. kill_on_drop(true)
    // is set, so the timeout dropping `child` reaps it. (audit src-tauri #7)
    const MAX_OUTPUT_BYTES: usize = 10 * 1024 * 1024; // 10 MiB per stream
    let exec = async {
        let mut child = process
            .spawn()
            .map_err(|e| format!("Failed to execute approved command: {e}"))?;
        // Audit src-tauri #11: attach the command's process tree to a per-command
        // kill-on-close Job Object so a timeout (or normal end) reaps grandchildren
        // too — kill_on_drop only kills the direct child. `_job_guard` drops when
        // this block ends (return OR timeout-drop) → CloseHandle(job) → tree dies.
        let _job_guard = child.id().map(attach_kill_on_close_job);
        let out_pipe = child.stdout.take();
        let err_pipe = child.stderr.take();
        let ((mut out, out_trunc), (mut err, err_trunc)) = tokio::join!(
            read_capped(out_pipe, MAX_OUTPUT_BYTES),
            read_capped(err_pipe, MAX_OUTPUT_BYTES),
        );
        if out_trunc {
            out.push_str("\n…[stdout truncated at 10 MiB]");
        }
        if err_trunc {
            err.push_str("\n…[stderr truncated at 10 MiB]");
        }
        let status = child
            .wait()
            .await
            .map_err(|e| format!("Failed to wait for approved command: {e}"))?;
        Ok::<(String, String, Option<i32>, bool), String>((
            out,
            err,
            status.code(),
            status.success(),
        ))
    };
    let (stdout, stderr, code, success) =
        match tokio::time::timeout(Duration::from_millis(timeout_ms), exec).await {
            Ok(r) => r?,
            Err(_) => return Err(format!("Approved command timed out after {timeout_ms} ms.")),
        };

    Ok(ApprovedCommandResult {
        stdout,
        stderr,
        code,
        success,
    })
}

/// Read a pipe to at most `max` bytes (+1 sentinel to detect truncation),
/// returning (content, truncated). Caps approved-command output so a chatty
/// command can't OOM the sidecar. (audit src-tauri #7)
async fn read_capped<R>(pipe: Option<R>, max: usize) -> (String, bool)
where
    R: tokio::io::AsyncRead + Unpin,
{
    use tokio::io::AsyncReadExt;
    match pipe {
        Some(p) => {
            let mut buf = Vec::new();
            // take(max+1): read one byte past the cap so truncation is detectable.
            let _ = p.take(max as u64 + 1).read_to_end(&mut buf).await;
            let truncated = buf.len() > max;
            if truncated {
                buf.truncate(max);
            }
            (String::from_utf8_lossy(&buf).into_owned(), truncated)
        }
        None => (String::new(), false),
    }
}

/// Environment a shell legitimately needs, mirrored from `crates/pty` so both
/// spawn paths (interactive terminal and approved command) leak the same set.
const SHELL_ENV_ALLOWLIST: &[&str] = &[
    "HOME",
    "USERPROFILE",
    "USERNAME",
    "USER",
    "PATH",
    "PATHEXT",
    "SHELL",
    "TERM",
    "LANG",
    "LC_ALL",
    "TZ",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "COMSPEC",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "COMMONPROGRAMFILES",
    "HOMEDRIVE",
    "HOMEPATH",
    "OS",
    "PROCESSOR_ARCHITECTURE",
    "NUMBER_OF_PROCESSORS",
];

fn pty_shell_environment() -> Vec<(String, String)> {
    SHELL_ENV_ALLOWLIST
        .iter()
        .filter_map(|key| std::env::var(key).ok().map(|v| ((*key).to_string(), v)))
        .collect()
}

/// Hand the renderer the token it must present to the sidecar socket.
///
/// The token is the credential that authorises sidecar calls (including the
/// `computer_use_invoke` relay), so it is only ever released to the `main`
/// window. A future auxiliary window cannot silently become a second holder,
/// and a compromised non-main surface cannot lift this codebase's session
/// token out of the process by calling one command.
#[tauri::command]
fn get_session_token(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, SecurityState>,
) -> Result<String, String> {
    if window.label() != "main" {
        return Err("Session token is only available to the main window.".to_string());
    }
    Ok(state.session_token.clone())
}

pub fn generate_session_token() -> String {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    let r1: u64 = rng.gen();
    let r2: u64 = rng.gen();
    format!("{:016x}{:016x}", r1, r2)
}

/// Pick the first free TCP port in the range [preferred, preferred + 32).
///
/// RESILIENCE (audit fix 3.9): previously `start_server` used the
/// hard-coded `port: 8080` from `ServerState`. If another process on
/// the host (e.g. a dev server, the proxy, or another Tauri app) had
/// bound 8080, the sidecar crashed at startup with "Address already in
/// use" and the UI was left with no server. We now scan up to 32
/// ports starting at the configured base and pick the first one
/// `bind()` succeeds on. If none are free we return an error rather
/// than crashing.
pub fn find_free_port(preferred: u16) -> std::io::Result<u16> {
    // Audit src-tauri #17: saturating_add wrapped the candidate back to 65535
    // near the port ceiling (retrying the same port + a wrong error range).
    // Use checked_add (stop at overflow) and track the real last candidate.
    let mut last = preferred;
    for offset in 0u16..32 {
        let Some(candidate) = preferred.checked_add(offset) else {
            break;
        };
        if std::net::TcpListener::bind(("127.0.0.1", candidate)).is_ok() {
            return Ok(candidate);
        }
        last = candidate;
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AddrInUse,
        format!("no free port in range {}-{}", preferred, last),
    ))
}

/// Put the sidecar process into a Windows Job Object with
/// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
///
/// Why: `cleanup_before_exit` only runs when the app shuts down gracefully
/// (window close / `RunEvent::Exit`). If the app crashes or is force-killed,
/// no Rust code runs and the sidecar survives as an orphan, squatting on the
/// HTTP/gRPC ports — the next launch then cannot bind and drifts to another
/// port. With a kill-on-close job, the kernel reaps every process in the job
/// the moment the last handle to the job closes, i.e. when the app process
/// dies for ANY reason. The job handle is intentionally held for the process
/// lifetime (leaked); the OS closes it automatically at process exit.
#[cfg(target_os = "windows")]
fn assign_kill_on_close_job(child: &std::process::Child) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    // The job handle is a raw HANDLE (not Sync), so we keep it as an isize;
    // it is intentionally held for the process lifetime and only cast back
    // when used. The OS closes it at process exit, which is what triggers the
    // kill-on-close reap.
    static JOB: std::sync::OnceLock<isize> = std::sync::OnceLock::new();
    let job = *JOB
        .get_or_init(|| (unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) }) as isize);
    if job == 0 {
        return; // No job object available — graceful-exit cleanup still covers us.
    }

    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    unsafe {
        SetInformationJobObject(
            job as HANDLE,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        // If the child is already nested in a job (e.g. launched from an IDE
        // or CI runner) the assignment may fail — acceptable, normal-exit
        // cleanup still applies in that rare case.
        let _ = AssignProcessToJobObject(job as HANDLE, child.as_raw_handle() as HANDLE);
    }
}

/// RAII guard for a per-command kill-on-close Job Object (audit src-tauri #11).
/// Holds the job handle as isize (a raw HANDLE isn't Sync); Drop closes it, which
/// — with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE — reaps EVERY process in the job
/// (the approved command's direct child AND any grandchildren it spawned).
#[cfg(target_os = "windows")]
struct ProcessJobGuard(Option<isize>);

#[cfg(target_os = "windows")]
impl Drop for ProcessJobGuard {
    fn drop(&mut self) {
        if let Some(job) = self.0.take() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(
                    job as windows_sys::Win32::Foundation::HANDLE,
                );
            }
        }
    }
}

/// Create a fresh kill-on-close Job Object and attach the just-spawned process
/// (by pid). Best-effort: if CreateJobObject/OpenProcess/assign fails, returns an
/// empty guard so behaviour degrades to the pre-#11 state (never panics). The
/// caller holds the guard for the command's lifetime; dropping it (normal end or
/// timeout) closes the job → the whole process tree is reaped.
#[cfg(target_os = "windows")]
fn attach_kill_on_close_job(pid: u32) -> ProcessJobGuard {
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_ALL_ACCESS};
    if pid == 0 {
        return ProcessJobGuard(None);
    }
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null()) as isize;
        if job == 0 {
            return ProcessJobGuard(None);
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            job as HANDLE,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        // PROCESS_ALL_ACCESS is deliberately broad: this is OUR just-spawned child
        // (same user/integrity) and job assignment needs sufficient process access.
        // If it fails (protected process), skip assignment → degrade to status quo.
        let ph = OpenProcess(PROCESS_ALL_ACCESS, 0, pid) as isize;
        if ph != 0 {
            AssignProcessToJobObject(job as HANDLE, ph as HANDLE);
            windows_sys::Win32::Foundation::CloseHandle(ph as HANDLE);
        }
        ProcessJobGuard(Some(job))
    }
}

/// Non-Windows: job objects don't exist. Reaping grandchildren on timeout there
/// needs process-group (setsid/killpg) handling — out of #11's Windows scope.
#[cfg(not(target_os = "windows"))]
struct ProcessJobGuard;
#[cfg(not(target_os = "windows"))]
fn attach_kill_on_close_job(_pid: u32) -> ProcessJobGuard {
    ProcessJobGuard
}

/// Result of a bundled-node integrity check (audit fix M8).
enum NodeIntegrity {
    /// `node.sha256` present and matched the binary.
    Ok,
    /// Manifest present but the digest did NOT match.
    Mismatch,
}

/// Verify a bundled `node` binary against a sibling `node.sha256` manifest.
///
/// The manifest is a text file whose first whitespace-delimited token is the
/// lowercase hex SHA-256 of the binary (the common `sha256sum` format).
/// FAIL-CLOSED: a missing/unreadable manifest or a malformed digest is a
/// `Mismatch` — the bundled binary is never executed unverified. Packaging
/// must ship `node.sha256` next to `node.exe` (build-sidecar.mjs does).
fn verify_bundled_node(node_path: &std::path::Path) -> NodeIntegrity {
    use sha2::{Digest, Sha256};
    let manifest_path = node_path.with_file_name("node.sha256");
    let expected = match fs::read_to_string(&manifest_path) {
        Ok(text) => text,
        Err(_) => return NodeIntegrity::Mismatch,
    };
    let expected_hex = expected
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_lowercase();
    if expected_hex.len() != 64 {
        return NodeIntegrity::Mismatch;
    }
    let bytes = match fs::read(node_path) {
        Ok(b) => b,
        Err(_) => return NodeIntegrity::Mismatch,
    };
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let actual_hex = hasher
        .finalize()
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect::<String>();
    if actual_hex == expected_hex {
        NodeIntegrity::Ok
    } else {
        NodeIntegrity::Mismatch
    }
}

/// Verify the sidecar bundle (server.bundle.mjs) against its sibling
/// `server.bundle.mjs.sha256` (audit src-tauri #19). The bundle runs with
/// GHITA_SESSION_TOKEN, so a tampered copy must be refused. Manifest MISSING =
/// dev/legacy bundle → warn but allow (packaged builds always ship it via
/// build-sidecar.mjs); present + digest MISMATCH = tampered → Err (fail-closed).
fn verify_bundled_script(script_path: &std::path::Path) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    let manifest_path = script_path.with_file_name("server.bundle.mjs.sha256");
    let expected_text = match fs::read_to_string(&manifest_path) {
        Ok(t) => t,
        Err(_) => {
            eprintln!(
                "[GHITA] sidecar bundle integrity manifest missing ({}) — skipping hash check (dev/legacy bundle)",
                manifest_path.display()
            );
            return Ok(());
        }
    };
    let expected_hex = expected_text
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_lowercase();
    if expected_hex.len() != 64 {
        return Err(format!(
            "sidecar bundle integrity manifest malformed: {}",
            manifest_path.display()
        ));
    }
    let bytes = fs::read(script_path).map_err(|e| format!("Failed to read sidecar bundle: {e}"))?;
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let actual_hex: String = hasher
        .finalize()
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect();
    if actual_hex == expected_hex {
        Ok(())
    } else {
        Err(
            "sidecar bundle integrity check FAILED — refusing to run a possibly-tampered server.bundle.mjs"
                .to_string(),
        )
    }
}

#[tauri::command]
async fn check_update(app: tauri::AppHandle) -> Result<String, String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    match updater.check().await {
        Ok(Some(update)) => {
            let version = update.version.clone();
            // Installing replaces the binary and restarts the app — never do
            // this silently; the user must consent to each update.
            let approved = app
                .dialog()
                .message(format!(
                    "Update Ghita Agent to version {version} now?\n\nThe update is signature-verified and will restart the application."
                ))
                .title("Update available")
                .kind(MessageDialogKind::Info)
                .buttons(MessageDialogButtons::OkCancel)
                .blocking_show();
            if !approved {
                return Ok(format!("Update to {version} postponed by the user."));
            }
            update
                .download_and_install(|_chunk, _total| {}, || {})
                .await
                .map_err(|e| e.to_string())?;
            Ok(format!("Updated to version {}", version))
        }
        Ok(None) => Ok("Already up to date".to_string()),
        Err(e) => Err(e.to_string()),
    }
}

/// Start the communication server sidecar
#[tauri::command]
async fn start_server(
    app_handle: tauri::AppHandle,
    state: tauri::State<'_, Mutex<ServerState>>,
    security_state: tauri::State<'_, SecurityState>,
) -> Result<String, String> {
    // Atomic guard: check + lock under a single lock acquisition to prevent race conditions
    // (StrictMode or multiple UI triggers could call start_server concurrently)
    {
        let mut s = state.lock().map_err(|e| e.to_string())?;
        // P1-1 (deep review pass #2): mirror `get_server_status` and reap a
        // dead-but-still-present sidecar before the is_some() check. Without
        // this, a sidecar that crashed silently (port collision, OOM, script
        // error) keeps `s.child = Some(dead)` forever and start_server becomes
        // permanently wedged.
        if let Some(ref mut child) = s.child {
            if let Ok(Some(_status)) = child.try_wait() {
                s.child = None;
            }
        }
        if s.child.is_some() {
            return Ok("Server already running".to_string());
        }
        if s.starting {
            return Ok("Server is already starting".to_string());
        }
        s.starting = true;
    }

    let preferred_port = state.lock().map_err(|e| e.to_string())?.port;
    // RESILIENCE (audit fix 3.9): scan for a free port instead of
    // assuming the configured one is available. The selected port is
    // written back to ServerState so downstream commands (proxy,
    // status) see the actual bound port.
    let port = find_free_port(preferred_port).map_err(|e| e.to_string())?;
    {
        let mut s = state.lock().map_err(|e| e.to_string())?;
        s.port = port;
    }
    let data_dir = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?;

    let session_token = security_state.session_token.clone();
    let resource_dir = app_handle
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?;

    // Heavy I/O (filesystem reads, process spawn) on a blocking thread
    let spawn_result = tokio::task::spawn_blocking(move || {
        // Try multiple possible locations for the server script.
        //
        // SECURITY/PORTABILITY (audit fix 3.2): the previous version only
        // searched relative to the executable directory. On installed
        // builds (NSIS / MSI / .deb / .AppImage) the layout is different
        // and the sidecar was unlocatable. We now also probe the Tauri
        // resource directory which is the canonical install location.
        let mut candidates = Vec::new();

        #[cfg(debug_assertions)]
        {
            // Prioritize workspace source directory during development to run the latest bundle
            candidates.push(
                std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("sidecar")
                    .join("server.bundle.mjs"),
            );
            candidates.push(
                std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("sidecar")
                    .join("server.mjs"),
            );
        }

        // Tauri resource dir is the canonical install location
        candidates.push(resource_dir.join("sidecar").join("server.bundle.mjs"));
        candidates.push(resource_dir.join("sidecar").join("server.mjs"));
        candidates.push(resource_dir.join("server.bundle.mjs"));
        candidates.push(resource_dir.join("server.mjs"));

        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|p| p.to_path_buf()))
            .unwrap_or_default();

        candidates.push(exe_dir.join("sidecar").join("server.bundle.mjs"));
        candidates.push(exe_dir.join("sidecar").join("server.mjs"));
        candidates.push(exe_dir.join("../sidecar/server.bundle.mjs"));
        candidates.push(exe_dir.join("../sidecar/server.mjs"));
        candidates.push(exe_dir.join("../../src-tauri/sidecar/server.bundle.mjs"));
        candidates.push(exe_dir.join("../../src-tauri/sidecar/server.mjs"));

        let server_script = candidates
            .iter()
            .find(|p| p.exists())
            .ok_or_else(|| {
                format!(
                    "sidecar server script not found. Searched: {}",
                    candidates
                        .iter()
                        .map(|p| p.display().to_string())
                        .collect::<Vec<_>>()
                        .join(", ")
                )
            })?;

        fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;

        let bundled_node = server_script
            .parent()
            .map(|dir| dir.join(format!("node{}", std::env::consts::EXE_SUFFIX)))
            .filter(|path| path.exists());

        // SECURITY (audit fix M8): before executing a bundled `node` runtime,
        // verify its SHA-256 against the `node.sha256` shipped next to it.
        // Fail-closed: a missing manifest or a wrong digest refuses the
        // bundled binary and falls back to the system `node` on PATH (which
        // the OS trusts) rather than running a possibly-tampered file.
        let bundled_node = match bundled_node {
            Some(path) => match verify_bundled_node(&path) {
                NodeIntegrity::Ok => Some(path),
                NodeIntegrity::Mismatch => {
                    eprintln!(
                        "[GHITA] Bundled node integrity check FAILED for {} \u{2014} falling back to system node",
                        path.display()
                    );
                    None
                }
            },
            None => None,
        };
        let node_command = bundled_node
            .as_ref()
            .map(|path| path.as_os_str())
            .unwrap_or_else(|| std::ffi::OsStr::new("node"));

        let lan_config_path = data_dir.join("lan-enabled.txt");
        let lan_enabled = fs::read_to_string(&lan_config_path).unwrap_or_default().trim() == "true";

        // Audit src-tauri #19: verify the sidecar bundle hash before running it
        // with GHITA_SESSION_TOKEN (fail-closed on tamper; warn+allow on missing).
        verify_bundled_script(server_script)?;

        let mut command = std::process::Command::new(node_command);
        command
            .arg(server_script)
            .env("GHITA_PORT", port.to_string())
            .env("GHITA_DATA_DIR", &data_dir)
            .env("GHITA_LAN_ENABLED", if lan_enabled { "1" } else { "0" })
            // RESILIENCE (audit fix 3.9): disabled auto port liberation
            // to prevent force-killing other processes. Dynamic port
            // allocation via find_free_port() handles port conflicts.
            .env("GHITA_LIBERATE_PORTS", "0")
            .env("GHITA_SESSION_TOKEN", session_token)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null());

        // Hide the console window on Windows so the sidecar node runs silently
        // in the background (CREATE_NO_WINDOW).
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }

        let child = command
            .spawn()
            .map_err(|e| format!("Failed to start sidecar server: {}", e))?;

        Ok::<std::process::Child, String>(child)
    })
    .await;

    // P0-2 (deep review pass #2): if the blocking task panicked or the
    // runtime was shutting down, the `?` propagated without resetting
    // `s.starting` — every subsequent start_server call would short-circuit
    // with "Server is already starting" until the process was restarted.
    // Reset the flag on any join error so the user can recover.
    let spawn_result = match spawn_result {
        Ok(r) => r,
        Err(e) => {
            if let Ok(mut s) = state.lock() {
                s.starting = false;
            }
            return Err(format!("Task join error: {}", e));
        }
    };

    // If spawn failed, reset starting flag before returning error
    let mut child = match spawn_result {
        Ok(c) => c,
        Err(e) => {
            if let Ok(mut s) = state.lock() {
                s.starting = false;
            }
            return Err(e);
        }
    };

    // Tie the sidecar's lifetime to ours so a crash/force-kill of the app
    // cannot leave an orphan node.exe holding the HTTP/gRPC ports.
    #[cfg(target_os = "windows")]
    assign_kill_on_close_job(&child);

    // Spawn a thread to read stdout line-by-line
    if let Some(stdout) = child.stdout.take() {
        let app_handle = app_handle.clone();
        std::thread::spawn(move || {
            use std::io::{BufRead, BufReader};
            let reader = BufReader::new(stdout);
            for line_str in reader.lines().map_while(Result::ok) {
                if let Some(payload) = line_str.strip_prefix("__GHITA_IPC__:") {
                    // P2-1 (deep review pass #2): the sidecar announces the
                    // actual port it bound to via `http_listening`. Patch
                    // ServerState.port in place so get_server_status and
                    // /health probes don't drift from the listener.
                    // We re-acquire the state through the AppHandle (which
                    // is 'static) rather than capturing the `state` lifetime
                    // token — the borrow checker would otherwise reject
                    // this closure as non-'static.
                    if let Ok(value) = serde_json::from_str::<serde_json::Value>(payload) {
                        if value.get("event").and_then(|v| v.as_str()) == Some("http_listening") {
                            if let Some(actual_port) = value
                                .get("data")
                                .and_then(|d| d.get("port"))
                                .and_then(|p| p.as_u64())
                            {
                                if let Some(state) = app_handle.try_state::<Mutex<ServerState>>() {
                                    if let Ok(mut s) = state.lock() {
                                        s.port = actual_port as u16;
                                    }
                                }
                            }
                        }
                        let _ = app_handle.emit("sidecar-event", value);
                    } else {
                        eprintln!("[sidecar] malformed IPC payload: {}", payload);
                    }
                } else {
                    // Print ordinary log to console
                    println!("{}", line_str);
                }
            }
        });
    }

    // Store child handle and clear starting flag under lock
    {
        let mut s = state.lock().map_err(|e| e.to_string())?;
        s.child = Some(child);
        s.starting = false;
    }
    Ok(format!("Server starting on port {}", port))
}

/// Stop the communication server sidecar
#[tauri::command]
fn stop_server(state: tauri::State<'_, Mutex<ServerState>>) -> Result<String, String> {
    let mut s = state.lock().map_err(|e| e.to_string())?;

    if let Some(mut child) = s.child.take() {
        // Try graceful kill
        let _ = child.kill();
        let _ = child.wait();
        Ok("Server stopped".to_string())
    } else {
        Ok("Server is not running".to_string())
    }
}

#[tauri::command]
async fn get_server_status(
    state: tauri::State<'_, Mutex<ServerState>>,
    security: tauri::State<'_, SecurityState>,
) -> Result<serde_json::Value, String> {
    let (running, port, client) = {
        let mut s = state.lock().map_err(|e| e.to_string())?;
        // Check if the process has exited
        if let Some(ref mut child) = s.child {
            if let Ok(Some(_status)) = child.try_wait() {
                // Process has exited, clean up state
                s.child = None;
            }
        }
        (s.child.is_some(), s.port, s.http_client.clone())
    };

    // Collect local IPs
    let mut ips = Vec::new();
    if let Ok(interfaces) = local_ip_address::list_afinet_netifas() {
        for (_name, ip) in interfaces {
            let ip_str = ip.to_string();
            if !ip_str.starts_with("127.") && !ip_str.starts_with("::") && ip_str.contains('.') {
                ips.push(ip_str);
            }
        }
    }

    // If running, try to fetch health endpoint
    if running {
        let url = format!("http://127.0.0.1:{}/health", port);

        if let Ok(resp) = client
            .get(&url)
            // The sidecar only returns pairing/device data to authenticated callers.
            .header("x-ghita-session-token", security.session_token.clone())
            .send()
            .await
        {
            if let Ok(mut json) = resp.json::<serde_json::Value>().await {
                // Inject local IPs into response
                json["localIps"] = serde_json::json!(ips);
                return Ok(json);
            }
        }
        // Server process exists but health check failed
        return Ok(serde_json::json!({
            "status": "starting",
            "port": port,
            "localIps": ips
        }));
    }

    Ok(serde_json::json!({
        "status": "stopped",
        "port": port,
        "localIps": ips
    }))
}

// --- DocsGriller types (must match frontend GrillSession interface) ---
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct GrillContradiction {
    topic: String,
    doc_a: GrillDocRef,
    doc_b: GrillDocRef,
    severity: String,
    recommendation: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct GrillDocRef {
    file: String,
    excerpt: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct GrillQuestion {
    question: String,
    source_docs: Vec<String>,
    severity: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct GrillSession {
    id: String,
    timestamp: String,
    docs_path: String,
    docs_scanned: u32,
    questions: Vec<GrillQuestion>,
    contradictions: Vec<GrillContradiction>,
    user_answers: std::collections::HashMap<String, String>,
    design_decisions: Vec<String>,
}

/// Run a DocsGriller session: scan the docs directory, read the actual markdown
/// files, and produce a *real* heuristic analysis of their content:
/// - cross-document contradictions (the same topic heading described
///   differently in two files),
/// - Socratic questions derived from decision markers / open questions in the
///   text,
/// - design-decision statements extracted from the text.
/// This is deterministic content analysis — no placeholder or simulated data.
#[tauri::command]
fn run_grill_session(docs_path: String) -> Result<GrillSession, String> {
    use std::collections::HashMap;

    let path = std::path::PathBuf::from(&docs_path);
    if !path.exists() {
        return Err(format!("Docs path does not exist: {}", docs_path));
    }
    if !path.is_dir() {
        return Err(format!("Docs path is not a directory: {}", docs_path));
    }
    // Grill reads every .md under the given root, so the root itself must not
    // be a credential directory (otherwise a walk of ~/.ssh turns private keys
    // into excerpt text in the session payload).
    if is_secret_bearing_path(&path) {
        return Err(
            "Refusing to grill a credential directory (.ssh, .aws, .gnupg, app data, …)."
                .to_string(),
        );
    }

    // Collect .md/.mdx files (bounded to keep analysis responsive). A visited
    // set of canonicalized paths guards against symlink/junction cycles that
    // would otherwise recurse forever and overflow the stack.
    const MAX_FILES: usize = 300;
    const MAX_BYTES_PER_FILE: usize = 256 * 1024; // 256 KiB per doc
    let mut files: Vec<(PathBuf, String)> = Vec::new();
    let mut visited: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();
    fn collect_md(
        dir: &std::path::Path,
        files: &mut Vec<(PathBuf, String)>,
        visited: &mut std::collections::HashSet<PathBuf>,
        depth: usize,
    ) {
        if files.len() >= MAX_FILES || depth > 32 {
            return;
        }
        // Canonicalize to be cycle-safe (handles symlinks + Windows junctions).
        let canonical = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
        if !visited.insert(canonical) {
            return;
        }
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                if files.len() >= MAX_FILES {
                    return;
                }
                let p = entry.path();
                if p.is_dir() {
                    // Never descend into a credential directory either — the
                    // root check alone would still walk `docs/.ssh` if a user
                    // pointed the griller at a parent tree.
                    if !is_secret_bearing_path(&p) {
                        collect_md(&p, files, visited, depth + 1);
                    }
                } else if p
                    .extension()
                    .is_some_and(|e| e == "md" || e == "mdx" || e == "txt" || e == "markdown")
                {
                    // Audit src-tauri #13: cap the READ itself (not read-then-
                    // truncate) so a huge .md/.txt can't OOM the grill. 4× slack
                    // covers worst-case UTF-8 (≤4 bytes/char) so a big file still
                    // yields MAX_BYTES_PER_FILE chars.
                    use std::io::Read as _;
                    let bounded = std::fs::File::open(&p).and_then(|mut f| {
                        let mut buf = Vec::new();
                        f.by_ref()
                            .take((MAX_BYTES_PER_FILE.saturating_mul(4)) as u64)
                            .read_to_end(&mut buf)?;
                        Ok::<String, std::io::Error>(
                            String::from_utf8_lossy(&buf)
                                .chars()
                                .take(MAX_BYTES_PER_FILE)
                                .collect(),
                        )
                    });
                    if let Ok(content) = bounded {
                        files.push((p, content));
                    }
                }
            }
        }
    }
    collect_md(&path, &mut files, &mut visited, 0);

    let docs_scanned = files.len() as u32;

    // Build a topic → [(file, first paragraph)] index from real headings.
    // A "topic" is the first H1/H2 heading of a document (normalized); when the
    // same topic appears in multiple docs, we compare the body text to detect
    // a contradiction rather than relying on named abstracts.
    let mut topic_excerpts: HashMap<String, Vec<(String, String)>> = HashMap::new();
    let mut questions: Vec<GrillQuestion> = Vec::new();
    let mut design_decisions: Vec<String> = Vec::new();

    // Decision / uncertainty markers that drive genuine Socratic questions.
    const DECISION_MARKERS: [&str; 14] = [
        "should we",
        "should the",
        "we should decide",
        "need to decide",
        "undecided",
        "to be decided",
        "tbd",
        "todo",
        "open question",
        "not yet decided",
        "future work",
        "trade-off",
        "tradeoff",
        "what if",
    ];

    const DESIGN_MARKERS: [&str; 10] = [
        "we chose",
        "we choose",
        "we decided",
        "decision:",
        "we will use",
        "we selected",
        "we adopt",
        "chosen approach",
        "this design",
        "recommend using",
    ];

    for (file_path, content) in &files {
        let file = file_path.to_string_lossy().into_owned();
        let mut lines = content.lines().collect::<Vec<_>>();
        // Locate the primary topic heading (first H1 or H2).
        let mut primary_heading: Option<String> = None;
        for line in &lines {
            let trimmed = line.trim();
            if trimmed.starts_with("# ") || trimmed.starts_with("## ") {
                let heading = trimmed
                    .trim_start_matches('#')
                    .trim()
                    .trim_matches('`')
                    .trim()
                    .to_lowercase();
                if !heading.is_empty() {
                    primary_heading = Some(heading);
                    break;
                }
            }
        }

        if let Some(topic) = primary_heading {
            // Gather a bounded body excerpt after the heading.
            let mut body = String::new();
            for line in &lines {
                if line.trim().starts_with('#') {
                    continue;
                }
                body.push_str(line);
                body.push(' ');
                if body.len() > 600 {
                    break;
                }
            }
            topic_excerpts
                .entry(topic)
                .or_default()
                .push((file.clone(), body.trim().to_string()));
        }

        // Socratic questions from decision markers (capitalize the sentence).
        let lower = content.to_lowercase();
        for marker in DECISION_MARKERS.iter() {
            if lower.contains(marker) {
                // Pull the sentence containing the marker, truncated, real text.
                let mut sentence = String::new();
                for line in &mut lines {
                    let s = line.trim().to_string();
                    if s.to_lowercase().contains(marker) {
                        sentence = s;
                        break;
                    }
                }
                if sentence.is_empty() {
                    sentence = content
                        .lines()
                        .find(|l| l.to_lowercase().contains(marker))
                        .unwrap_or(marker)
                        .to_string();
                }
                let truncated: String = sentence.chars().take(220).collect();
                questions.push(GrillQuestion {
                    question: format!(
                        "From \"{}\": the text notes — \"{}\". What is the intended resolution?",
                        file.split(['/', '\\']).next_back().unwrap_or(&file),
                        truncated
                    ),
                    source_docs: vec![file.clone()],
                    severity: "warning".to_string(),
                });
                break; // at most one question per file per marker set
            }
        }

        // Design-decision statements.
        for marker in DESIGN_MARKERS.iter() {
            if lower.contains(marker) {
                let sentence = content
                    .lines()
                    .find(|l| l.to_lowercase().contains(marker))
                    .unwrap_or(marker)
                    .trim()
                    .to_string();
                if !sentence.is_empty() {
                    design_decisions.push(sentence.chars().take(220).collect());
                }
                break;
            }
        }
    }

    // Cross-document contradictions: topic described in more than one doc.
    let mut contradictions: Vec<GrillContradiction> = Vec::new();
    for (topic, entries) in topic_excerpts.iter() {
        if entries.len() < 2 {
            continue;
        }
        let (first_file, first_excerpt) = &entries[0];
        for other in entries.iter().skip(1) {
            let (other_file, other_excerpt) = other;
            // Careful: docs that merely reference the same topic without
            // diverging are not contradictions — compare a normalized token
            // signature to estimate whether the descriptions actually differ.
            let a: Vec<&str> = first_excerpt
                .split_whitespace()
                .filter(|w| w.len() > 3)
                .collect();
            let b: Vec<&str> = other_excerpt
                .split_whitespace()
                .filter(|w| w.len() > 3)
                .collect();
            if a.is_empty() || b.is_empty() {
                continue;
            }
            let mut shared = 0usize;
            for tok in &a {
                if b.contains(tok) {
                    shared += 1;
                }
            }
            let overlap = shared as f32 / a.len() as f32;
            if overlap < 0.25 {
                contradictions.push(GrillContradiction {
                    topic: topic.clone(),
                    doc_a: GrillDocRef {
                        file: first_file.clone(),
                        excerpt: first_excerpt.chars().take(300).collect(),
                    },
                    doc_b: GrillDocRef {
                        file: other_file.clone(),
                        excerpt: other_excerpt.chars().take(300).collect(),
                    },
                    severity: if overlap < 0.1 { "major" } else { "minor" }.to_string(),
                    recommendation: format!(
                        "Two documents describe the topic \"{topic}\" differently. Reconcile them or explicitly document the distinction."
                    ),
                });
                break;
            }
        }
    }

    // De-duplicate questions (same text from multiple files).
    let mut seen_q = std::collections::HashSet::new();
    questions.retain(|q| seen_q.insert(q.question.clone()));
    questions.truncate(12);
    contradictions.truncate(12);
    design_decisions.truncate(12);

    let session_id = format!(
        "grill_{:016x}{:016x}",
        rand::random::<u64>(),
        rand::random::<u64>()
    );

    Ok(GrillSession {
        id: session_id,
        timestamp: chrono::Utc::now().to_rfc3339(),
        docs_path,
        docs_scanned,
        questions,
        contradictions,
        user_answers: std::collections::HashMap::new(),
        design_decisions,
    })
}

fn app_storage_path(app: &tauri::AppHandle, file_name: &str) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(file_name))
}

fn api_config_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app_storage_path(app, "api-config.json")
}

fn api_config_keyring_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new("com.ghita.coding-agent", "api-config")
        .map_err(|e| format!("Failed to open the operating-system credential vault: {e}"))
}

fn chat_sessions_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app_storage_path(app, "chat-sessions.json")
}

#[tauri::command]
fn load_api_config(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    // Prefer the OS credential vault; fall back to the app-data file when the
    // vault is unavailable (e.g. after a reinstall the keyring service may
    // not be reachable yet). Never fail the load outright — the UI depends on
    // it to render the saved providers.
    let fallback_path = api_config_path(&app)?;
    let read_file = || -> Result<serde_json::Value, String> {
        if !fallback_path.exists() {
            return Ok(serde_json::json!({}));
        }
        let content = fs::read_to_string(&fallback_path).map_err(|e| e.to_string())?;
        serde_json::from_str::<serde_json::Value>(&content).map_err(|e| e.to_string())
    };

    match api_config_keyring_entry() {
        Ok(entry) => match entry.get_password() {
            Ok(content) => return serde_json::from_str(&content).map_err(|e| e.to_string()),
            Err(keyring::Error::NoEntry) => {}
            Err(_e) => {
                // Vault exists but read failed — try the file before giving up.
                return read_file();
            }
        },
        Err(_e) => {
            // Vault completely unavailable (reinstall case) — use the file.
            return read_file();
        }
    }

    // One-time migration from versions <=0.4.9. The legacy plaintext file is
    // removed only after the credential vault confirms the write.
    let legacy_path = api_config_path(&app)?;
    if !legacy_path.exists() {
        return Ok(serde_json::json!({}));
    }
    let content = fs::read_to_string(&legacy_path).map_err(|e| e.to_string())?;
    let parsed = serde_json::from_str::<serde_json::Value>(&content).map_err(|e| e.to_string())?;
    match api_config_keyring_entry() {
        Ok(entry) => match entry.set_password(&content) {
            Ok(()) => {
                // Vault now owns the keys: the plaintext copy is a liability,
                // so remove it. Best-effort — a leftover file must not break
                // startup, but the next save will retry the delete.
                if let Err(e) = fs::remove_file(&legacy_path) {
                    eprintln!("[GHITA] Failed to remove migrated plaintext key file: {e}");
                }
            }
            Err(e) => {
                eprintln!(
                    "[GHITA] Failed to migrate API keys to the credential vault: {e} — leaving the plaintext file in place (owner-only permissions)."
                );
                // Tighten permissions even when the migration cannot complete.
                let _ = write_private_file(&legacy_path, &content);
            }
        },
        Err(e) => {
            eprintln!("[GHITA] Credential vault unavailable: {e} — keeping plaintext file.");
            let _ = write_private_file(&legacy_path, &content);
        }
    }
    Ok(parsed)
}

#[tauri::command]
fn save_api_config(app: tauri::AppHandle, config: serde_json::Value) -> Result<(), String> {
    let content = serde_json::to_string(&config).map_err(|e| e.to_string())?;

    // The OS credential vault is the source of truth. Plaintext mirrors are
    // only written when the vault itself is unavailable, and any stale
    // plaintext file is deleted once the vault confirms the write — keys must
    // not linger on disk.
    match api_config_keyring_entry() {
        Ok(entry) => match entry.set_password(&content) {
            Ok(()) => {
                let file_path = api_config_path(&app)?;
                if file_path.exists() {
                    if let Err(e) = fs::remove_file(&file_path) {
                        eprintln!("[GHITA] Failed to delete plaintext key mirror ({e})");
                    }
                }
                Ok(())
            }
            Err(e) => {
                eprintln!(
                    "[GHITA] Credential vault unavailable ({e}) — falling back to file storage."
                );
                let file_path = api_config_path(&app)?;
                write_private_file(&file_path, &content)
                    .map_err(|e2| format!("Failed to persist API keys (vault: {e}, file: {e2})"))
            }
        },
        Err(e) => {
            eprintln!("[GHITA] Credential vault unavailable ({e}) — falling back to file storage.");
            let file_path = api_config_path(&app)?;
            write_private_file(&file_path, &content)
                .map_err(|e2| format!("Failed to persist API keys (vault: {e}, file: {e2})"))
        }
    }
}

/// Write a file that contains credentials with owner-only permissions.
///
/// The vault path is preferred, but when the OS keyring is unavailable the
/// plaintext mirror must not be world-readable: on Unix that means mode 0600,
/// on Windows the file inherits the user's AppData ACL (the directory is
/// already per-user, so no extra ACL edit is needed).
fn write_private_file(path: &std::path::Path, content: &str) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        // Re-assert the mode: an existing file keeps its old permissions when
        // opened with O_CREAT alone.
        let _ = std::fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o600));
        file.write_all(content.as_bytes())
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, content)
    }
}

#[tauri::command]
fn get_lan_enabled(app: tauri::AppHandle) -> Result<bool, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let path = dir.join("lan-enabled.txt");
    if !path.exists() {
        return Ok(false);
    }
    let content = fs::read_to_string(path).map_err(|e| e.to_string())?;
    Ok(content.trim() == "true")
}

#[tauri::command]
fn set_lan_enabled(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("lan-enabled.txt");
    fs::write(path, if enabled { "true" } else { "false" }).map_err(|e| e.to_string())
}

#[tauri::command]
fn load_chat_sessions(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let path = chat_sessions_path(&app)?;
    if !path.exists() {
        return Ok(serde_json::json!({
            "sessions": [],
            "activeSessionId": serde_json::Value::Null
        }));
    }

    let content = fs::read_to_string(path).map_err(|e| e.to_string())?;
    serde_json::from_str(&content).map_err(|e| e.to_string())
}

#[tauri::command]
fn save_chat_sessions(app: tauri::AppHandle, payload: serde_json::Value) -> Result<(), String> {
    let path = chat_sessions_path(&app)?;
    let content = serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?;
    write_file_atomic(&path, &content)
}

#[tauri::command]
async fn start_proxy(
    target_url: String,
    port: u16,
    state: tauri::State<'_, Arc<RwLock<ProxyState>>>,
) -> Result<u16, String> {
    {
        let mut s = state.write().await;
        if s.is_running {
            s.target_url = target_url;
            return Ok(s.port);
        }
    }

    start_proxy_server(port, target_url, state.inner().clone()).await?;
    let actual_port = get_proxy_port(state.inner())
        .await
        .ok_or("Proxy started but port unknown")?;
    Ok(actual_port)
}

#[tauri::command]
async fn stop_proxy(state: tauri::State<'_, Arc<RwLock<ProxyState>>>) -> Result<(), String> {
    stop_proxy_server(state.inner().clone()).await
}

#[tauri::command]
async fn get_proxy_status(
    state: tauri::State<'_, Arc<RwLock<ProxyState>>>,
) -> Result<serde_json::Value, String> {
    let s = state.read().await;
    Ok(serde_json::json!({
        "running": s.is_running,
        "port": s.port
    }))
}

pub fn build_proxy_url(port: u16, path: &str) -> Result<String, String> {
    // Sanitize path to prevent URL injection.
    // The previous implementation only checked for `@`, `://`, and `\\`,
    // which let percent-encoded sequences (e.g. `..%2F..%2Fetc%2Fpasswd`)
    // bypass the filter. Decode the path first, then verify that:
    //   1. It does not contain URL-scheme separators (`://`)
    //   2. It does not contain `..` (parent-directory escape)
    //   3. It does not contain `@` (userinfo injection) or `\\` (Windows UNC)
    let trimmed = path.trim_start_matches('/');
    let decoded = percent_encoding::percent_decode_str(trimmed)
        .decode_utf8_lossy()
        .into_owned();
    if decoded.contains("://")
        || decoded.contains('@')
        || decoded.contains('\\')
        || decoded.split(['/', '\\']).any(|seg| seg == "..")
    {
        return Err("Invalid path characters".to_string());
    }
    // Preserve the originally-provided form (still safe) so the URL works
    // with whatever casing/encoding the caller used.
    Ok(format!("http://127.0.0.1:{}/{}", port, trimmed))
}

pub fn resolve_shell_for_platform(shell_type: &str) -> String {
    terminal::resolve_shell(shell_type)
}

/// Graceful cleanup of all child processes and resources before the app exits.
/// Called from both `WindowEvent::CloseRequested` and `RunEvent::Exit` to
/// ensure the sidecar server, proxy, and PTY sessions are all terminated.
fn cleanup_before_exit(app_handle: &tauri::AppHandle) {
    // Kill sidecar server
    if let Some(state) = app_handle.try_state::<Mutex<ServerState>>() {
        if let Ok(mut s) = state.lock() {
            if let Some(mut child) = s.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
    // Stop proxy — block until write lock acquired (don't silently fail during shutdown)
    if let Some(proxy_state) = app_handle.try_state::<Arc<RwLock<ProxyState>>>() {
        let proxy = proxy_state.clone();
        tauri::async_runtime::block_on(async move {
            let mut s = proxy.write().await;
            s.is_running = false;
            if let Some(tx) = s.shutdown_tx.take() {
                let _ = tx.send(true);
            }
        });
    }
    // Kill all PTY terminal sessions
    if let Some(term_state) = app_handle.try_state::<TerminalManager>() {
        term_state.kill_all();
    }
}

/// Auto-start the sidecar server if not already running.
/// Used in headless mode where there's no frontend to trigger it.
async fn auto_start_server(app_handle: &tauri::AppHandle) -> Result<(), String> {
    // Check if server needs to be started (without holding lock across await)
    let should_start = {
        if let Some(state) = app_handle.try_state::<Mutex<ServerState>>() {
            let s = state.lock().map_err(|e| e.to_string())?;
            s.child.is_none() && !s.starting
        } else {
            false
        }
    };

    if should_start {
        // Get the state and security_state for the command
        let state = app_handle.state::<Mutex<ServerState>>();
        let security_state = app_handle.state::<SecurityState>();
        let app_handle_clone = app_handle.clone();

        // Call the start_server command internally
        start_server(app_handle_clone, state, security_state).await?;
    }
    Ok(())
}

pub fn run(headless: bool) {
    let session_token = generate_session_token();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Mutex::new(ServerState {
            child: None,
            port: 8080,
            http_client: reqwest::Client::builder()
                .timeout(std::time::Duration::from_millis(1500))
                .build()
                .unwrap_or_else(|e| {
                    eprintln!("[GHITA] Failed to create HTTP client, using default: {e}");
                    reqwest::Client::new()
                }),
            starting: false,
        }))
        .manage(SecurityState { session_token })
        .manage(FsScopeState {
            roots: std::sync::Mutex::new(std::collections::HashSet::new()),
        })
        .manage(Arc::new(RwLock::new(ProxyState::default())))
        .manage(ComputerUseState::new())
        .manage(TerminalManager::new())
        .invoke_handler(tauri::generate_handler![
            get_session_token,
            execute_approved_command,
            check_update,
            start_server,
            stop_server,
            get_server_status,
            load_api_config,
            save_api_config,
            get_lan_enabled,
            set_lan_enabled,
            load_chat_sessions,
            save_chat_sessions,
            start_proxy,
            stop_proxy,
            get_proxy_status,
            // Phase 1: Native computer-use (Rust screenshot + input + resize)
            computer_use::computer_screenshot,
            computer_use::computer_get_screen_size,
            computer_use::computer_move_mouse,
            computer_use::computer_click,
            computer_use::computer_type_text,
            computer_use::computer_press_key,
            computer_use::computer_health_check,
            // Phase 2: Native PTY terminal (Rust)
            terminal::terminal_create,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_kill,
            // DocsGriller
            run_grill_session,
            // v1.1.1 Track 8: native LCS diff-stat (async, off main thread)
            diff::line_diff_stat_command,
            // Native filesystem commands (reads open; writes gated by fs-scope grants)
            fs_read_dir,
            fs_read_text,
            fs_write_text,
            fs_metadata,
            fs_mkdir,
            fs_remove,
            fs_rename,
            fs_request_access,
            fs_scope_list,
            // Mobile ADB bridge — the renderer has always invoked these; the
            // Rust side was missing, so every device tap failed silently.
            mobile_adb::mobile_adb_list_devices,
            mobile_adb::mobile_adb_screenshot,
            mobile_adb::mobile_adb_tap,
        ])
        .setup(move |app| {
            // Restore persisted filesystem-scope grants before anything else.
            {
                let scope = app.state::<FsScopeState>();
                let loaded = load_fs_scope(app.handle());
                if let Ok(mut roots) = scope.roots.lock() {
                    *roots = loaded;
                };
            }
            // In headless mode: skip window management, auto-start server
            if headless {
                eprintln!("[GHITA] Running in headless mode — skipping window setup");

                // Auto-start sidecar server in background
                let app_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = auto_start_server(&app_handle).await {
                        eprintln!("[GHITA] Failed to auto-start server in headless mode: {}", e);
                    }
                });

                return Ok(());
            }

            // Get splash and main windows — gracefully handle if not found

            // Clamp the frameless main window into the current monitor's work
            // area. On screens smaller than the configured 1400×900 (e.g. 125%
            // display scaling) the window is pinned at the top edge, which
            // parks the in-app title bar behind a top-mounted taskbar: no
            // visible drag region, no window buttons, immovable window.
            if let Some(main) = app.get_webview_window("main") {
                if let Ok(Some(monitor)) = main.current_monitor() {
                    let work_area = monitor.work_area();
                    let current = main.outer_size().unwrap_or_default();
                    let clamped_w = current.width.min(work_area.size.width);
                    let clamped_h = current.height.min(work_area.size.height);
                    let _ = main.set_size(tauri::PhysicalSize::new(clamped_w, clamped_h));
                    let _ = main.set_position(tauri::PhysicalPosition::new(
                        work_area.position.x,
                        work_area.position.y,
                    ));
                }
            }

            let splash = match app.get_webview_window("splash") {
                Some(w) => w,
                None => {
                    eprintln!("[setup] Splash window not found — skipping splash transition");
                    if let Some(main) = app.get_webview_window("main") {
                        let _ = main.show();
                    }
                    return Ok(());
                }
            };
            let main = match app.get_webview_window("main") {
                Some(w) => w,
                None => {
                    eprintln!("[setup] Main window not found in app configuration");
                    return Ok(());
                }
            };

            let _ = main.show();
            let _ = main.unminimize();
            let _ = main.set_focus();

            // Show main window and close splash when frontend emits 'ready' event.
            // Tauri Window operations are thread-safe (use IPC channels internally),
            // so std::thread::spawn is safe for the delayed transition.
            let shown = Arc::new(std::sync::atomic::AtomicBool::new(false));
            {
                let main_handle = main.clone();
                let splash_handle = splash.clone();
                let shown_clone = shown.clone();
                // The listener stays registered for the app lifetime (the window
                // is shown once, then ignored). We bind the returned id to a
                // discard binding only to satisfy the API's #[must_use].
                let _event_id = main_handle.clone().listen("ready", move |_event| {
                    if shown_clone.swap(true, std::sync::atomic::Ordering::SeqCst) {
                        return; // Already handled
                    }
                    let main_h = main_handle.clone();
                    let splash_h = splash_handle.clone();
                    std::thread::spawn(move || {
                        // Small delay for smooth visual transition
                        std::thread::sleep(std::time::Duration::from_millis(300));
                        let _ = main_h.show();
                        let _ = splash_h.close();
                    });
                });
            }

            // Safety timeout: force-show main window after 6s even if 'ready' event is lost.
            // This prevents the user from being stuck on a dark/invisible screen.
            {
                let main = main.clone();
                let splash = splash.clone();
                let shown = shown.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(6));
                    if !shown.load(std::sync::atomic::Ordering::SeqCst) {
                        eprintln!("[setup] Safety timeout fired — showing main window");
                        let _ = main.show();
                        let _ = splash.close();
                    }
                });
            }

            #[cfg(debug_assertions)]
            {
                // Open DevTools on both windows for debugging
                if let Some(window) = app.get_webview_window("splash") {
                    window.open_devtools();
                }
                if let Some(window) = app.get_webview_window("main") {
                    window.open_devtools();
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .unwrap_or_else(|e| {
            eprintln!("[GHITA FATAL] Failed to build Tauri application: {e}");
            eprintln!("[GHITA FATAL] This may be caused by missing WebView2 runtime or corrupted installation.");
            std::process::exit(1);
        });

    // Guard against running cleanup twice (CloseRequested triggers Exit)
    let cleaned_up = std::sync::atomic::AtomicBool::new(false);

    app.run(move |app_handle, event| {
        match event {
            tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::CloseRequested { api, .. },
                ..
            } => {
                // In headless mode, windows are hidden but may still exist.
                // Don't exit on window close in headless mode.
                if headless {
                    return;
                }
                // Only trigger full shutdown when the *main* window is closed
                if label == "main" {
                    // Prevent the default close so we can clean up first
                    api.prevent_close();

                    // Close DevTools to prevent Chrome_WidgetWin_0 unregister error
                    #[cfg(debug_assertions)]
                    {
                        if let Some(w) = app_handle.get_webview_window("main") {
                            w.close_devtools();
                        }
                    }

                    if !cleaned_up.swap(true, std::sync::atomic::Ordering::SeqCst) {
                        cleanup_before_exit(app_handle);
                    }

                    // Destroy all windows so WebView2 can clean up, then exit
                    if let Some(w) = app_handle.get_webview_window("main") {
                        let _ = w.destroy();
                    }
                    app_handle.exit(0);
                }
            }
            tauri::RunEvent::Exit
                if !cleaned_up.swap(true, std::sync::atomic::Ordering::SeqCst) =>
            {
                cleanup_before_exit(app_handle);
            }
            _ => {}
        }
    });
}

#[cfg(test)]
mod security_tests {
    use super::*;

    #[test]
    fn refuses_filesystem_roots() {
        assert!(is_protected_system_path(Path::new("/")));
        assert!(is_protected_system_path(Path::new("\\")));
        assert!(is_protected_system_path(Path::new("C:\\")));
        assert!(is_protected_system_path(Path::new("D:/")));
    }

    #[test]
    fn refuses_home_and_its_ancestors() {
        let Some(home) = home_dir() else { return };
        assert!(is_protected_system_path(&home));
        if let Some(parent) = home.parent() {
            assert!(is_protected_system_path(parent));
        }
    }

    #[test]
    fn allows_normal_project_paths() {
        // A nested non-home path is not system-critical.
        let p = std::env::temp_dir().join("ghita-test-project");
        assert!(!is_protected_system_path(&p));
    }

    #[test]
    fn within_root_rejects_lookalike_prefixes() {
        let root = Path::new("/home/dev/project");
        assert!(is_within_root(
            Path::new("/home/dev/project/src/a.ts"),
            root
        ));
        assert!(is_within_root(root, root));
        assert!(!is_within_root(
            Path::new("/home/dev/projects-x/a.ts"),
            root
        ));
        assert!(!is_within_root(Path::new("/etc/passwd"), root));
    }

    #[test]
    fn within_root_survives_parent_traversal() {
        let root = normalize_path(&std::env::temp_dir());
        let sneaky = normalize_loose(&std::env::temp_dir().join("..").join("elsewhere"));
        assert!(
            !is_within_root(&sneaky, &root) || sneaky == root,
            "traversal must not silently stay inside the root"
        );
    }

    // --- Atomic state writes (T1-M13) ---
    // `persist_fs_scope` / `save_chat_sessions` are Tauri commands (need an
    // AppHandle), so they have no direct harness; the shared
    // `write_file_atomic` helper they both delegate to is tested here.

    #[test]
    fn atomic_write_replaces_content_and_leaves_no_temp() {
        let dir = std::env::temp_dir().join(format!(
            "ghita-atomic-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&dir).expect("create test dir");
        let target = dir.join("chat-sessions.json");

        // First write (no pre-existing destination).
        write_file_atomic(&target, "{\"v\":1}").expect("first atomic write");
        assert_eq!(fs::read_to_string(&target).expect("read"), "{\"v\":1}");

        // Second write replaces it completely (old content never torn).
        write_file_atomic(&target, "{\"v\":2,\"sessions\":[]}").expect("second atomic write");
        assert_eq!(
            fs::read_to_string(&target).expect("read"),
            "{\"v\":2,\"sessions\":[]}"
        );

        // No staged temp files left behind in the directory.
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .expect("read_dir")
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".tmp-"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "staged temp files leaked: {leftovers:?}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_failure_preserves_existing_file() {
        // Destination inside a non-existent directory: staging fails and the
        // error must surface (not be swallowed), with nothing half-written.
        let missing = std::env::temp_dir()
            .join(format!("ghita-atomic-missing-{}", std::process::id()))
            .join("nested")
            .join("state.json");
        let result = write_file_atomic(&missing, "{}");
        assert!(result.is_err(), "expected staging failure, got Ok");
        assert!(!missing.exists(), "destination must not appear on failure");
    }
}
