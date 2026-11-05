#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

//! Markdown 预览器：Rust + wry/tao（WebView2 内核），
//! 支持打开单个文件或整个文件夹，Mermaid 图表可点击放大、拖拽平移、滚轮缩放。

mod assets;
mod icon;
mod ipc;
mod markdown;
mod workspace;

use std::path::PathBuf;

use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    window::WindowBuilder,
};
use wry::{DragDropEvent, NewWindowResponse, WebContext, WebViewBuilder};

#[cfg(windows)]
use wry::WebViewBuilderExtWindows;

pub enum UserEvent {
    /// 执行一段 JS（用于把 IPC 结果回传给前端）。
    Ipc(String),
    /// 更新窗口标题。
    Title(String),
    /// 打开开发者工具。
    Devtools,
    /// 在事件循环主线程中弹出系统文件对话框。
    Dialog { id: u64, kind: ipc::DialogKind },
    /// 操作系统拖入的文件 / 文件夹。
    DropPaths(Vec<PathBuf>),
}

fn main() -> wry::Result<()> {
    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let mut window_builder = WindowBuilder::new()
        .with_title("Markdown 预览")
        .with_inner_size(LogicalSize::new(1380.0, 920.0))
        .with_min_inner_size(LogicalSize::new(820.0, 540.0));
    if let Some(icon) = app_icon() {
        // tao 的 with_window_icon 只设 ICON_SMALL（标题栏），
        // ICON_BIG（任务栏 / Alt-Tab）要单独设。
        #[cfg(windows)]
        {
            use tao::platform::windows::WindowBuilderExtWindows;
            window_builder = window_builder.with_taskbar_icon(Some(icon.clone()));
        }
        window_builder = window_builder.with_window_icon(Some(icon));
    }
    let window = window_builder.build(&event_loop).expect("无法创建窗口");

    let mut web_context = WebContext::new(webview_data_dir());

    let mut builder = WebViewBuilder::new_with_web_context(&mut web_context)
        .with_url(ipc::APP_URL)
        .with_custom_protocol("mdview".to_string(), |_id, request| {
            assets::handle(request)
        })
        .with_devtools(true)
        .with_focused(true)
        .with_background_color((250, 250, 249, 255))
        .with_navigation_handler(|url| url.starts_with(ipc::APP_ORIGIN))
        .with_new_window_req_handler(|_url, _features| NewWindowResponse::Deny)
        .with_ipc_handler({
            let proxy = proxy.clone();
            move |request| ipc::on_ipc(request.body(), proxy.clone())
        })
        .with_drag_drop_handler({
            let proxy = proxy.clone();
            move |event| {
                if let DragDropEvent::Drop { paths, .. } = event {
                    let _ = proxy.send_event(UserEvent::DropPaths(paths));
                }
                true
            }
        });

    #[cfg(windows)]
    {
        builder = builder.with_browser_accelerator_keys(false);
    }

    // 调试用：设置 MDVIEW_REMOTE_DEBUG=1 后开放 CDP 端口，便于自动化验证界面。
    #[cfg(all(windows, debug_assertions))]
    if std::env::var_os("MDVIEW_REMOTE_DEBUG").is_some() {
        builder = builder.with_additional_browser_args(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-port=9222",
        );
    }

    if let Some(path) = startup_path() {
        if let Ok(json) = serde_json::to_string(&path.to_string_lossy()) {
            builder = builder.with_initialization_script(format!(
                "window.__STARTUP_PATH = {json};"
            ));
        }
    }

    let webview = builder.build(&window)?;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(UserEvent::Ipc(script)) => {
                let _ = webview.evaluate_script(&script);
            }
            Event::UserEvent(UserEvent::Title(title)) => {
                window.set_title(&title);
            }
            Event::UserEvent(UserEvent::Devtools) => {
                webview.open_devtools();
            }
            Event::UserEvent(UserEvent::Dialog { id, kind }) => {
                let dialog = rfd::FileDialog::new().set_parent(&window);
                let picked = match kind {
                    ipc::DialogKind::File => dialog
                        .set_title("打开 Markdown 文件")
                        .add_filter("Markdown", &["md", "markdown", "mdown", "mkd", "mdx"])
                        .add_filter("所有文件", &["*"])
                        .pick_file(),
                    ipc::DialogKind::Folder => {
                        dialog.set_title("打开文件夹").pick_folder()
                    }
                };

                match picked {
                    Some(path) => match kind {
                        ipc::DialogKind::File => {
                            ipc::spawn_open_file(proxy.clone(), id, path);
                        }
                        ipc::DialogKind::Folder => {
                            ipc::spawn_open_folder(proxy.clone(), id, path);
                        }
                    },
                    None => ipc::send_cancelled(&proxy, id),
                }
            }
            Event::UserEvent(UserEvent::DropPaths(paths)) => {
                if paths.is_empty() {
                    return;
                }
                let list: Vec<String> = paths
                    .iter()
                    .map(|path| path.to_string_lossy().into_owned())
                    .collect();
                if let Ok(json) = serde_json::to_string(&list) {
                    let _ = webview.evaluate_script(&format!(
                        "window.__onDrop && window.__onDrop({json});"
                    ));
                }
            }
            _ => {}
        }
    });
}

/// 应用图标：Windows 用 exe 内嵌的 ico 资源（build.rs 写入，资源 ID 1），
/// 拿不到（或其他平台）时回退到内嵌的 32×32 RGBA。
#[cfg(windows)]
fn app_icon() -> Option<tao::window::Icon> {
    use tao::platform::windows::IconExtWindows;
    tao::window::Icon::from_resource(1, None).ok().or_else(rgba_icon)
}

#[cfg(not(windows))]
fn app_icon() -> Option<tao::window::Icon> {
    rgba_icon()
}

fn rgba_icon() -> Option<tao::window::Icon> {
    tao::window::Icon::from_rgba(icon::ICON_RGBA.to_vec(), icon::ICON_SIZE, icon::ICON_SIZE).ok()
}

/// 第一个命令行参数若指向已存在的文件 / 文件夹，就在启动时直接打开。
fn startup_path() -> Option<PathBuf> {
    let arg = std::env::args_os().nth(1)?;
    let path = PathBuf::from(arg);
    path.exists().then_some(path)
}

/// WebView2 的用户数据目录（避免程序安装在只读目录时无法创建缓存）。
fn webview_data_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let base = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("APPDATA").map(PathBuf::from))
            .unwrap_or_else(std::env::temp_dir);
        let dir = base.join("markdown-view").join("webview2");
        let _ = std::fs::create_dir_all(&dir);
        Some(dir)
    }
    #[cfg(not(windows))]
    {
        None
    }
}
