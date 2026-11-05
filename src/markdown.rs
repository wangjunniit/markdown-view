//! Markdown → HTML 渲染。
//!
//! 使用 comrak（GFM）渲染，并把文档内的相对链接、图片重写为应用内部路由：
//! - 图片：`/files?p=<绝对路径>`（由自定义协议读取本地文件）
//! - 其它 Markdown 文件：`mdview://open?p=<绝对路径>&h=<锚点>`

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use comrak::{markdown_to_html, Options};

use crate::assets::{percent_decode, percent_encode};

pub struct Rendered {
    pub html: String,
    pub title: String,
    pub words: usize,
    pub lines: usize,
}

pub fn render(markdown: &str, base_dir: &Path) -> Rendered {
    let mut options = Options::default();

    // GFM 及常用扩展
    options.extension.strikethrough = true;
    options.extension.table = true;
    options.extension.autolink = true;
    options.extension.tasklist = true;
    options.extension.superscript = true;
    options.extension.footnotes = true;
    options.extension.description_lists = true;
    options.extension.alerts = true;
    options.extension.multiline_block_quotes = true;
    options.extension.front_matter_delimiter = Some("---".to_string());
    options.extension.header_id_prefix = Some(String::new());
    options.extension.cjk_friendly_emphasis = true;

    // 解析选项
    options.parse.relaxed_tasklist_matching = true;
    options.parse.tasklist_in_table = true;

    // 允许 Markdown 中的原始 HTML（CSP 会阻止内联脚本执行）
    options.render.r#unsafe = true;
    options.render.tasklist_classes = true;
    options.render.gfm_quirks = true;
    // 顶层块带上 data-sourcepos="起行:列-止行:列"：编辑保存时据此把原文按块切开，
    // 只重新序列化改动过的块，未改动的块原样搬回去（见 assets/app.js 的 patchedMarkdown）。
    options.render.sourcepos = true;

    let image_base = base_dir.to_path_buf();
    options.extension.image_url_rewriter =
        Some(Arc::new(move |url: &str| rewrite_image(url, &image_base)));

    let link_base = base_dir.to_path_buf();
    options.extension.link_url_rewriter =
        Some(Arc::new(move |url: &str| rewrite_link(url, &link_base)));

    let html = markdown_to_html(markdown, &options);

    let title = front_matter_title(markdown)
        .or_else(|| html_h1(&html))
        .unwrap_or_else(|| String::from("Markdown"));

    let words = markdown
        .chars()
        .filter(|c| !c.is_whitespace())
        .count();
    let lines = markdown.lines().count();

    Rendered {
        html,
        title,
        words,
        lines,
    }
}

fn rewrite_image(url: &str, base: &Path) -> String {
    let url = url.trim();
    if url.is_empty() || is_passthrough(url) {
        return url.to_string();
    }
    let raw = strip_query_and_fragment(url);
    if raw.is_empty() {
        return url.to_string();
    }
    let decoded = percent_decode(raw);
    match resolve_local(base, &decoded) {
        Some(path) => format!("/files?p={}", percent_encode(&path_string(&path))),
        None => url.to_string(),
    }
}

fn rewrite_link(url: &str, base: &Path) -> String {
    let url = url.trim();
    if url.is_empty() || url.starts_with('#') || is_passthrough(url) {
        return url.to_string();
    }

    let (path_part, anchor) = match url.split_once('#') {
        Some((path, anchor)) => (path, Some(anchor)),
        None => (url, None),
    };
    let path_only = strip_query(path_part);
    if path_only.is_empty() {
        return url.to_string();
    }

    let decoded = percent_decode(path_only);

    if is_doc_ext(Path::new(&decoded)) {
        // 目标不存在时保持原样：交给前端的 resolveLink 弹提示，而不是打开一篇必然失败的文档
        // （那会把当前正在看的正文替换成错误页）。
        if let Some(path) = resolve_local(base, &decoded).filter(|p| p.exists()) {
            let mut target = format!("mdview://open?p={}", percent_encode(&path_string(&path)));
            if let Some(anchor) = anchor {
                if !anchor.is_empty() {
                    target.push_str("&h=");
                    target.push_str(&percent_encode(&percent_decode(anchor)));
                }
            }
            return target;
        }
    }

    if let Some(path) = resolve_local(base, &decoded) {
        if path.exists() {
            return format!("/files?p={}", percent_encode(&path_string(&path)));
        }
    }

    url.to_string()
}

fn is_passthrough(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with("blob:")
        || lower.starts_with("mailto:")
        || lower.starts_with("tel:")
        || lower.starts_with("javascript:")
        || lower.starts_with("//")
        || lower.starts_with("about:")
}

/// 这些扩展名当作「文档」处理：存在就直接在应用里打开，不存在则提示找不到。
pub fn is_doc_ext(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.to_ascii_lowercase())
            .unwrap_or_default()
            .as_str(),
        "md" | "markdown" | "mdown" | "mkd" | "mdx"
    )
}

fn strip_query(url: &str) -> &str {
    url.split_once('?').map(|(p, _)| p).unwrap_or(url)
}

fn strip_query_and_fragment(url: &str) -> &str {
    let url = strip_query(url);
    url.split_once('#').map(|(p, _)| p).unwrap_or(url)
}

/// 把链接里的路径解析成本地绝对路径（`file://` 前缀去掉、`..` 归一化）。
/// 同时给 `ipc::resolve_link` 复用：文档里没被改写成内部路由的链接都用它定位。
pub fn resolve_local(base: &Path, raw: &str) -> Option<PathBuf> {
    let mut value = raw.trim();
    if value.is_empty() {
        return None;
    }

    let lower = value.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("file://") {
        // file:///C:/dir/a.png → C:/dir/a.png（保留原始大小写）
        let offset = "file://".len();
        value = &raw[offset..];
        let _ = rest;
        value = value.trim_start_matches('/');
        // UNC: file://server/share → //server/share
        if raw[offset..].starts_with('/') && !value.contains(':') {
            // 无法可靠区分，保持原样处理
        }
    }

    let path = PathBuf::from(value);
    let absolute = if path.is_absolute() {
        path
    } else {
        base.join(path)
    };
    Some(normalize(absolute))
}

fn normalize(path: PathBuf) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn path_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn front_matter_title(markdown: &str) -> Option<String> {
    let mut lines = markdown.lines();
    if lines.next()?.trim_end() != "---" {
        return None;
    }
    for line in lines {
        let trimmed = line.trim();
        if trimmed == "---" {
            break;
        }
        if let Some(rest) = trimmed.strip_prefix("title:") {
            let value = rest
                .trim()
                .trim_matches('"')
                .trim_matches('\'')
                .trim()
                .to_string();
            if !value.is_empty() {
                return Some(value);
            }
        }
    }
    None
}

fn html_h1(html: &str) -> Option<String> {
    let start = html.find("<h1")?;
    let open_end = html[start..].find('>')? + start;
    let content_start = open_end + 1;
    let close = html[content_start..].find("</h1>")? + content_start;
    let inner = strip_tags(&html[content_start..close]);
    let text = decode_entities(&inner).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn strip_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut depth = 0usize;
    for ch in input.chars() {
        match ch {
            '<' => depth += 1,
            '>' => {
                if depth > 0 {
                    depth -= 1;
                }
            }
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    out
}

fn decode_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find('&') {
        out.push_str(&rest[..pos]);
        rest = &rest[pos..];
        if let Some(end) = rest.find(';') {
            if end <= 12 {
                let entity = &rest[1..end];
                let decoded = match entity {
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" | "#39" => Some('\''),
                    "nbsp" => Some(' '),
                    _ => entity
                        .strip_prefix("#x")
                        .or_else(|| entity.strip_prefix("#X"))
                        .and_then(|hex| u32::from_str_radix(hex, 16).ok())
                        .or_else(|| {
                            entity
                                .strip_prefix('#')
                                .and_then(|dec| dec.parse::<u32>().ok())
                        })
                        .and_then(char::from_u32),
                };
                if let Some(ch) = decoded {
                    out.push(ch);
                    rest = &rest[end + 1..];
                    continue;
                }
            }
        }
        out.push('&');
        rest = &rest[1..];
    }
    out.push_str(rest);
    out
}
