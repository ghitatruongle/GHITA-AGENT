mod file_update;
mod parser;
mod seek_sequence;
mod streaming_parser;
mod text_file;

use std::collections::HashMap;
use std::io;
use std::path::PathBuf;

use super::file_system::CreateDirectoryOptions;
use super::file_system::ExecutorFileSystem;
use super::file_system::FileSystemSandboxContext;
use super::file_system::GetMetadataOptions;
use super::file_system::ReadFileOptions;
use super::file_system::RemoveOptions;
use super::file_system::WriteFileOptions;
use super::file_system::ensure_real_path_within_cwd;
use super::path_uri::PathUri;
use super::path_uri::PathUriParseError;
use anyhow::Context;
use anyhow::Result;
pub use parser::Hunk;
pub use parser::ParseError;
use parser::ParseError::*;
pub use parser::UpdateFileChunk;
pub use parser::parse_patch;
pub use streaming_parser::StreamingPatchParser;
use thiserror::Error;

use file_update::AppliedPatch;
pub use file_update::ApplyPatchFileUpdate;
use file_update::derive_new_contents_from_chunks;
pub use file_update::unified_diff_from_chunks;
pub use file_update::unified_diff_from_chunks_with_context;

/// Special argv[1] flag used when the Codex executable self-invokes to run the
/// internal `apply_patch` path.
///
/// Although this constant lives in `codex-apply-patch` (to avoid forcing
/// `codex-arg0` to depend on `codex-core`), it remains part of the "codex core"
/// process-invocation contract for the standalone `apply_patch` command
/// surface.
pub const CODEX_CORE_APPLY_PATCH_ARG1: &str = "--codex-run-as-apply-patch";

/// Compatibility opt-in for older standalone `apply_patch` executables.
/// Current executables always preserve line endings.
pub const CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS_ENV_VAR: &str =
    "CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS";

/// Policy for one patch application. Standalone callers follow symlinks by default.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ApplyPatchOptions {
    /// Whether filesystem operations may resolve symlinks in any path component.
    pub follow_symlinks: bool,
}

impl Default for ApplyPatchOptions {
    fn default() -> Self {
        Self {
            follow_symlinks: true,
        }
    }
}

#[derive(Debug, Error, PartialEq)]
pub enum ApplyPatchError {
    #[error(transparent)]
    ParseError(#[from] ParseError),
    #[error(transparent)]
    IoError(#[from] IoError),
    /// Error that occurs while computing replacements when applying patch chunks
    #[error("{0}")]
    ComputeReplacements(String),
    /// A patch path could not be resolved as a path URI.
    #[error(transparent)]
    PathUri(#[from] PathUriParseError),
    /// A raw patch body was provided without an explicit `apply_patch` invocation.
    #[error(
        "patch detected without explicit call to apply_patch. Rerun as [\"apply_patch\", \"<patch>\"]"
    )]
    ImplicitInvocation,
}

impl From<std::io::Error> for ApplyPatchError {
    fn from(err: std::io::Error) -> Self {
        ApplyPatchError::IoError(IoError {
            context: "I/O error".to_string(),
            source: err,
        })
    }
}

impl From<&std::io::Error> for ApplyPatchError {
    fn from(err: &std::io::Error) -> Self {
        ApplyPatchError::IoError(IoError {
            context: "I/O error".to_string(),
            source: std::io::Error::new(err.kind(), err.to_string()),
        })
    }
}

#[derive(Debug, Error)]
#[error("{context}: {source}")]
pub struct IoError {
    context: String,
    #[source]
    source: std::io::Error,
}

impl PartialEq for IoError {
    fn eq(&self, other: &Self) -> bool {
        self.context == other.context && self.source.to_string() == other.source.to_string()
    }
}

/// Both the raw PATCH argument to `apply_patch` as well as the PATCH argument
/// parsed into hunks.
#[derive(Debug, PartialEq)]
pub struct ApplyPatchArgs {
    pub patch: String,
    pub hunks: Vec<Hunk>,
    pub workdir: Option<String>,
    pub environment_id: Option<String>,
}

#[derive(Debug, PartialEq)]
pub enum ApplyPatchFileChange {
    Add {
        content: String,
    },
    Delete {
        content: String,
    },
    Update {
        unified_diff: String,
        move_path: Option<PathUri>,
        /// new_content that will result after the unified_diff is applied.
        new_content: String,
    },
}

/// ApplyPatchAction is the result of parsing an `apply_patch` command. By
/// construction, all paths should be absolute paths.
#[derive(Debug, PartialEq)]
pub struct ApplyPatchAction {
    changes: HashMap<PathUri, ApplyPatchFileChange>,

    /// The raw patch argument that can be used to apply the patch. i.e., if the
    /// original arg was parsed in "lenient" mode with a
    /// heredoc, this should be the value without the heredoc wrapper.
    pub patch: String,

    /// The working directory that was used to resolve relative paths in the patch.
    pub cwd: PathUri,
}

impl ApplyPatchAction {
    pub fn is_empty(&self) -> bool {
        self.changes.is_empty()
    }

    /// Returns the changes that would be made by applying the patch.
    pub fn changes(&self) -> &HashMap<PathUri, ApplyPatchFileChange> {
        &self.changes
    }

    /// Should be used exclusively for testing. (Not worth the overhead of
    /// creating a feature flag for this.)
    pub fn new_add_for_test(path: &PathUri, content: String) -> Self {
        #[expect(clippy::expect_used)]
        let filename = path.basename().expect("path should not be empty");
        let patch = format!(
            r#"*** Begin Patch
*** Update File: {filename}
@@
+ {content}
*** End Patch"#,
        );
        let changes = HashMap::from([(path.clone(), ApplyPatchFileChange::Add { content })]);
        #[expect(clippy::expect_used)]
        Self {
            changes,
            cwd: path.parent().expect("path should have parent"),
            patch,
        }
    }
}

/// Textual file changes that were actually committed while applying a patch.
#[derive(Clone, Debug, PartialEq)]
pub struct AppliedPatchDelta {
    changes: Vec<AppliedPatchChange>,
    exact: bool,
}

impl AppliedPatchDelta {
    fn new(changes: Vec<AppliedPatchChange>, exact: bool) -> Self {
        Self { changes, exact }
    }

    fn empty() -> Self {
        Self::new(Vec::new(), /*exact*/ true)
    }

    pub fn changes(&self) -> &[AppliedPatchChange] {
        &self.changes
    }

    pub fn is_empty(&self) -> bool {
        self.changes.is_empty()
    }

    pub fn is_exact(&self) -> bool {
        self.exact
    }

    /// Appends a later committed prefix while preserving the aggregate exactness.
    pub fn append(&mut self, other: Self) {
        self.changes.extend(other.changes);
        self.exact &= other.exact;
    }
}

impl Default for AppliedPatchDelta {
    fn default() -> Self {
        Self::empty()
    }
}

/// A committed file change, preserved in the order it was applied.
#[derive(Clone, Debug, PartialEq)]
pub struct AppliedPatchChange {
    pub path: PathUri,
    pub change: AppliedPatchFileChange,
}

#[derive(Clone, Debug, PartialEq)]
pub enum AppliedPatchFileChange {
    Add {
        content: String,
        overwritten_content: Option<String>,
    },
    Delete {
        content: String,
    },
    Update {
        move_path: Option<PathUri>,
        old_content: String,
        overwritten_move_content: Option<String>,
        new_content: String,
    },
}

/// A failed patch application together with the textual mutations that were
/// definitely committed before the failure was observed.
#[derive(Debug, Error)]
#[error("{error}")]
pub struct ApplyPatchFailure {
    #[source]
    error: ApplyPatchError,
    delta: AppliedPatchDelta,
}

impl ApplyPatchFailure {
    fn new(error: ApplyPatchError, delta: AppliedPatchDelta) -> Self {
        Self { error, delta }
    }

    fn without_delta(error: ApplyPatchError) -> Self {
        Self::new(error, AppliedPatchDelta::empty())
    }

    pub fn delta(&self) -> &AppliedPatchDelta {
        &self.delta
    }

    pub fn into_parts(self) -> (ApplyPatchError, AppliedPatchDelta) {
        (self.error, self.delta)
    }
}

/// Applies the patch and prints the result to stdout/stderr.
pub async fn apply_patch(
    patch: &str,
    cwd: &PathUri,
    stdout: &mut impl std::io::Write,
    stderr: &mut impl std::io::Write,
    fs: &dyn ExecutorFileSystem,
    sandbox: Option<&FileSystemSandboxContext>,
) -> Result<AppliedPatchDelta, ApplyPatchFailure> {
    apply_patch_with_options(
        patch,
        ApplyPatchOptions::default(),
        cwd,
        stdout,
        stderr,
        fs,
        sandbox,
    )
    .await
}

/// Applies the patch using the selected options and prints the result
/// to stdout/stderr.
pub async fn apply_patch_with_options(
    patch: &str,
    options: ApplyPatchOptions,
    cwd: &PathUri,
    stdout: &mut impl std::io::Write,
    stderr: &mut impl std::io::Write,
    fs: &dyn ExecutorFileSystem,
    sandbox: Option<&FileSystemSandboxContext>,
) -> Result<AppliedPatchDelta, ApplyPatchFailure> {
    let hunks = match parse_patch(patch) {
        Ok(source) => source.hunks,
        Err(e) => {
            match &e {
                InvalidPatchError(message) => {
                    writeln!(stderr, "Invalid patch: {message}")
                        .map_err(ApplyPatchError::from)
                        .map_err(ApplyPatchFailure::without_delta)?;
                }
                InvalidHunkError {
                    message,
                    line_number,
                } => {
                    writeln!(
                        stderr,
                        "Invalid patch hunk on line {line_number}: {message}"
                    )
                    .map_err(ApplyPatchError::from)
                    .map_err(ApplyPatchFailure::without_delta)?;
                }
            }
            return Err(ApplyPatchFailure::without_delta(
                ApplyPatchError::ParseError(e),
            ));
        }
    };

    apply_hunks_with_options(&hunks, options, cwd, stdout, stderr, fs, sandbox).await
}

/// Applies hunks and continues to update stdout/stderr
pub async fn apply_hunks(
    hunks: &[Hunk],
    cwd: &PathUri,
    stdout: &mut impl std::io::Write,
    stderr: &mut impl std::io::Write,
    fs: &dyn ExecutorFileSystem,
    sandbox: Option<&FileSystemSandboxContext>,
) -> Result<AppliedPatchDelta, ApplyPatchFailure> {
    apply_hunks_with_options(
        hunks,
        ApplyPatchOptions::default(),
        cwd,
        stdout,
        stderr,
        fs,
        sandbox,
    )
    .await
}

/// Applies hunks using the selected file-update mode and continues to update
/// stdout/stderr.
async fn apply_hunks_with_options(
    hunks: &[Hunk],
    options: ApplyPatchOptions,
    cwd: &PathUri,
    stdout: &mut impl std::io::Write,
    stderr: &mut impl std::io::Write,
    fs: &dyn ExecutorFileSystem,
    sandbox: Option<&FileSystemSandboxContext>,
) -> Result<AppliedPatchDelta, ApplyPatchFailure> {
    let mut delta = AppliedPatchDelta::empty();
    match apply_hunks_to_files(hunks, options, cwd, fs, sandbox, &mut delta).await {
        Ok(affected_paths) => {
            print_summary(&affected_paths, stdout).map_err(|error| {
                ApplyPatchFailure::new(ApplyPatchError::from(error), delta.clone())
            })?;
            Ok(delta)
        }
        Err(error) => {
            let msg = error.to_string();
            writeln!(stderr, "{msg}").map_err(|error| {
                ApplyPatchFailure::new(ApplyPatchError::from(error), delta.clone())
            })?;
            let error = if let Some(io) = error.downcast_ref::<std::io::Error>() {
                ApplyPatchError::from(io)
            } else {
                ApplyPatchError::IoError(IoError {
                    context: msg,
                    source: std::io::Error::other(error),
                })
            };
            Err(ApplyPatchFailure::new(error, delta))
        }
    }
}

/// Applies each parsed patch hunk to the filesystem.
/// Returns an error if any of the changes could not be applied.
/// Tracks file paths affected by applying a patch, preserving the path spelling
/// from the patch for user-facing summaries.
pub struct AffectedPaths {
    pub added: Vec<PathBuf>,
    pub modified: Vec<PathBuf>,
    pub deleted: Vec<PathBuf>,
}

/// Apply the hunks to the filesystem, returning which files were added, modified, or deleted.
/// Returns an error if the patch could not be applied.
async fn apply_hunks_to_files(
    hunks: &[Hunk],
    options: ApplyPatchOptions,
    cwd: &PathUri,
    fs: &dyn ExecutorFileSystem,
    sandbox: Option<&FileSystemSandboxContext>,
    delta: &mut AppliedPatchDelta,
) -> anyhow::Result<AffectedPaths> {
    let ApplyPatchOptions { follow_symlinks } = options;
    if hunks.is_empty() {
        anyhow::bail!("No files were modified.");
    }

    let mut added: Vec<PathBuf> = Vec::new();
    let mut modified: Vec<PathBuf> = Vec::new();
    let mut deleted: Vec<PathBuf> = Vec::new();
    // A failed write can still have modified the target before surfacing an
    // error (for example by truncating before ENOSPC), so the accumulated
    // delta is no longer exact when a write fails.
    macro_rules! try_write {
        ($result:expr) => {
            match $result {
                Ok(value) => value,
                Err(error) => {
                    delta.exact = false;
                    return Err(anyhow::Error::from(error));
                }
            }
        };
    }

    for hunk in hunks {
        let affected_path = hunk.path().to_path_buf();
        let path_uri = hunk.resolve_path(cwd)?;
        match hunk {
            Hunk::AddFile { contents, .. } => {
                let overwritten_content = read_optional_file_text_for_delta(
                    &path_uri,
                    fs,
                    follow_symlinks,
                    sandbox,
                    &mut delta.exact,
                )
                .await;
                try_write!(
                    write_file_with_missing_parent_retry(
                        fs,
                        cwd,
                        &path_uri,
                        contents.clone().into_bytes(),
                        follow_symlinks,
                        sandbox,
                    )
                    .await
                );
                delta.changes.push(AppliedPatchChange {
                    path: path_uri,
                    change: AppliedPatchFileChange::Add {
                        content: contents.clone(),
                        overwritten_content,
                    },
                });
                added.push(affected_path);
            }
            Hunk::DeleteFile { .. } => {
                note_existing_path_delta_support(
                    &path_uri,
                    fs,
                    follow_symlinks,
                    sandbox,
                    &mut delta.exact,
                )
                .await;
                let deleted_content = fs
                    .read_file_text(&path_uri, ReadFileOptions { follow_symlinks }, sandbox)
                    .await
                    .ok();
                if deleted_content.is_none() {
                    delta.exact = false;
                }
                ensure_not_directory(&path_uri, fs, follow_symlinks, sandbox)
                    .await
                    .with_context(|| {
                        format!(
                            "Failed to delete file {}",
                            path_uri.inferred_native_path_string()
                        )
                    })?;
                if let Err(error) = fs
                    .remove(
                        &path_uri,
                        RemoveOptions {
                            recursive: false,
                            force: false,
                            follow_symlinks,
                        },
                        sandbox,
                    )
                    .await
                    .with_context(|| {
                        format!(
                            "Failed to delete file {}",
                            path_uri.inferred_native_path_string()
                        )
                    })
                {
                    delta.exact &= remove_failure_was_side_effect_free(
                        &path_uri,
                        deleted_content.as_deref(),
                        fs,
                        follow_symlinks,
                        sandbox,
                    )
                    .await;
                    return Err(error);
                }
                if let Some(content) = deleted_content {
                    delta.changes.push(AppliedPatchChange {
                        path: path_uri,
                        change: AppliedPatchFileChange::Delete { content },
                    });
                }
                deleted.push(affected_path);
            }
            Hunk::UpdateFile {
                move_path, chunks, ..
            } => {
                note_existing_path_delta_support(
                    &path_uri,
                    fs,
                    follow_symlinks,
                    sandbox,
                    &mut delta.exact,
                )
                .await;
                // Symlink escape guard cho đường ghi tại chỗ (Update không
                // move): path đã qua containment lexical nhưng một symlink
                // trong workspace có thể trỏ ra ngoài và follow_symlinks
                // mặc định sẽ ghi xuyên qua nó. Chặn TRƯỚC derive/ghi; TOCTOU
                // race còn lại xem ghi chú ở write_file_with_missing_parent_retry.
                if follow_symlinks {
                    let cwd_path = cwd.to_path_buf();
                    let target_path = path_uri.to_path_buf();
                    ensure_real_path_within_cwd(&cwd_path, &target_path).with_context(|| {
                        format!(
                            "refusing to write through symlink escaping workspace: {}",
                            target_path.display()
                        )
                    })?;
                }
                let AppliedPatch {
                    original_contents,
                    new_contents,
                } = derive_new_contents_from_chunks(
                    &path_uri,
                    chunks,
                    fs,
                    follow_symlinks,
                    sandbox,
                )
                .await?;
                if let Some(dest) = move_path {
                    // Move dest phải qua cùng kiểm tra lexical như source
                    // path (join_descendant thay vì join thô): dest tuyệt đối
                    // hoặc chứa `..` thoát khỏi cwd bị reject ngay tại đây,
                    // trước mọi thao tác ghi/xóa — Err lan truyền bằng `?`
                    // giống `resolve_path` ở đầu vòng lặp hunk.
                    let dest_uri = cwd.join_descendant(&dest.to_string_lossy())?;
                    let overwritten_move_content = read_optional_file_text_for_delta(
                        &dest_uri,
                        fs,
                        follow_symlinks,
                        sandbox,
                        &mut delta.exact,
                    )
                    .await;
                    try_write!(
                        write_file_with_missing_parent_retry(
                            fs,
                            cwd,
                            &dest_uri,
                            new_contents.clone().into_bytes(),
                            follow_symlinks,
                            sandbox,
                        )
                        .await
                    );
                    let dest_write_change_index = delta.changes.len();
                    delta.changes.push(AppliedPatchChange {
                        path: dest_uri.clone(),
                        change: AppliedPatchFileChange::Add {
                            content: new_contents.clone(),
                            overwritten_content: overwritten_move_content.clone(),
                        },
                    });
                    ensure_not_directory(&path_uri, fs, follow_symlinks, sandbox)
                        .await
                        .with_context(|| {
                            format!(
                                "Failed to remove original {}",
                                path_uri.inferred_native_path_string()
                            )
                        })?;
                    if let Err(error) = fs
                        .remove(
                            &path_uri,
                            RemoveOptions {
                                recursive: false,
                                force: false,
                                follow_symlinks,
                            },
                            sandbox,
                        )
                        .await
                        .with_context(|| {
                            format!(
                                "Failed to remove original {}",
                                path_uri.inferred_native_path_string()
                            )
                        })
                    {
                        delta.exact &= remove_failure_was_side_effect_free(
                            &path_uri,
                            Some(&original_contents),
                            fs,
                            follow_symlinks,
                            sandbox,
                        )
                        .await;
                        return Err(error);
                    }
                    delta.changes[dest_write_change_index] = AppliedPatchChange {
                        path: path_uri,
                        change: AppliedPatchFileChange::Update {
                            move_path: Some(dest_uri),
                            old_content: original_contents,
                            overwritten_move_content,
                            new_content: new_contents,
                        },
                    };
                    modified.push(affected_path);
                } else {
                    // Symlink escape guard cho đường ghi tại chỗ (Update
                    // không move): path đã qua containment lexical nhưng
                    // một symlink trong workspace có thể trỏ ra ngoài.
                    // Đặt ngay trước write_file — derive ở trên chỉ đọc.
                    // TOCTOU race còn lại xem write_file_with_missing_parent_retry.
                    if follow_symlinks {
                        let cwd_path = cwd.to_path_buf();
                        let target_path = path_uri.to_path_buf();
                        ensure_real_path_within_cwd(&cwd_path, &target_path).with_context(
                            || {
                                format!(
                                    "refusing to write through symlink escaping workspace: {}",
                                    target_path.display()
                                )
                            },
                        )?;
                    }
                    try_write!(
                        fs.write_file(
                            &path_uri,
                            new_contents.clone().into_bytes(),
                            WriteFileOptions { follow_symlinks },
                            sandbox,
                        )
                        .await
                        .with_context(|| format!(
                            "Failed to write file {}",
                            path_uri.inferred_native_path_string()
                        ))
                    );
                    delta.changes.push(AppliedPatchChange {
                        path: path_uri,
                        change: AppliedPatchFileChange::Update {
                            move_path: None,
                            old_content: original_contents,
                            overwritten_move_content: None,
                            new_content: new_contents,
                        },
                    });
                    modified.push(affected_path);
                }
            }
        }
    }
    Ok(AffectedPaths {
        added,
        modified,
        deleted,
    })
}

async fn ensure_not_directory(
    path: &PathUri,
    fs: &dyn ExecutorFileSystem,
    follow_symlinks: bool,
    sandbox: Option<&FileSystemSandboxContext>,
) -> io::Result<()> {
    let metadata = fs
        .get_metadata(path, GetMetadataOptions { follow_symlinks }, sandbox)
        .await?;
    if metadata.is_directory {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "path is a directory",
        ));
    }
    Ok(())
}

async fn remove_failure_was_side_effect_free(
    path: &PathUri,
    expected_content: Option<&str>,
    fs: &dyn ExecutorFileSystem,
    follow_symlinks: bool,
    sandbox: Option<&FileSystemSandboxContext>,
) -> bool {
    match expected_content {
        Some(expected_content) => fs
            .read_file_text(path, ReadFileOptions { follow_symlinks }, sandbox)
            .await
            .is_ok_and(|content| content == expected_content),
        None => false,
    }
}

async fn read_optional_file_text_for_delta(
    path: &PathUri,
    fs: &dyn ExecutorFileSystem,
    follow_symlinks: bool,
    sandbox: Option<&FileSystemSandboxContext>,
    exact: &mut bool,
) -> Option<String> {
    note_existing_path_delta_support(path, fs, follow_symlinks, sandbox, exact).await;
    match fs
        .read_file_text(path, ReadFileOptions { follow_symlinks }, sandbox)
        .await
    {
        Ok(content) => Some(content),
        Err(source) if source.kind() == io::ErrorKind::NotFound => None,
        Err(_) => {
            *exact = false;
            None
        }
    }
}

async fn note_existing_path_delta_support(
    path: &PathUri,
    fs: &dyn ExecutorFileSystem,
    follow_symlinks: bool,
    sandbox: Option<&FileSystemSandboxContext>,
    exact: &mut bool,
) {
    match fs
        .get_metadata(path, GetMetadataOptions { follow_symlinks }, sandbox)
        .await
    {
        Ok(metadata) if metadata.is_file && !metadata.is_symlink => {}
        Ok(_) => *exact = false,
        Err(source) if source.kind() == io::ErrorKind::NotFound => {}
        Err(_) => *exact = false,
    }
}

async fn write_file_with_missing_parent_retry(
    fs: &dyn ExecutorFileSystem,
    cwd: &PathUri,
    path: &PathUri,
    contents: Vec<u8>,
    follow_symlinks: bool,
    sandbox: Option<&FileSystemSandboxContext>,
) -> anyhow::Result<()> {
    // Symlink escape guard (đợt vá 2 — Trường 2): resolve symlink trên đĩa
    // cho cả cwd lẫn path đích và chặn nếu path thật thoát khỏi workspace.
    // `StdFs` tự nó không biết cwd nên điểm chặn phải ở đây — caller duy
    // nhất biết workspace root. Guard này chạy TRƯỚC mọi lần ghi và (ở
    // nhánh retry) TRƯỚC cả create_directory, để parent symlink thoát ra
    // ngoài không bị "dọn đường" thành công.
    //
    // TOCTOU còn lại: giữa check này và std::fs::write vẫn còn race — đối
    // thủ có quyền ghi workspace chạy song song có thể tráo symlink trong
    // khoảng đó. Guard chặn kẻ tấn công tĩnh (patch độc hại / symlink
    // setup sẵn), KHÔNG tuyên bố triệt để chống race. Muốn triệt để cần
    // openat2/O_NOFOLLOW-style API mà std::fs không cung cấp.
    if follow_symlinks {
        let cwd_path = cwd.to_path_buf();
        let target_path = path.to_path_buf();
        ensure_real_path_within_cwd(&cwd_path, &target_path).with_context(|| {
            format!(
                "refusing to write through symlink escaping workspace: {}",
                target_path.display()
            )
        })?;
    }
    match fs
        .write_file(
            path,
            contents.clone(),
            WriteFileOptions { follow_symlinks },
            sandbox,
        )
        .await
    {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            if let Some(parent) = path.parent() {
                fs.create_directory(
                    &parent,
                    CreateDirectoryOptions {
                        recursive: true,
                        follow_symlinks,
                    },
                    sandbox,
                )
                .await
                .with_context(|| {
                    format!(
                        "Failed to create parent directories for {}",
                        path.inferred_native_path_string()
                    )
                })?;
            }
            fs.write_file(
                path,
                contents,
                WriteFileOptions { follow_symlinks },
                sandbox,
            )
            .await
            .with_context(|| {
                format!(
                    "Failed to write file {}",
                    path.inferred_native_path_string()
                )
            })?;
            Ok(())
        }
        // (Guard symlink escape đã chạy ở đầu hàm, trước cả lần ghi đầu
        // lẫn create_directory của nhánh retry ở trên.)
        Err(err) => Err(err).with_context(|| {
            format!(
                "Failed to write file {}",
                path.inferred_native_path_string()
            )
        }),
    }
}

/// Print the summary of changes in git-style format.
/// Write a summary of changes to the given writer.
pub fn print_summary(
    affected: &AffectedPaths,
    out: &mut impl std::io::Write,
) -> std::io::Result<()> {
    writeln!(out, "Success. Updated the following files:")?;
    for path in &affected.added {
        writeln!(out, "A {}", path.display())?;
    }
    for path in &affected.modified {
        writeln!(out, "M {}", path.display())?;
    }
    for path in &affected.deleted {
        writeln!(out, "D {}", path.display())?;
    }
    Ok(())
}

#[cfg(test)]
mod containment_tests {
    use super::super::file_system::StdFs;
    use super::apply_hunks_to_files;
    use super::parser::parse_patch;
    use crate::upstream::path_uri::PathUri;
    use std::path::PathBuf;

    /// Runs `apply_hunks_to_files` on a throwaway current-thread runtime, the
    /// same way the crate-level `apply()` wrapper drives it.
    fn apply_ok(patch: &str, cwd: &PathUri) -> anyhow::Result<super::AffectedPaths> {
        let hunks = parse_patch(patch).unwrap().hunks;
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let mut delta = super::AppliedPatchDelta::empty();
        rt.block_on(apply_hunks_to_files(
            &hunks,
            super::ApplyPatchOptions::default(),
            cwd,
            &StdFs,
            None,
            &mut delta,
        ))
    }

    #[test]
    fn escaping_hunk_aborts_without_touching_filesystem() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = PathUri::from_host_native_path(dir.path()).unwrap();
        let patch = "*** Begin Patch\n*** Add File: ../escape.txt\n+pwned\n*** End Patch\n";

        let error = apply_ok(patch, &cwd).err().unwrap();
        assert!(
            error
                .to_string()
                .contains("must resolve to a relative descendant"),
            "unexpected error: {error}"
        );
        assert!(!dir.path().parent().unwrap().join("escape.txt").exists());
    }

    #[test]
    fn valid_descendant_hunk_still_applies() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = PathUri::from_host_native_path(dir.path()).unwrap();
        std::fs::write(dir.path().join("a.txt"), "hello\nold line\nworld\n").unwrap();
        let patch = "*** Begin Patch\n*** Update File: a.txt\n@@\n hello\n-old line\n+new line\n world\n*** End Patch\n";

        let affected = apply_ok(patch, &cwd).unwrap();
        assert_eq!(affected.modified, vec![PathBuf::from("a.txt")]);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("a.txt")).unwrap(),
            "hello\nnew line\nworld\n"
        );
    }

    // ---- Trường 2 (đợt vá 2): move dest containment + symlink escape ----

    #[test]
    fn move_dest_dotdot_escape_is_rejected_before_any_write() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = PathUri::from_host_native_path(dir.path()).unwrap();
        std::fs::write(dir.path().join("old.txt"), "hello\nold line\nworld\n").unwrap();
        let patch = "*** Begin Patch\n*** Update File: old.txt\n*** Move to: ../escape.txt\n@@\n hello\n-old line\n+new line\n world\n*** End Patch\n";

        let error = apply_ok(patch, &cwd).err().unwrap();
        assert!(
            error
                .to_string()
                .contains("must resolve to a relative descendant"),
            "unexpected error: {error}"
        );
        assert!(!dir.path().parent().unwrap().join("escape.txt").exists());
        // Hunk bị reject trước mọi ghi: file nguồn còn nguyên.
        assert_eq!(
            std::fs::read_to_string(dir.path().join("old.txt")).unwrap(),
            "hello\nold line\nworld\n"
        );
    }

    #[test]
    fn move_dest_absolute_path_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let cwd = PathUri::from_host_native_path(dir.path()).unwrap();
        std::fs::write(dir.path().join("old.txt"), "hello\nold line\nworld\n").unwrap();
        let abs_dest = outside.path().join("escape.txt");
        let patch = format!(
            "*** Begin Patch\n*** Update File: old.txt\n*** Move to: {}\n@@\n hello\n-old line\n+new line\n world\n*** End Patch\n",
            abs_dest.display()
        );

        let error = apply_ok(&patch, &cwd).err().unwrap();
        assert!(
            error
                .to_string()
                .contains("must resolve to a relative descendant"),
            "unexpected error: {error}"
        );
        assert!(!abs_dest.exists());
        assert!(dir.path().join("old.txt").exists());
    }

    #[test]
    fn move_dest_inside_workspace_still_applies() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = PathUri::from_host_native_path(dir.path()).unwrap();
        std::fs::write(dir.path().join("old.txt"), "hello\nold line\nworld\n").unwrap();
        let patch = "*** Begin Patch\n*** Update File: old.txt\n*** Move to: sub/new.txt\n@@\n hello\n-old line\n+new line\n world\n*** End Patch\n";

        let affected = apply_ok(patch, &cwd).unwrap();
        // A rename reports the DESTINATION in `modified` (see delta
        // construction at the move branch) — assert that, not the source.
        assert_eq!(affected.modified, vec![PathBuf::from("sub/new.txt")]);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("sub/new.txt")).unwrap(),
            "hello\nnew line\nworld\n"
        );
        assert!(!dir.path().join("old.txt").exists());
    }

    /// Tạo symlink; trả `None` khi nền tảng không cho (Windows không quyền
    /// admin/developer-mode) — test skip thay vì fail giả.
    fn try_symlink_dir(target: &std::path::Path, link: &std::path::Path) -> Option<()> {
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_dir(target, link).ok()
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).ok()
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = (target, link);
            None
        }
    }

    fn try_symlink_file(target: &std::path::Path, link: &std::path::Path) -> Option<()> {
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(target, link).ok()
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).ok()
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = (target, link);
            None
        }
    }

    #[test]
    fn symlink_file_escaping_workspace_is_rejected_on_write() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let cwd = PathUri::from_host_native_path(dir.path()).unwrap();
        let victim = outside.path().join("victim.txt");
        std::fs::write(&victim, "hello\nold line\nworld\n").unwrap();
        // File "trong" workspace thực chất là symlink trỏ ra ngoài; patch
        // Update vào nó phải bị guard chặn trước khi ghi xuyên qua symlink.
        if try_symlink_file(&victim, &dir.path().join("link.txt")).is_none() {
            eprintln!("skip: cannot create symlink on this host without privileges");
            return;
        }
        let patch = "*** Begin Patch\n*** Update File: link.txt\n@@\n hello\n-old line\n+new line\n world\n*** End Patch\n";

        let error = apply_ok(patch, &cwd).err().unwrap();
        assert!(
            error.to_string().contains("symlink escaping workspace"),
            "unexpected error: {error}"
        );
        assert_eq!(
            std::fs::read_to_string(&victim).unwrap(),
            "hello\nold line\nworld\n"
        );
    }

    #[test]
    fn internal_symlink_still_writable() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = PathUri::from_host_native_path(dir.path()).unwrap();
        let real_file = dir.path().join("real.txt");
        std::fs::write(&real_file, "hello\nold line\nworld\n").unwrap();
        if try_symlink_file(&real_file, &dir.path().join("link.txt")).is_none() {
            eprintln!("skip: cannot create symlink on this host without privileges");
            return;
        }
        let patch = "*** Begin Patch\n*** Update File: link.txt\n@@\n hello\n-old line\n+new line\n world\n*** End Patch\n";

        apply_ok(patch, &cwd).unwrap();
        assert_eq!(
            std::fs::read_to_string(&real_file).unwrap(),
            "hello\nnew line\nworld\n"
        );
    }

    #[test]
    fn add_under_symlinked_parent_escaping_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let cwd = PathUri::from_host_native_path(dir.path()).unwrap();
        // Parent dir trong workspace là symlink trỏ ra ngoài; file chưa tồn
        // tại nhưng guard phải nhìn thấu parent symlink và reject, kể cả
        // không tạo thư mục nào ngoài workspace.
        if try_symlink_dir(outside.path(), &dir.path().join("escape-dir")).is_none() {
            eprintln!("skip: cannot create symlink on this host without privileges");
            return;
        }
        let patch = "*** Begin Patch\n*** Add File: escape-dir/new.txt\n+pwned\n*** End Patch\n";

        let error = apply_ok(patch, &cwd).err().unwrap();
        assert!(
            error.to_string().contains("symlink escaping workspace"),
            "unexpected error: {error}"
        );
        assert!(!outside.path().join("new.txt").exists());
    }
}
