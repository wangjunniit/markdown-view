//! 目录扫描（左栏 md 文件树）与文档读取。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::UNIX_EPOCH;

use encoding_rs::{Encoding, GB18030};
use serde::Serialize;

use crate::markdown;

const MAX_DOC_BYTES: u64 = 16 * 1024 * 1024;
/// 子目录递归深度上限。
const MAX_DEPTH: usize = 20;
const MAX_FILES: usize = 5000;
const MAX_DIRS: usize = 20000;
/// 流式扫描的推送批量：攒够这么多条目才发一次事件，避免高频 IPC 刷屏
const SCAN_CHUNK: usize = 96;

/// 当前生效的扫描批次号：打开新目录 / 新文件时递增，旧扫描线程看到自己过期就自动放弃，
/// 避免上一次的流式结果把新目录的树冲掉。
static SCAN_EPOCH: AtomicU64 = AtomicU64::new(0);

pub fn next_scan_id() -> u64 {
    SCAN_EPOCH.fetch_add(1, Ordering::AcqRel) + 1
}

pub fn scan_is_current(id: u64) -> bool {
    SCAN_EPOCH.load(Ordering::Acquire) == id
}

const SKIP_DIRS: &[&str] = &[
    ".git",
    ".svn",
    ".hg",
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    "bin",
    "obj",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".venv",
    "venv",
    "__pycache__",
    ".idea",
    ".vscode",
    ".cache",
    "vendor",
    "coverage",
    ".turbo",
    "Pods",
    "DerivedData",
    ".gradle",
    ".mvn",
    "bower_components",
    "jspm_packages",
    ".terraform",
    "site-packages",
    "__MACOSX",
    "$RECYCLE.BIN",
    "System Volume Information",
];

#[derive(Serialize)]
pub struct TreeNode {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub name: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<TreeNode>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime: Option<u64>,
}

#[derive(Serialize)]
pub struct Doc {
    pub path: String,
    pub name: String,
    pub dir: String,
    pub root: String,
    pub html: String,
    pub raw: String,
    pub words: usize,
    pub lines: usize,
    pub bytes: u64,
    pub mtime: u64,
    /// 毫秒级修改时间，供前端检测「文件被外部修改」。
    pub mtime_ms: u64,
    pub encoding: String,
    /// 原文件是否带 BOM（写回时保持一致）。
    pub bom: bool,
    pub title: String,
}

/// 写入结果：前端据此更新「文件是否被外部修改」的快照。
#[derive(Serialize)]
pub struct WriteResult {
    pub bytes: u64,
    pub mtime: u64,
    pub mtime_ms: u64,
    pub encoding: String,
}

#[derive(Serialize)]
pub struct Opened {
    pub root: String,
    /// 流式扫描下恒为空（打开时先返回文档，文件树由后台扫描逐批推送），保留字段兼容。
    pub tree: Vec<TreeNode>,
    pub doc: Option<Doc>,
    pub total: usize,
    /// 本次的扫描批次号，前端据此区分新旧目录的推送
    #[serde(rename = "scanId")]
    pub scan_id: u64,
}

/// 流式扫描推给前端的一条目录项。`parent` 为空串表示根层级。
#[derive(Serialize)]
pub struct ScanEntry {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub parent: String,
    pub name: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime: Option<u64>,
}

struct ScanState {
    files: usize,
    dirs: usize,
    truncated: bool,
}

pub fn is_markdown(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .as_deref(),
        Some("md" | "markdown" | "mdown" | "mkd" | "mdx")
    )
}

fn canonical(path: &Path) -> Result<PathBuf, String> {
    let resolved = path.canonicalize().map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => {
            format!("路径不存在：{}（可能已被移动或删除）", path.display())
        }
        std::io::ErrorKind::PermissionDenied => format!("没有访问权限：{}", path.display()),
        _ => format!("无法访问路径：{}（{}）", path.display(), err),
    })?;
    Ok(strip_verbatim(resolved))
}

/// 去掉 Windows `\\?\` 前缀，便于展示。
fn strip_verbatim(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest.to_string());
    }
    path
}

fn path_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn modified_secs(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn modified_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn open_file(path: &Path, scan_id: u64) -> Result<Opened, String> {
    let file = canonical(path)?;
    if !file.is_file() {
        return Err(format!("不是有效的文件：{}", file.display()));
    }
    let root = file
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "无法确定文件所在目录".to_string())?;

    // 不再在这里同步扫完整棵目录树：文档先回来，文件树由后台流式扫描补齐。
    let doc = Some(read_doc(&file, &root)?);

    Ok(Opened {
        root: path_string(&root),
        tree: Vec::new(),
        doc,
        total: 0,
        scan_id,
    })
}

pub fn open_folder(dir: &Path, preferred: Option<&Path>, scan_id: u64) -> Result<Opened, String> {
    let root = canonical(dir)?;
    if !root.is_dir() {
        return Err(format!("不是有效的文件夹：{}", root.display()));
    }

    // 打开目录只装载工作区（目录树由后台流式扫描补齐），不自动挑文档：
    // 是否打开某个文档由调用方决定（restore 会带上上次的 path）。
    let selected = preferred
        .map(|p| p.to_path_buf())
        .filter(|p| p.is_file() && is_markdown(p));

    let doc = match selected {
        Some(path) => read_doc(&path, &root).ok(),
        None => None,
    };

    Ok(Opened {
        root: path_string(&root),
        tree: Vec::new(),
        doc,
        total: 0,
        scan_id,
    })
}

/// 后台流式扫描：按「父目录先于子项」的顺序把条目成批推给 `emit`，
/// 返回 (md 文件总数, 是否被截断)。发现批次过期（用户打开了别的目录）立即停。
///
/// 单个目录内的推送顺序与最终树一致：先子目录（按名排序），后文件（按名排序）。
pub fn scan_streaming<F>(root: &Path, scan_id: u64, mut emit: F) -> (usize, bool)
where
    F: FnMut(&[ScanEntry]),
{
    let mut state = ScanState {
        files: 0,
        dirs: 0,
        truncated: false,
    };
    let mut buf: Vec<ScanEntry> = Vec::with_capacity(SCAN_CHUNK);
    scan_stream(root, String::new(), 0, &mut state, scan_id, &mut buf, &mut emit);
    if !buf.is_empty() && scan_is_current(scan_id) {
        emit(&buf);
    }
    (state.files, state.truncated)
}

fn scan_stream<F>(
    dir: &Path,
    parent: String,
    depth: usize,
    state: &mut ScanState,
    scan_id: u64,
    buf: &mut Vec<ScanEntry>,
    emit: &mut F,
) where
    F: FnMut(&[ScanEntry]),
{
    if !scan_is_current(scan_id) {
        return; // 过期扫描：直接停，让位给新目录
    }
    if depth > MAX_DEPTH || state.files >= MAX_FILES || state.dirs >= MAX_DIRS {
        state.truncated = true;
        return;
    }

    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };

    let mut subdirs: Vec<(String, PathBuf)> = Vec::new();
    let mut files: Vec<ScanEntry> = Vec::new();

    for entry in entries.flatten() {
        if state.files >= MAX_FILES || state.dirs >= MAX_DIRS {
            state.truncated = true;
            break;
        }
        let file_type = match entry.file_type() {
            Ok(t) => t,
            Err(_) => continue,
        };
        if file_type.is_symlink() {
            // 跳过符号链接，避免循环引用
            continue;
        }

        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let meta = entry.metadata().ok();

        if file_type.is_dir() {
            let lower = name.to_ascii_lowercase();
            if name.starts_with('.') || SKIP_DIRS.iter().any(|skip| skip.eq_ignore_ascii_case(&lower)) {
                continue;
            }
            state.dirs += 1;
            subdirs.push((name, path));
        } else if file_type.is_file() && is_markdown(&path) {
            state.files += 1;
            files.push(ScanEntry {
                kind: "file",
                parent: parent.clone(),
                name,
                path: path_string(&path),
                size: meta.as_ref().map(|m| m.len()),
                mtime: meta.as_ref().map(modified_secs),
            });
        }
    }

    // 用 sort_by_cached_key：旧写法每次比较都要 to_lowercase 两个 String，
    // 5000 个文件时等于十万级临时分配。
    subdirs.sort_by_cached_key(|(name, _)| name.to_lowercase());
    files.sort_by_cached_key(|node| node.name.to_lowercase());

    let flush = |buf: &mut Vec<ScanEntry>, emit: &mut F| {
        if buf.len() >= SCAN_CHUNK {
            emit(buf);
            buf.clear();
        }
    };

    // 目录节点先推（前端才能把后续子项挂进去），再递归，最后推本层文件
    for (name, path) in subdirs {
        let path_text = path_string(&path);
        buf.push(ScanEntry {
            kind: "dir",
            parent: parent.clone(),
            name,
            path: path_text.clone(),
            size: None,
            mtime: None,
        });
        flush(buf, emit);
        scan_stream(&path, path_text, depth + 1, state, scan_id, buf, emit);
    }
    for entry in files {
        buf.push(entry);
        flush(buf, emit);
    }
}

pub fn read_doc(path: &Path, root: &Path) -> Result<Doc, String> {
    let file = canonical(path)?;
    let meta = fs::metadata(&file)
        .map_err(|err| format!("无法读取文件信息：{}（{}）", file.display(), err))?;
    if !meta.is_file() {
        return Err("目标不是文件".to_string());
    }
    if meta.len() > MAX_DOC_BYTES {
        return Err(format!(
            "文件过大（{:.1} MB），已超过 16 MB 限制",
            meta.len() as f64 / 1024.0 / 1024.0
        ));
    }

    let bytes = fs::read(&file)
        .map_err(|err| format!("读取文件失败：{}（{}）", file.display(), err))?;
    let (text, encoding, bom) = decode_text(&bytes);
    // 只在真的含 CRLF 时才复制一遍整篇文本（大文件能省一次几百 KB 的拷贝）
    let text = if text.contains("\r\n") {
        text.replace("\r\n", "\n")
    } else {
        text
    };
    let dir = file.parent().unwrap_or(root);
    let rendered = markdown::render(&text, dir);

    let name = file
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "未命名.md".to_string());

    let title = if rendered.title == "Markdown" {
        file.file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| name.clone())
    } else {
        rendered.title
    };

    Ok(Doc {
        path: path_string(&file),
        name,
        dir: path_string(dir),
        root: path_string(root),
        html: rendered.html,
        // 全文不再随文档一起传：1 MB 的文档这样要过一次 2 MB 以上的 JSON。
        // 只在进入源码视图 / 编辑模式时由 read_raw 按需取。
        raw: String::new(),
        words: rendered.words,
        lines: rendered.lines,
        bytes: meta.len(),
        mtime: modified_secs(&meta),
        mtime_ms: modified_ms(&meta),
        encoding,
        bom,
        title,
    })
}

/// 只取原文（预览不再随文档一起传全文，进入源码视图 / 编辑时才按需拉取）。
pub fn read_raw(path: &Path) -> Result<String, String> {
    let file = canonical(path)?;
    let meta = fs::metadata(&file)
        .map_err(|err| format!("无法读取文件信息：{}（{}）", file.display(), err))?;
    if !meta.is_file() {
        return Err("目标不是文件".to_string());
    }
    let bytes = fs::read(&file).map_err(|err| format!("读取文件失败：{}（{}）", file.display(), err))?;
    let (text, _, _) = decode_text(&bytes);
    Ok(if text.contains("\r\n") {
        text.replace("\r\n", "\n")
    } else {
        text
    })
}

/// 把 Markdown 文本写回文件。
///
/// - 保持原文件编码（UTF-8 / GB18030 / UTF-16LE / UTF-16BE）与 BOM；
/// - 先写同目录临时文件再 rename，避免写到一半崩溃把文件截断；
/// - 内容无法用原编码表示（例如 GB18030 文件里出现 emoji）时退回 UTF-8，并如实回报。
pub fn write_doc(
    path: &Path,
    content: &str,
    encoding: Option<&str>,
    bom: bool,
) -> Result<WriteResult, String> {
    let file = canonical(path)?;
    if !file.is_file() {
        return Err(format!("不是有效的文件：{}", file.display()));
    }
    if !is_markdown(&file) {
        return Err("只能保存 Markdown 文件".to_string());
    }

    let label = encoding.unwrap_or("UTF-8");
    let (bytes, used) = encode_text(content, label, bom)?;
    if bytes.len() as u64 > MAX_DOC_BYTES {
        return Err(format!(
            "内容过大（{:.1} MB），已超过 16 MB 限制",
            bytes.len() as f64 / 1024.0 / 1024.0
        ));
    }

    let dir = file
        .parent()
        .ok_or_else(|| "无法确定文件所在目录".to_string())?;
    let name = file
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "doc.md".to_string());
    let tmp = dir.join(format!(".{name}.mdview-tmp"));

    if let Err(err) = fs::write(&tmp, &bytes) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("写入临时文件失败：{err}"));
    }
    if let Err(err) = fs::rename(&tmp, &file) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("替换文件失败：{err}"));
    }

    let meta = fs::metadata(&file)
        .map_err(|err| format!("写入成功但读取文件信息失败：{err}"))?;

    Ok(WriteResult {
        bytes: meta.len(),
        mtime: modified_secs(&meta),
        mtime_ms: modified_ms(&meta),
        encoding: used,
    })
}

fn encode_text(text: &str, label: &str, bom: bool) -> Result<(Vec<u8>, String), String> {
    let normalized = label.trim();
    let utf8 = normalized.is_empty()
        || normalized.eq_ignore_ascii_case("utf-8")
        || normalized.eq_ignore_ascii_case("utf8");

    if utf8 {
        let mut out = Vec::with_capacity(text.len() + 3);
        if bom {
            out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
        }
        out.extend_from_slice(text.as_bytes());
        return Ok((out, "UTF-8".to_string()));
    }

    let Some(encoding) = Encoding::for_label(normalized.as_bytes()) else {
        // 未知编码：按 UTF-8 写，避免丢内容
        return Ok((text.as_bytes().to_vec(), "UTF-8".to_string()));
    };

    let (encoded, _, had_errors) = encoding.encode(text);
    if had_errors {
        // 原编码表示不了这些字符（例如 GB18030 里的 emoji），退回 UTF-8
        return Ok((text.as_bytes().to_vec(), "UTF-8".to_string()));
    }

    let mut out = Vec::with_capacity(encoded.len() + 2);
    if bom {
        match encoding.name() {
            "UTF-16LE" => out.extend_from_slice(&[0xFF, 0xFE]),
            "UTF-16BE" => out.extend_from_slice(&[0xFE, 0xFF]),
            _ => {}
        }
    }
    out.extend_from_slice(&encoded);
    Ok((out, encoding_label(encoding)))
}

/// 统一的编码展示名（`encoding_rs` 里有些是小写，保持界面一致）。
fn encoding_label(encoding: &'static Encoding) -> String {
    match encoding.name().to_ascii_uppercase().as_str() {
        "GBK" | "GB18030" => "GB18030".to_string(),
        other => other.to_string(),
    }
}

fn decode_text(bytes: &[u8]) -> (String, String, bool) {
    if let Some((encoding, bom_len)) = Encoding::for_bom(bytes) {
        let (text, _) = encoding.decode_without_bom_handling(&bytes[bom_len..]);
        return (text.into_owned(), encoding.name().to_string(), true);
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => (text.to_string(), "UTF-8".to_string(), false),
        Err(_) => {
            let (text, _, _) = GB18030.decode(bytes);
            (text.into_owned(), "GB18030".to_string(), false)
        }
    }
}


