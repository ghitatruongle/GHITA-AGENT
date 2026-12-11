//! Trimmed filesystem abstraction (from openai/codex `file-system` crate @ rust-v0.169.0).
//! Chỉ giữ những member mà `apply_patch` dùng thật: read_file / write_file /
//! create_directory / get_metadata + impl std::fs (`StdFs`).

use std::future::Future;
use std::io;
use std::pin::Pin;
use std::time::UNIX_EPOCH;

use crate::upstream::path_uri::PathUri;

pub type FileSystemResult<T> = io::Result<T>;

pub type ExecutorFileSystemFuture<'a, T> =
    Pin<Box<dyn Future<Output = FileSystemResult<T>> + Send + 'a>>;

/// Sandbox context cho các thao tác ghi của `StdFs` (bản rút gọn tự chế của
/// đội AVS đợt vá 2 — upstream gốc mang struct protocol-backed có
/// network/policy state; vendoring đã cắt protocol).
///
/// Ngữ nghĩa: chỉ các path nằm trong (hoặc bằng) một `writable_root` mới được
/// ghi. `Some(ctx)` với `writable_roots` rỗng = cấm mọi đường ghi
/// (deny-by-default) — đó là trạng thái an toàn khi có context nhưng chưa
/// cấp vùng. `None` (đường production hiện tại qua wrapper `apply()`) không
/// đổi hành vi: không kiểm tra gì.
///
/// Kiểm tra là LEXICAL trên `PathBuf` đã normalize `..`/`.` (xem
/// [`FileSystemSandboxContext::allows_write`]): không resolve symlink —
/// symlink escape thuộc phạm vi Trường 2, containment lexical của patch
/// path thuộc Trường 1; ở đây chỉ là lưới chắn thứ hai tại tầng fs.
#[derive(Clone, Debug, Default)]
pub struct FileSystemSandboxContext {
    /// Các thư mục gốc được phép ghi (path tuyệt đối). So khớp theo từng
    /// component sau khi normalize lexical; trên Windows so không phân biệt
    /// hoa thường (đồng nhất với `norm_path` ở lib.rs).
    writable_roots: Vec<std::path::PathBuf>,
}

impl FileSystemSandboxContext {
    /// Tạo context chỉ cho ghi trong các `roots` đã cho (deny mọi nơi khác).
    pub fn new(writable_roots: Vec<std::path::PathBuf>) -> Self {
        Self { writable_roots }
    }

    /// `path` có nằm trong vùng ghi được phép không: sau khi normalize
    /// lexical (`..`/`.` được gấp gọn trên chính chuỗi component), path phải
    /// bằng một root hoặc nằm dưới một root theo từng component.
    ///
    /// Giới hạn đã biết: không resolve symlink (một symlink trong vùng trỏ
    /// ra ngoài vẫn qua được lưới này) — việc chặn symlink escape là phạm vi
    /// riêng (Trường 2), không thuộc đợt nối sandbox này.
    pub fn allows_write(&self, path: &std::path::Path) -> bool {
        let target = normalize_lexical_path(path);
        self.writable_roots
            .iter()
            .any(|root| path_is_within(&normalize_lexical_path(root), &target))
    }
}

/// Gấp gọn `.`/`..` theo nghĩa lexical trên danh sách component, không chạm
/// filesystem. `..` ở đầu path tương đối được giữ nguyên (path như vậy không
/// bao giờ nằm trong một root tuyệt đối nên sẽ bị từ chối đúng ý); `..` ở
/// gốc tuyệt đối bị bỏ qua (không có gì phía trên root `/` hay `C:\`).
fn normalize_lexical_path(path: &std::path::Path) -> std::path::PathBuf {
    use std::path::Component;

    let mut out = std::path::PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                } else if !out.has_root() {
                    out.push(component.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// `target` có bằng `root` hoặc nằm dưới `root` không, so theo từng
/// component (tránh prefix-string kiểu `C:\foo` khớp `C:\foobar`). Windows:
/// so không phân biệt hoa thường. Root tương đối không bao giờ chứa được
/// path tuyệt đối và ngược lại (component đầu lệch nhau).
fn path_is_within(root: &std::path::Path, target: &std::path::Path) -> bool {
    let mut target_components = target.components();
    for root_component in root.components() {
        match target_components.next() {
            Some(target_component) => {
                if !components_equal(root_component, target_component) {
                    return false;
                }
            }
            None => return false,
        }
    }
    true
}

fn components_equal(a: std::path::Component<'_>, b: std::path::Component<'_>) -> bool {
    #[cfg(windows)]
    {
        a.as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case(&b.as_os_str().to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        a.as_os_str() == b.as_os_str()
    }
}

/// Chặn thao tác ghi khi `sandbox` có mặt mà path nằm ngoài vùng được phép.
/// `sandbox == None` → luôn `Ok` (hành vi cũ giữ nguyên từng chữ).
fn ensure_writable(
    sandbox: Option<&FileSystemSandboxContext>,
    path: &std::path::Path,
) -> io::Result<()> {
    match sandbox {
        None => Ok(()),
        Some(ctx) if ctx.allows_write(path) => Ok(()),
        Some(_) => Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "sandbox: write outside writable roots denied: {}",
                path.display()
            ),
        )),
    }
}

/// Resolve `path` phần trên đĩa thật, kể cả khi phần cuối chưa tồn tại.
///
/// `std::fs::canonicalize` chỉ canonicalize được path đã tồn tại toàn bộ.
/// Thuật toán: tách path thành phần tồn tại dài nhất (phía trái) và đuôi
/// chưa tồn tại (phía phải); canonicalize phần tồn tại — việc này resolve
/// mọi symlink quyết định nơi ghi thật sự rơi vào — rồi nối đuôi trở lại và
/// normalize lexical. Lặp cho đến điểm cố định vì đuôi nối lại (hoặc `..`
/// trong đuôi) có thể lại trỏ vào một symlink khác.
pub(crate) fn real_path(path: &std::path::Path) -> io::Result<std::path::PathBuf> {
    // Giới hạn vòng symlink (giống chuẩn POSIX ELOOP=40) để link vòng không
    // treo tiến trình thành loop vô hạn.
    const MAX_SYMLINK_HOPS: usize = 40;

    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut current = absolute;
    for _ in 0..=MAX_SYMLINK_HOPS {
        // Tìm ancestor tồn tại dài nhất của `current`.
        let mut existing = current.clone();
        let mut tail: Vec<std::ffi::OsString> = Vec::new();
        while std::fs::symlink_metadata(&existing).is_err() {
            match existing.file_name() {
                Some(name) => {
                    tail.push(name.to_os_string());
                    existing.pop();
                }
                None => break,
            }
        }
        let mut resolved = dunce::canonicalize(&existing)?;
        for component in tail.iter().rev() {
            resolved.push(component);
        }
        let resolved = normalize_lexical_path(&resolved);
        // Kiểm tra điểm cố định: ancestor tồn tại của kết quả còn là symlink
        // thì chưa resolve xong, phải lặp tiếp.
        let mut check = resolved.clone();
        let mut stable = true;
        loop {
            match std::fs::symlink_metadata(&check) {
                Ok(md) if md.file_type().is_symlink() => {
                    stable = false;
                    break;
                }
                Ok(_) => break,
                Err(_) => {
                    if !check.pop() {
                        break;
                    }
                }
            }
        }
        if stable {
            return Ok(resolved);
        }
        current = resolved;
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        format!(
            "too many levels of symbolic links while resolving: {}",
            path.display()
        ),
    ))
}

/// Chặn symlink escape: path thật của `path` (đã resolve symlink trên đĩa)
/// phải nằm trong path thật của `cwd`, nếu không trả PermissionDenied.
///
/// Đây là lưới chắn containment mà `StdFs` tự nó không làm được — `StdFs`
/// không biết workspace root. Caller (`apply_patch`) biết `cwd` nên gọi
/// helper này trước mỗi đường ghi/xóa. TOCTOU: giữa lần kiểm tra này và
/// lần ghi thật vẫn còn race (đối thủ thay symlink trong khoảng đó) — chặn
/// được kẻ tấn công tĩnh (patch độc hại/setup sẵn), không chặn được kẻ tấn
/// công đang chạy song song có quyền ghi vào workspace.
pub(crate) fn ensure_real_path_within_cwd(
    cwd: &std::path::Path,
    path: &std::path::Path,
) -> io::Result<()> {
    let real_cwd = real_path(cwd)?;
    let real_target = real_path(path)?;
    if path_is_within(&real_cwd, &real_target) {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "symlink escape denied: {} resolves outside workspace {}",
                real_target.display(),
                real_cwd.display()
            ),
        ))
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ReadFileOptions {
    pub follow_symlinks: bool,
}

impl Default for ReadFileOptions {
    fn default() -> Self {
        Self {
            follow_symlinks: true,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WriteFileOptions {
    pub follow_symlinks: bool,
}

impl Default for WriteFileOptions {
    fn default() -> Self {
        Self {
            follow_symlinks: true,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct GetMetadataOptions {
    pub follow_symlinks: bool,
}

impl Default for GetMetadataOptions {
    fn default() -> Self {
        Self {
            follow_symlinks: true,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CreateDirectoryOptions {
    pub recursive: bool,
    pub follow_symlinks: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RemoveOptions {
    pub recursive: bool,
    pub force: bool,
    pub follow_symlinks: bool,
}

pub struct FileMetadata {
    pub is_directory: bool,
    pub is_file: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub created_at_ms: i64,
    pub modified_at_ms: i64,
}

/// Abstract filesystem access (bản rút gọn — chỉ 4 method mà apply_patch gọi).
pub trait ExecutorFileSystem: Send + Sync {
    fn read_file<'a>(
        &'a self,
        path: &'a PathUri,
        options: ReadFileOptions,
        sandbox: Option<&'a FileSystemSandboxContext>,
    ) -> ExecutorFileSystemFuture<'a, Vec<u8>>;

    fn write_file<'a>(
        &'a self,
        path: &'a PathUri,
        contents: Vec<u8>,
        options: WriteFileOptions,
        sandbox: Option<&'a FileSystemSandboxContext>,
    ) -> ExecutorFileSystemFuture<'a, ()>;

    fn create_directory<'a>(
        &'a self,
        path: &'a PathUri,
        options: CreateDirectoryOptions,
        sandbox: Option<&'a FileSystemSandboxContext>,
    ) -> ExecutorFileSystemFuture<'a, ()>;

    fn get_metadata<'a>(
        &'a self,
        path: &'a PathUri,
        options: GetMetadataOptions,
        sandbox: Option<&'a FileSystemSandboxContext>,
    ) -> ExecutorFileSystemFuture<'a, FileMetadata>;

    fn remove<'a>(
        &'a self,
        path: &'a PathUri,
        options: RemoveOptions,
        sandbox: Option<&'a FileSystemSandboxContext>,
    ) -> ExecutorFileSystemFuture<'a, ()>;

    /// Đọc file + decode UTF-8 (default impl từ upstream).
    fn read_file_text<'a>(
        &'a self,
        path: &'a PathUri,
        options: ReadFileOptions,
        sandbox: Option<&'a FileSystemSandboxContext>,
    ) -> ExecutorFileSystemFuture<'a, String> {
        Box::pin(async move {
            let bytes = self.read_file(path, options, sandbox).await?;
            String::from_utf8(bytes).map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))
        })
    }
}

/// std::fs implementation cho local disk.
pub struct StdFs;

impl ExecutorFileSystem for StdFs {
    fn read_file<'a>(
        &'a self,
        path: &'a PathUri,
        _options: ReadFileOptions,
        // Policy đợt vá 2: sandbox chỉ gate thao tác GHI. Đọc ngoài vùng vẫn
        // cho phép — chặn đọc sẽ phá flow delta-tracking của mod.rs, vốn đọc
        // cả pre-image trước khi ghi (read_optional_file_text_for_delta).
        _sandbox: Option<&'a FileSystemSandboxContext>,
    ) -> ExecutorFileSystemFuture<'a, Vec<u8>> {
        Box::pin(async move { std::fs::read(path.to_path_buf()) })
    }

    fn write_file<'a>(
        &'a self,
        path: &'a PathUri,
        contents: Vec<u8>,
        _options: WriteFileOptions,
        sandbox: Option<&'a FileSystemSandboxContext>,
    ) -> ExecutorFileSystemFuture<'a, ()> {
        Box::pin(async move {
            let p = path.to_path_buf();
            ensure_writable(sandbox, &p)?;
            std::fs::write(p, contents)
        })
    }

    fn create_directory<'a>(
        &'a self,
        path: &'a PathUri,
        options: CreateDirectoryOptions,
        sandbox: Option<&'a FileSystemSandboxContext>,
    ) -> ExecutorFileSystemFuture<'a, ()> {
        Box::pin(async move {
            let p = path.to_path_buf();
            ensure_writable(sandbox, &p)?;
            if options.recursive {
                std::fs::create_dir_all(p)
            } else {
                std::fs::create_dir(p)
            }
        })
    }

    fn get_metadata<'a>(
        &'a self,
        path: &'a PathUri,
        options: GetMetadataOptions,
        // Như read_file: metadata là thao tác đọc — không gate theo sandbox.
        _sandbox: Option<&'a FileSystemSandboxContext>,
    ) -> ExecutorFileSystemFuture<'a, FileMetadata> {
        Box::pin(async move {
            let p = path.to_path_buf();
            let md = if options.follow_symlinks {
                std::fs::metadata(&p)
            } else {
                std::fs::symlink_metadata(&p)
            }?;
            let created_ms = md
                .created()
                .or_else(|_| md.modified())
                .and_then(|t| {
                    t.duration_since(UNIX_EPOCH)
                        .map_err(|_| io::Error::other("time before epoch"))
                })
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let modified_ms = md
                .modified()
                .and_then(|t| {
                    t.duration_since(UNIX_EPOCH)
                        .map_err(|_| io::Error::other("time before epoch"))
                })
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            Ok(FileMetadata {
                is_directory: md.is_dir(),
                is_file: md.is_file(),
                is_symlink: md.file_type().is_symlink(),
                size: md.len(),
                created_at_ms: created_ms,
                modified_at_ms: modified_ms,
            })
        })
    }

    fn remove<'a>(
        &'a self,
        path: &'a PathUri,
        options: RemoveOptions,
        sandbox: Option<&'a FileSystemSandboxContext>,
    ) -> ExecutorFileSystemFuture<'a, ()> {
        Box::pin(async move {
            let p = path.to_path_buf();
            ensure_writable(sandbox, &p)?;
            if options.recursive {
                if p.is_dir() {
                    std::fs::remove_dir_all(&p)
                } else {
                    std::fs::remove_file(&p)
                }
            } else {
                std::fs::remove_file(&p)
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn test_runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("build test runtime")
    }

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir()
            .join(format!("ghita-patch-sandbox-test-{}-{}", std::process::id(), tag));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp root");
        dir
    }

    fn uri(path: &std::path::Path) -> PathUri {
        PathUri::from_host_native_path(path).expect("path to uri")
    }

    /// Đường production cũ: `sandbox = None` phải giữ nguyên hành vi —
    /// ghi cả trong lẫn ngoài "vùng" đều đi qua như trước đợt vá.
    #[test]
    fn none_sandbox_keeps_legacy_behavior() {
        let rt = test_runtime();
        let root = temp_root("none");
        let fs = StdFs;

        let inside = root.join("a.txt");
        rt.block_on(fs.write_file(
            &uri(&inside),
            b"hello".to_vec(),
            WriteFileOptions::default(),
            None,
        ))
        .expect("write with None sandbox");
        assert_eq!(std::fs::read(&inside).expect("read back"), b"hello");

        let outside = root.parent().expect("parent").join(format!(
            "ghita-patch-sandbox-outside-{}-none.txt",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&outside);
        rt.block_on(fs.write_file(
            &uri(&outside),
            b"outside".to_vec(),
            WriteFileOptions::default(),
            None,
        ))
        .expect("write outside with None sandbox");
        assert!(outside.exists());

        rt.block_on(fs.remove(
            &uri(&outside),
            RemoveOptions {
                recursive: false,
                force: false,
                follow_symlinks: true,
            },
            None,
        ))
        .expect("remove with None sandbox");
        assert!(!outside.exists());

        let _ = std::fs::remove_dir_all(&root);
    }

    /// Có context: ghi trong writable root thì qua, ghi ngoài bị
    /// PermissionDenied và file không được tạo.
    #[test]
    fn sandbox_allows_write_inside_and_denies_outside() {
        let rt = test_runtime();
        let allowed = temp_root("allowed");
        let denied_dir = temp_root("denied");
        let ctx = FileSystemSandboxContext::new(vec![allowed.clone()]);
        let fs = StdFs;

        let inside = allowed.join("ok.txt");
        rt.block_on(fs.write_file(
            &uri(&inside),
            b"ok".to_vec(),
            WriteFileOptions::default(),
            Some(&ctx),
        ))
        .expect("write inside writable root");
        assert!(inside.exists());

        let outside = denied_dir.join("no.txt");
        let err = rt
            .block_on(fs.write_file(
                &uri(&outside),
                b"no".to_vec(),
                WriteFileOptions::default(),
                Some(&ctx),
            ))
            .expect_err("write outside writable root must be denied");
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert!(!outside.exists(), "file bị chặn không được tạo");

        let _ = std::fs::remove_dir_all(&allowed);
        let _ = std::fs::remove_dir_all(&denied_dir);
    }

    /// create_directory và remove cũng bị gate như write_file; đọc và
    /// metadata không bị gate (policy đợt vá 2 — xem ghi chú ở read_file).
    #[test]
    fn sandbox_gates_mkdir_and_remove_but_not_reads() {
        let rt = test_runtime();
        let allowed = temp_root("gate-allowed");
        let denied_dir = temp_root("gate-denied");
        let ctx = FileSystemSandboxContext::new(vec![allowed.clone()]);
        let fs = StdFs;

        let denied_sub = denied_dir.join("sub");
        let err = rt
            .block_on(fs.create_directory(
                &uri(&denied_sub),
                CreateDirectoryOptions {
                    recursive: true,
                    follow_symlinks: true,
                },
                Some(&ctx),
            ))
            .expect_err("mkdir outside writable root must be denied");
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert!(!denied_sub.exists());

        let victim = denied_dir.join("victim.txt");
        std::fs::write(&victim, b"keep me").expect("seed victim");
        let err = rt
            .block_on(fs.remove(
                &uri(&victim),
                RemoveOptions {
                    recursive: false,
                    force: false,
                    follow_symlinks: true,
                },
                Some(&ctx),
            ))
            .expect_err("remove outside writable root must be denied");
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert!(victim.exists(), "file bị chặn xóa phải còn nguyên");

        // Đọc ngoài vùng vẫn được phép theo policy đợt này.
        let bytes = rt
            .block_on(fs.read_file(
                &uri(&victim),
                ReadFileOptions::default(),
                Some(&ctx),
            ))
            .expect("read outside writable root stays allowed");
        assert_eq!(bytes, b"keep me");

        let md = rt
            .block_on(fs.get_metadata(
                &uri(&victim),
                GetMetadataOptions::default(),
                Some(&ctx),
            ))
            .expect("metadata outside writable root stays allowed");
        assert!(md.is_file);

        let _ = std::fs::remove_dir_all(&allowed);
        let _ = std::fs::remove_dir_all(&denied_dir);
    }

    /// `..` lexical không lách được lưới chắn: path_escape = allowed/../escape
    /// normalize thành parent của allowed nên bị từ chối.
    #[test]
    fn sandbox_denies_dotdot_escape() {
        let rt = test_runtime();
        let allowed = temp_root("dotdot-allowed");
        let ctx = FileSystemSandboxContext::new(vec![allowed.clone()]);
        let fs = StdFs;

        let escape = allowed.join("..").join(format!(
            "ghita-patch-sandbox-escape-{}.txt",
            std::process::id()
        ));
        let _ = std::fs::remove_file(
            allowed
                .parent()
                .expect("parent")
                .join(format!("ghita-patch-sandbox-escape-{}.txt", std::process::id())),
        );
        let err = rt
            .block_on(fs.write_file(
                &uri(&escape),
                b"escape".to_vec(),
                WriteFileOptions::default(),
                Some(&ctx),
            ))
            .expect_err(".. escape must be denied");
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert!(!ctx.allows_write(&escape));

        let _ = std::fs::remove_dir_all(&allowed);
    }

    /// Deny-by-default: context rỗng (chưa cấp vùng nào) chặn mọi đường ghi.
    #[test]
    fn empty_context_denies_all_writes() {
        let rt = test_runtime();
        let root = temp_root("empty-ctx");
        let ctx = FileSystemSandboxContext::default();
        let fs = StdFs;

        let target = root.join("x.txt");
        let err = rt
            .block_on(fs.write_file(
                &uri(&target),
                b"x".to_vec(),
                WriteFileOptions::default(),
                Some(&ctx),
            ))
            .expect_err("empty writable_roots must deny");
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert!(!target.exists());

        let _ = std::fs::remove_dir_all(&root);
    }

    // ---- Trường 2 (đợt vá 2): real_path / symlink escape ----

    /// Tạo symlink; `None` khi nền tảng không cho (Windows không quyền
    /// admin/developer-mode) — test skip thay vì fail giả. Crate hiện chưa
    /// có sẵn test symlink nào để copy mẫu cfg-gate.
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

    #[test]
    fn real_path_resolves_symlink_parent_for_missing_file() {
        let base = temp_root("realpath");
        let outside = temp_root("realpath-outside");
        let link = base.join("escape-dir");
        if try_symlink_dir(&outside, &link).is_none() {
            eprintln!("skip: cannot create symlink on this host without privileges");
            let _ = std::fs::remove_dir_all(&base);
            let _ = std::fs::remove_dir_all(&outside);
            return;
        }
        // File chưa tồn tại: real_path phải nhìn thấu parent symlink.
        let resolved = real_path(&link.join("new.txt")).expect("resolve");
        assert!(
            path_is_within(&real_path(&outside).expect("canonical outside"), &resolved),
            "{} must resolve inside {}",
            resolved.display(),
            outside.display()
        );
        assert!(
            ensure_real_path_within_cwd(&base, &link.join("new.txt")).is_err(),
            "symlink parent escape must be denied"
        );

        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn real_path_keeps_internal_paths_inside() {
        let base = temp_root("realpath-in");
        let real_file = base.join("real.txt");
        std::fs::write(&real_file, b"x").expect("seed");
        let link = base.join("link.txt");
        if try_symlink_file(&real_file, &link).is_none() {
            eprintln!("skip: cannot create symlink on this host without privileges");
            let _ = std::fs::remove_dir_all(&base);
            return;
        }
        assert!(
            ensure_real_path_within_cwd(&base, &link).is_ok(),
            "internal symlink must stay writable"
        );
        // File chưa tồn tại dưới thư mục thường cũng phải qua.
        assert!(ensure_real_path_within_cwd(&base, &base.join("deep").join("x.txt")).is_ok());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn real_path_detects_file_symlink_escape() {
        let base = temp_root("realpath-file");
        let outside = temp_root("realpath-file-outside");
        let victim = outside.join("victim.txt");
        std::fs::write(&victim, b"keep").expect("seed victim");
        let link = base.join("link.txt");
        if try_symlink_file(&victim, &link).is_none() {
            eprintln!("skip: cannot create symlink on this host without privileges");
            let _ = std::fs::remove_dir_all(&base);
            let _ = std::fs::remove_dir_all(&outside);
            return;
        }
        let err = ensure_real_path_within_cwd(&base, &link).expect_err("escape must be denied");
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);

        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&outside);
    }
}
