//! 内嵌静态资源，以及通过自定义协议为本地图片提供的文件服务。
//!
//! 自定义协议 `mdview://` 在 Windows 上会被映射为 `http://mdview.localhost/`，
//! 页面内所有子资源都使用根路径（`/assets/...`、`/files?...`），两种平台下都能正常工作。
//!
//! 静态资源在 build.rs 里先 brotli 压缩再内嵌（3.97 MB → 0.82 MB），
//! 首次请求时解压并缓存（解压器是纯 Rust 的 brotli-decompressor，
//! 只解码不编码，编译进来比省下的 3 MB 小一个数量级）。

use std::borrow::Cow;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use wry::http::{header, Request, Response, StatusCode};

/// build.rs 压缩后的资源（`OUT_DIR/<name>.br`）。
macro_rules! packed {
    ($name:literal) => {
        include_bytes!(concat!(env!("OUT_DIR"), "/", $name, ".br"))
    };
}

/// 解压一份内嵌资源并缓存结果（mermaid 只在文档里真的出现图表时才会被取用）。
fn unpack(cache: &'static OnceLock<Vec<u8>>, raw: &'static [u8]) -> &'static [u8] {
    cache.get_or_init(|| {
        let mut out = Vec::new();
        brotli_decompressor::Decompressor::new(raw, 64 * 1024)
            .read_to_end(&mut out)
            .expect("内嵌资源解压失败（brotli 数据损坏？）");
        out
    })
}

macro_rules! cache {
    ($name:ident) => {
        static $name: OnceLock<Vec<u8>> = OnceLock::new();
    };
}

cache!(CACHE_INDEX);
cache!(CACHE_APP_CSS);
cache!(CACHE_APP_JS);
cache!(CACHE_EDITOR_JS);
cache!(CACHE_MERMAID);
cache!(CACHE_HLJS_JS);
cache!(CACHE_HLJS_LIGHT);
cache!(CACHE_HLJS_DARK);

const INDEX_HTML: &[u8] = packed!("index.html");
const APP_CSS: &[u8] = packed!("app.css");
const APP_JS: &[u8] = packed!("app.js");
const EDITOR_JS: &[u8] = packed!("editor.js");
const MERMAID_JS: &[u8] = packed!("mermaid.min.js");
const HLJS_JS: &[u8] = packed!("hljs.min.js");
const HLJS_LIGHT_CSS: &[u8] = packed!("hljs-github.min.css");
const HLJS_DARK_CSS: &[u8] = packed!("hljs-github-dark.min.css");

/// 单个本地文件的大小上限（图片、附件）。
const MAX_FILE_BYTES: u64 = 96 * 1024 * 1024;

pub fn handle(request: Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    let uri = request.uri();
    let path = uri.path();

    match path {
        "/" | "/index.html" => {
            let body = unpack(&CACHE_INDEX, INDEX_HTML);
            return respond(StatusCode::OK, "text/html; charset=utf-8", Cow::Borrowed(body), false);
        }
        "/assets/app.css" => {
            let body = unpack(&CACHE_APP_CSS, APP_CSS);
            return respond(StatusCode::OK, "text/css; charset=utf-8", Cow::Borrowed(body), true);
        }
        "/assets/app.js" => {
            let body = unpack(&CACHE_APP_JS, APP_JS);
            return respond(
                StatusCode::OK,
                "text/javascript; charset=utf-8",
                Cow::Borrowed(body),
                true,
            );
        }
        "/assets/editor.js" => {
            let body = unpack(&CACHE_EDITOR_JS, EDITOR_JS);
            return respond(
                StatusCode::OK,
                "text/javascript; charset=utf-8",
                Cow::Borrowed(body),
                true,
            );
        }
        "/assets/mermaid.min.js" => {
            let body = unpack(&CACHE_MERMAID, MERMAID_JS);
            return respond(
                StatusCode::OK,
                "text/javascript; charset=utf-8",
                Cow::Borrowed(body),
                true,
            );
        }
        "/assets/hljs.min.js" => {
            let body = unpack(&CACHE_HLJS_JS, HLJS_JS);
            return respond(
                StatusCode::OK,
                "text/javascript; charset=utf-8",
                Cow::Borrowed(body),
                true,
            );
        }
        "/assets/hljs-github.min.css" => {
            let body = unpack(&CACHE_HLJS_LIGHT, HLJS_LIGHT_CSS);
            return respond(StatusCode::OK, "text/css; charset=utf-8", Cow::Borrowed(body), true);
        }
        "/assets/hljs-github-dark.min.css" => {
            let body = unpack(&CACHE_HLJS_DARK, HLJS_DARK_CSS);
            return respond(StatusCode::OK, "text/css; charset=utf-8", Cow::Borrowed(body), true);
        }
        "/favicon.ico" => {
            return respond(StatusCode::NO_CONTENT, "image/x-icon", Cow::Borrowed(&[]), true)
        }
        "/files" => {
            let target = uri.query().and_then(query_param);
            return match target {
                Some(path) => serve_file(&path),
                None => text(StatusCode::BAD_REQUEST, "missing file path"),
            };
        }
        _ => {}
    }

    not_found(path)
}

/// 兜底的 404 页面。
///
/// 正常情况下前端会把文档里的本地链接拦下来（见 app.js 的 `handleLinkClick`），不会走到这里；
/// 但只要有一次意外的整页导航（拖入文件、旧链接、手敲地址），应用界面就会被替换掉，
/// 原来的纯文本 `not found` 连返回入口都没有，只能关掉重开。这里给一个能点回去的页面。
fn not_found(path: &str) -> Response<Cow<'static, [u8]>> {
    // 展示解码后的路径：中文/空格在 URL 里是 %XX，直接显示很难认
    let shown = html_escape(&percent_decode(path));
    let body = format!(
        r#"<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>找不到页面 — Markdown 预览</title>
<style>
  :root {{ color-scheme: light dark; --bg:#ffffff; --fg:#1f2328; --dim:#6b7280;
    --accent:#2f6feb; --code:rgba(31,35,40,0.07); }}
  @media (prefers-color-scheme: dark) {{
    :root {{ --bg:#14171c; --fg:#e6e8eb; --dim:#9aa3ad; --accent:#6b9bff; --code:rgba(230,232,235,0.1); }}
  }}
  html, body {{ height:100%; margin:0; background:var(--bg); color:var(--fg);
    font:14px/1.65 "Segoe UI","Microsoft YaHei",system-ui,sans-serif; }}
  .wrap {{ max-width:640px; margin:0 auto; padding:96px 24px; }}
  h1 {{ margin:0 0 10px; font-size:20px; }}
  p {{ margin:0 0 12px; color:var(--dim); }}
  code {{ font-family:Consolas,monospace; font-size:12.5px; background:var(--code);
    padding:2px 6px; border-radius:5px; color:var(--fg); word-break:break-all; }}
  a.btn {{ display:inline-block; margin-top:12px; padding:9px 18px; border-radius:8px;
    background:var(--accent); color:#fff; text-decoration:none; font-weight:600; }}
</style></head>
<body><div class="wrap">
  <h1>这个地址打不开</h1>
  <p>应用内没有这个页面：<code>{shown}</code></p>
  <p>通常是文档里的链接指向了不存在的文件，或者地址被手动改过。</p>
  <a class="btn" href="/index.html">返回 Markdown 预览</a>
</div></body></html>"#
    );
    respond(
        StatusCode::NOT_FOUND,
        "text/html; charset=utf-8",
        Cow::Owned(body.into_bytes()),
        false,
    )
}

fn html_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

fn query_param(query: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        if key == "p" {
            Some(percent_decode(value))
        } else {
            None
        }
    })
}

fn serve_file(raw: &str) -> Response<Cow<'static, [u8]>> {
    let path = PathBuf::from(raw);
    let canonical = match path.canonicalize() {
        Ok(p) => p,
        Err(_) => return text(StatusCode::NOT_FOUND, "文件不存在"),
    };
    if !canonical.is_file() {
        return text(StatusCode::NOT_FOUND, "不是文件");
    }
    let meta = match std::fs::metadata(&canonical) {
        Ok(m) => m,
        Err(_) => return text(StatusCode::NOT_FOUND, "无法读取文件信息"),
    };
    if meta.len() > MAX_FILE_BYTES {
        return text(StatusCode::PAYLOAD_TOO_LARGE, "文件过大");
    }
    match std::fs::read(&canonical) {
        Ok(bytes) => {
            let mime = mime_for(&canonical);
            respond(StatusCode::OK, mime, Cow::Owned(bytes), true)
        }
        Err(_) => text(StatusCode::INTERNAL_SERVER_ERROR, "读取文件失败"),
    }
}

fn mime_for(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "json" => "application/json",
        "txt" => "text/plain; charset=utf-8",
        "html" | "htm" => "text/html; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn respond(
    status: StatusCode,
    content_type: &'static str,
    body: Cow<'static, [u8]>,
    cache: bool,
) -> Response<Cow<'static, [u8]>> {
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");
    builder = if cache {
        builder.header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
    } else {
        builder.header(header::CACHE_CONTROL, "no-cache")
    };
    builder
        .body(body)
        .unwrap_or_else(|_| Response::new(Cow::Borrowed(&b"internal error"[..])))
}

fn text(status: StatusCode, message: &str) -> Response<Cow<'static, [u8]>> {
    respond(
        status,
        "text/plain; charset=utf-8",
        Cow::Owned(message.as_bytes().to_vec()),
        false,
    )
}

/// 解码 `%XX` 序列，支持中文等多字节字符。
pub fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push(hi * 16 + lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 对路径等任意字符串做百分号编码（除 unreserved 字符外全部转义）。
pub fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    for &byte in input.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => {
                out.push('%');
                out.push_str(&format!("{byte:02X}"));
            }
        }
    }
    out
}

fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}
