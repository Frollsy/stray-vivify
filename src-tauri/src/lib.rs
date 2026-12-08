//! R1：Tauri 骨架
//!
//! 目标不是把 Electron 主进程一次性搬过来，而是先把「壳」立起来并且能跑：
//!   - 单实例（第二次启动聚焦已有窗口）
//!   - 关闭握手（前端存盘完再真关，3 秒看门狗兜底）
//!   - 第一条命令 `get_conf` / `save_conf`（读写 charts/config.json）
//!   - 窗口三键（最小化/最大化/关闭）与最大化状态查询
//!
//! 数据目录与 Electron 版保持一致：`exe 同级目录`（见 data_root）。

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{Emitter, Manager, WindowEvent};

mod commands;
mod osz;
mod pack;
mod protocol;
mod vsb;

/// 前端调用 can_close 之后置真，CloseRequested 才会放行
pub(crate) static CLOSE_CONFIRMED: AtomicBool = AtomicBool::new(false);

/// 数据根目录：优先 exe 同级目录（与 Electron 的 dirname(app.getPath('module')) 对齐）
pub(crate) fn data_root(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            return dir.to_path_buf();
        }
    }
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        // 文件选择对话框（导入用；只在 Rust 侧调用，不需要给前端开权限）
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // 资源服务：贴图/音频/封面走 127.0.0.1 回环（见 protocol.rs 的说明）
            protocol::start_server(data_root(app.handle()));
            Ok(())
        })
        // WebView2 不拦截自定义 scheme，渲染层统一用 http://stray.localhost/...
        .register_asynchronous_uri_scheme_protocol("stray", |ctx, request, responder| {
            protocol::handle(ctx.app_handle(), request, responder);
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_conf,
            commands::save_conf,
            commands::window_min,
            commands::window_max,
            commands::window_max_state,
            commands::window_close,
            commands::can_close,
            commands::data_root_path,
            commands::get_charts_data,
            commands::open_song,
            commands::set_process_name,
            commands::backup_chart,
            commands::save_chart,
            commands::update_chart_data,
            commands::ask_file,
            commands::ask_song,
            commands::import_song,
            commands::detect_chart_pack,
            commands::import_zip,
            commands::import_vsp,
            commands::import_osz,
            commands::import_mcz,
            commands::ask_vsb,
            commands::read_vsb,
            commands::read_osz,
            commands::import_osz_pics,
            commands::close_osz,
            commands::export_svc,
            commands::export_zip,
            commands::write_file,
            commands::show_file,
            commands::remove_chart,
            commands::import_sprite,
            commands::import_background,
            commands::open_file_utf,
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if CLOSE_CONFIRMED.load(Ordering::SeqCst) {
                    return;
                }
                // 先拦下关闭，让前端存盘；前端存完调 can_close 再真正关闭
                api.prevent_close();
                let _ = window.emit("im-closing", ());

                let w = window.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(3000));
                    if !CLOSE_CONFIRMED.load(Ordering::SeqCst) {
                        // 看门狗：前端没响应也不能把窗口僵在那里
                        CLOSE_CONFIRMED.store(true, Ordering::SeqCst);
                        let _ = w.app_handle().exit(0);
                    }
                });
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
