//! 前端 ↔ Rust 的 IPC 命令处理。
//!
//! 前端通过 `window.ipc.postMessage(JSON.stringify({id, cmd, args}))` 发起请求，
//! Rust 在后台线程处理（读取/扫描/渲染），完成后通过事件循环执行
//! `window.__ipcResolve(id, payload)` 返回结果。

use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tao::event_loop::EventLoopProxy;

use crate::assets::percent_decode;
use crate::markdown;
use crate::workspace::{self, Opened};
use crate::UserEvent;

pub const APP_URL: &str = if cfg!(windows) {
    "http://mdview.localhost/index.html"
} else {
    "mdview://localhost/index.html"
};

pub const APP_ORIGIN: &str = if cfg!(windows) {
    "http://mdview.localhost"
} else {
    "mdview://localhost"
};

#[derive(Deserialize)]
pub struct Frame {
    pub id: u64,
    pub cmd: String,
    #[serde(default)]
    pub args: Value,
}

#[derive(Clone, Copy, Debug)]
pub enum DialogKind {
    File,
    Folder,
}

#[derive(Serialize)]
struct Payload {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

pub fn on_ipc(body: &str, proxy: EventLoopProxy<UserEvent>) {
    let frame: Frame = match serde_json::from_str(body) {
        Ok(frame) => frame,
        Err(err) => {
            eprintln!("[ipc] 无法解析请求: {err}");
            return;
        }
    };

    let id = frame.id;
    let args = frame.args;

    match frame.cmd.as_str() {
        "openFileDialog" => {
            let _ = proxy.send_event(UserEvent::Dialog {
                id,
                kind: DialogKind::File,
            });
        }
        "openFolderDialog" => {
            let _ = proxy.send_event(UserEvent::Dialog {
                id,
                kind: DialogKind::Folder,
            });
        }
        "readDoc" => {
            let Some(path) = arg_string(&args, "path") else {
                return respond(&proxy, id, Err("缺少参数 path".to_string()));
            };
            let title_proxy = proxy.clone();
            spawn(proxy, id, move || {
                let file = PathBuf::from(path);
                let root = file
                    .parent()
                    .map(Path::to_path_buf)
                    .unwrap_or_else(|| PathBuf::from("."));
                let doc = workspace::read_doc(&file, &root)?;
                let _ = title_proxy.send_event(UserEvent::Title(format!(
                    "{} — Markdown 预览",
                    doc.title
                )));
                serde_json::to_value(doc).map_err(|e| e.to_string())
            });
        }
        "readRaw" => {
            // 预览只传渲染结果，全文留到进源码视图 / 编辑时再取
            let Some(path) = arg_string(&args, "path") else {
                return respond(&proxy, id, Err("缺少参数 path".to_string()));
            };
            spawn(proxy, id, move || {
                let text = workspace::read_raw(&PathBuf::from(path))?;
                Ok(Value::String(text))
            });
        }
        "openPath" => {
            let Some(path) = arg_string(&args, "path") else {
                return respond(&proxy, id, Err("缺少参数 path".to_string()));
            };
            let path = PathBuf::from(path);
            if path.is_dir() {
                spawn_open_folder(proxy, id, path);
            } else {
                spawn_open_file(proxy, id, path);
            }
        }
        "openFolder" => {
            let Some(path) = arg_string(&args, "path") else {
                return respond(&proxy, id, Err("缺少参数 path".to_string()));
            };
            spawn_open_folder(proxy, id, PathBuf::from(path));
        }
        "restore" => {
            let root = arg_string(&args, "root");
            let path = arg_string(&args, "path");
            let scan_proxy = proxy.clone();
            std::thread::spawn(move || {
                let preferred = path
                    .as_deref()
                    .map(PathBuf::from)
                    .filter(|p| p.is_file());
                let scan_id = workspace::next_scan_id();
                let opened = if let Some(root) = root
                    .as_deref()
                    .map(PathBuf::from)
                    .filter(|p| p.is_dir())
                {
                    workspace::open_folder(&root, preferred.as_deref(), scan_id)
                } else if let Some(file) = preferred {
                    workspace::open_file(&file, scan_id)
                } else {
                    respond(&scan_proxy, id, Ok(Value::Null));
                    return;
                };
                match opened {
                    Ok(opened) => {
                        let root = opened.root.clone();
                        respond(&scan_proxy, id, opened_value(&opened, &scan_proxy));
                        launch_scan(scan_proxy, root, scan_id);
                    }
                    Err(err) => respond(&scan_proxy, id, Err(err)),
                }
            });
        }
        "reveal" => {
            let Some(path) = arg_string(&args, "path") else {
                return respond(&proxy, id, Err("缺少参数 path".to_string()));
            };
            reveal(&path);
            respond(&proxy, id, Ok(Value::Null));
        }
        "openExternal" => {
            let Some(url) = arg_string(&args, "url") else {
                return respond(&proxy, id, Err("缺少参数 url".to_string()));
            };
            match open_external(&url) {
                Ok(()) => respond(&proxy, id, Ok(Value::Null)),
                Err(err) => respond(&proxy, id, Err(err)),
            }
        }
        "openExternalPath" => {
            let Some(path) = arg_string(&args, "path") else {
                return respond(&proxy, id, Err("缺少参数 path".to_string()));
            };
            match open_external(&path) {
                Ok(()) => respond(&proxy, id, Ok(Value::Null)),
                Err(err) => respond(&proxy, id, Err(err)),
            }
        }
        "resolveLink" => {
            // 文档渲染时没能改写成内部路由的链接（典型情况：目标文件已经不存在）。
            // 前端不让 WebView 去导航（会整页变成 not found），改用这个命令判断目标是什么。
            let href = arg_string(&args, "href").unwrap_or_default();
            let base = arg_string(&args, "base").unwrap_or_default();
            respond(&proxy, id, Ok(resolve_link(&href, &base)));
        }
        "devtools" => {
            let _ = proxy.send_event(UserEvent::Devtools);
            respond(&proxy, id, Ok(Value::Null));
        }
        "writeDoc" => {
            // 编辑器保存：content 为完整 Markdown 文本，按原编码写回。
            let Some(path) = arg_string(&args, "path") else {
                return respond(&proxy, id, Err("缺少参数 path".to_string()));
            };
            let Some(content) = arg_string(&args, "content") else {
                return respond(&proxy, id, Err("缺少参数 content".to_string()));
            };
            let encoding = arg_string(&args, "encoding");
            let bom = args.get("bom").and_then(Value::as_bool).unwrap_or(false);
            spawn(proxy, id, move || {
                let result = workspace::write_doc(
                    Path::new(&path),
                    &content,
                    encoding.as_deref(),
                    bom,
                )?;
                serde_json::to_value(result).map_err(|err| err.to_string())
            });
        }
        "statDoc" => {
            // 轻量轮询：只读元数据，用于检测文件是否被外部修改 / 删除。
            let Some(path) = arg_string(&args, "path") else {
                return respond(&proxy, id, Err("缺少参数 path".to_string()));
            };
            respond(&proxy, id, Ok(file_stat(&path)));
        }
        "log" => {
            // 调试日志：写入临时文件，便于排查前端问题
            let message = arg_string(&args, "message").unwrap_or_default();
            append_log(&message);
        }
        "ping" => respond(&proxy, id, Ok(json!({ "pong": true }))),
        other => respond(&proxy, id, Err(format!("未知命令：{other}"))),
    }
}

/// 解析文档里保留下来的原始链接：`{ kind, path, anchor }`。
/// kind：`doc`（存在的 markdown 文档，应用内打开）、`file` / `dir`（存在，用系统默认程序
/// 打开）、`missing`（不存在，前端只弹提示，绝不让 WebView 导航）。
fn resolve_link(href: &str, base: &str) -> Value {
    let href = href.trim();
    let (path_part, anchor) = match href.split_once('#') {
        Some((path, anchor)) => (path, Some(anchor)),
        None => (href, None),
    };
    let path_only = path_part.split_once('?').map(|(p, _)| p).unwrap_or(path_part);
    let anchor = anchor.unwrap_or("").to_string();

    let decoded = percent_decode(path_only);
    if decoded.trim().is_empty() {
        return json!({ "kind": "missing", "path": "", "anchor": anchor });
    }

    let base_dir = if base.trim().is_empty() {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
    } else {
        PathBuf::from(base)
    };

    let Some(path) = markdown::resolve_local(&base_dir, &decoded) else {
        return json!({ "kind": "missing", "path": "", "anchor": anchor });
    };
    let shown = path.to_string_lossy().into_owned();

    let kind = if !path.exists() {
        "missing"
    } else if markdown::is_doc_ext(&path) {
        "doc"
    } else if path.is_dir() {
        "dir"
    } else {
        "file"
    };

    json!({ "kind": kind, "path": shown, "anchor": anchor })
}

fn append_log(message: &str) {
    use std::io::Write;
    let path = std::env::temp_dir().join("markdown-view.log");
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(file, "[{stamp}] {message}");
    }
}

pub fn spawn_open_file(proxy: EventLoopProxy<UserEvent>, id: u64, path: PathBuf) {
    let scan_proxy = proxy.clone();
    std::thread::spawn(move || {
        // 先递增扫描批次号：让可能还在跑的旧扫描立即过期
        let scan_id = workspace::next_scan_id();
        match workspace::open_file(&path, scan_id) {
            Ok(opened) => {
                let root = opened.root.clone();
                respond(&proxy, id, opened_value(&opened, &proxy));
                launch_scan(scan_proxy, root, scan_id);
            }
            Err(err) => respond(&proxy, id, Err(err)),
        }
    });
}

pub fn spawn_open_folder(proxy: EventLoopProxy<UserEvent>, id: u64, path: PathBuf) {
    let scan_proxy = proxy.clone();
    std::thread::spawn(move || {
        let scan_id = workspace::next_scan_id();
        match workspace::open_folder(&path, None, scan_id) {
            Ok(opened) => {
                let root = opened.root.clone();
                respond(&proxy, id, opened_value(&opened, &proxy));
                launch_scan(scan_proxy, root, scan_id);
            }
            Err(err) => respond(&proxy, id, Err(err)),
        }
    });
}

/// 打开请求回应之后立刻开一条后台线程做目录扫描，
/// 批量把结果推给前端（`window.__mvScanChunk`），完成时推 `window.__mvScanDone`。
pub fn launch_scan(proxy: EventLoopProxy<UserEvent>, root: String, scan_id: u64) {
    let scan_proxy = proxy.clone();
    append_log(&format!("[scan] start id={scan_id} root={root}"));
    std::thread::spawn(move || {
        let emit = |entries: &[workspace::ScanEntry]| {
            if !workspace::scan_is_current(scan_id) {
                return;
            }
            if let Ok(json) = serde_json::to_string(entries) {
                let script = format!("window.__mvScanChunk && window.__mvScanChunk({scan_id}, {json});");
                let _ = scan_proxy.send_event(UserEvent::Ipc(script));
            }
        };
        let (total, truncated) = workspace::scan_streaming(Path::new(&root), scan_id, emit);
        append_log(&format!("[scan] done id={scan_id} total={total} truncated={truncated}"));
        if workspace::scan_is_current(scan_id) {
            let done = json!({ "total": total, "truncated": truncated });
            let script = format!("window.__mvScanDone && window.__mvScanDone({scan_id}, {done});");
            let _ = scan_proxy.send_event(UserEvent::Ipc(script));
        }
    });
}

pub fn send_cancelled(proxy: &EventLoopProxy<UserEvent>, id: u64) {
    respond(proxy, id, Ok(Value::Null));
}

fn opened_value(opened: &Opened, proxy: &EventLoopProxy<UserEvent>) -> Result<Value, String> {
    let title = match &opened.doc {
        Some(doc) => format!("{} — Markdown 预览", doc.title),
        None => {
            let name = Path::new(&opened.root)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "Markdown 预览".to_string());
            format!("{name} — Markdown 预览")
        }
    };
    let _ = proxy.send_event(UserEvent::Title(title));
    serde_json::to_value(opened).map_err(|err| err.to_string())
}

fn spawn<F>(proxy: EventLoopProxy<UserEvent>, id: u64, job: F)
where
    F: FnOnce() -> Result<Value, String> + Send + 'static,
{
    std::thread::spawn(move || match job() {
        Ok(value) => respond(&proxy, id, Ok(value)),
        Err(err) => respond(&proxy, id, Err(err)),
    });
}

pub fn respond(proxy: &EventLoopProxy<UserEvent>, id: u64, result: Result<Value, String>) {
    let payload = match result {
        Ok(data) => Payload {
            ok: true,
            data: Some(data),
            error: None,
        },
        Err(error) => Payload {
            ok: false,
            data: None,
            error: Some(error),
        },
    };
    let json = serde_json::to_string(&payload).unwrap_or_else(|_| "{\"ok\":false}".to_string());
    let script = format!("window.__ipcResolve({id}, {json});");
    let _ = proxy.send_event(UserEvent::Ipc(script));
}

fn arg_string(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(|value| value.to_string())
}

/// 读取文件元数据（不存在时 `exists=false`）。
fn file_stat(path: &str) -> Value {
    use std::time::UNIX_EPOCH;

    let meta = std::fs::metadata(path);
    match meta {
        Ok(meta) if meta.is_file() => {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            json!({ "exists": true, "mtime": mtime, "size": meta.len() })
        }
        _ => json!({ "exists": false, "mtime": 0, "size": 0 }),
    }
}

fn reveal(path: &str) {
    let path = Path::new(path);
    #[cfg(windows)]
    {
        if path.is_dir() {
            let _ = Command::new("explorer.exe").arg(path).spawn();
        } else {
            let _ = Command::new("explorer.exe")
                .arg("/select,")
                .arg(path)
                .spawn();
        }
    }
    #[cfg(not(windows))]
    {
        let target = if path.is_dir() {
            path.to_path_buf()
        } else {
            path.parent().unwrap_or(path).to_path_buf()
        };
        let opener = if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        };
        let _ = Command::new(opener).arg(target).spawn();
    }
}

fn open_external(target: &str) -> Result<(), String> {
    let lower = target.to_ascii_lowercase();
    let allowed = lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
        || Path::new(target).exists();
    if !allowed {
        return Err(format!("不支持打开的链接：{target}"));
    }
    #[cfg(windows)]
    {
        Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", target])
            .spawn()
            .map_err(|err| format!("无法打开：{err}"))?;
    }
    #[cfg(not(windows))]
    {
        let opener = if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        };
        Command::new(opener)
            .arg(target)
            .spawn()
            .map_err(|err| format!("无法打开：{err}"))?;
    }
    Ok(())
}
