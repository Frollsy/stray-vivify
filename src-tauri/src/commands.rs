//! R1 的命令面：配置读写 + 窗口控制 + 关闭握手
//!
//! 命名约定：Rust 侧用 snake_case，前端通道名沿用 Electron 时代的 kebab-case，
//! 由前端 `platform/tauri.ts` 做 `-` → `_` 的映射，调用点不用改。

use std::sync::atomic::Ordering;

use tauri::{AppHandle, Window};

use crate::{data_root, CLOSE_CONFIRMED};

/// 谱面文件名（与 Electron 版 chart-manager 一致）
const CHART_FILE: &str = "vs-chart.json";

#[derive(serde::Serialize)]
pub struct OpenSongResult {
    data: Option<String>,
    path: String,
}

/// 读 charts/config.json（不存在返回 None，前端按默认值走）
#[tauri::command]
pub fn get_conf(app: AppHandle) -> Option<String> {
    let p = data_root(&app).join("charts").join("config.json");
    std::fs::read_to_string(p).ok()
}

/// 写 charts/config.json（无 BOM 的 UTF-8；调用方负责 JSON 合法性）
#[tauri::command]
pub fn save_conf(app: AppHandle, data: String) -> Result<(), String> {
    let dir = data_root(&app).join("charts");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("config.json"), data).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn window_min(window: Window) {
    let _ = window.minimize();
}

#[tauri::command]
pub fn window_max(window: Window) {
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
    } else {
        let _ = window.maximize();
    }
}

#[tauri::command]
pub fn window_max_state(window: Window) -> bool {
    window.is_maximized().unwrap_or(false)
}

/// 前端点关闭按钮走这里（与 Electron 的 'window-close' 等价）
#[tauri::command]
pub fn window_close(window: Window) {
    let _ = window.close();
}

/// 前端存盘完成后回执，放行真正的关闭
#[tauri::command]
pub fn can_close(window: Window) {
    CLOSE_CONFIRMED.store(true, Ordering::SeqCst);
    let _ = window.close();
}

/// 调试用：确认 Rust 侧解析出的数据目录
#[tauri::command]
pub fn data_root_path(app: AppHandle) -> String {
    data_root(&app).to_string_lossy().to_string()
}

/// 谱面列表：直接读 charts/charts.json（与 Electron 版 chart_list() 同源）
#[tauri::command]
pub fn get_charts_data(app: AppHandle) -> serde_json::Value {
    let p = data_root(&app).join("charts").join("charts.json");
    match std::fs::read_to_string(p) {
        Ok(s) => serde_json::from_str(&s).unwrap_or(serde_json::Value::Array(vec![])),
        Err(_) => serde_json::Value::Array(vec![]),
    }
}

/// 打开谱面：返回 vs-chart.json 的文本 + 谱面目录
#[tauri::command]
pub fn open_song(app: AppHandle, id: String) -> Result<OpenSongResult, String> {
    let dir = data_root(&app).join("charts").join(&id);
    // 1.3.0 写 vs-chart.json；存量目录里是旧名 chart.json，两个都认
    let data = std::fs::read_to_string(dir.join(CHART_FILE))
        .or_else(|_| std::fs::read_to_string(dir.join("chart.json")))
        .ok();
    Ok(OpenSongResult {
        data,
        path: dir.to_string_lossy().to_string(),
    })
}

/// 旧格式转换后的备份（Electron 版落到 backup.json）
#[tauri::command]
pub fn backup_chart(app: AppHandle, id: String, data: String) -> Result<(), String> {
    let dir = data_root(&app).join("charts").join(&id);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("backup.json"), data).map_err(|e| e.to_string())
}

/// 保存谱面：写 `<id>/vs-chart.json`，格式与 Electron 的 JSON.stringify(…, null, 2) 一致
#[tauri::command]
pub fn save_chart(app: AppHandle, id: String, data: String) -> Result<(), String> {
    // 前端传的是 JSON 文本；先解析，避免把坏数据写进谱面文件
    let parsed: serde_json::Value = serde_json::from_str(&data).map_err(|e| e.to_string())?;
    let dir = data_root(&app).join("charts").join(&id);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let pretty = serde_json::to_string_pretty(&parsed).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(CHART_FILE), pretty).map_err(|e| e.to_string())
}

/// 更新谱面列表里的元数据（名字/曲师/bpm/难度名列表）
#[tauri::command]
pub fn update_chart_data(app: AppHandle, id: String, data: String) -> Result<(), String> {
    let path = data_root(&app).join("charts").join("charts.json");
    let text = std::fs::read_to_string(&path).unwrap_or_else(|_| String::from("[]"));
    let mut list: Vec<serde_json::Value> = serde_json::from_str(&text).unwrap_or_default();
    let parsed: serde_json::Value = serde_json::from_str(&data).map_err(|e| e.to_string())?;

    let song = &parsed["song"];
    let name = song["name"].as_str().unwrap_or("").to_string();
    let composer = song["composer"].as_str().unwrap_or("").to_string();
    // charts.json 里的 bpm 是字符串，song.bpm 可能是数字
    let bpm = match &song["bpm"] {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Number(n) => n.to_string(),
        _ => String::from("120"),
    };
    let diffs: Vec<String> = parsed["diffs"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();

    for item in list.iter_mut() {
        if item["id"].as_str() == Some(id.as_str()) {
            item["name"] = serde_json::json!(name);
            item["composer"] = serde_json::json!(composer);
            item["bpm"] = serde_json::json!(bpm);
            item["diffs"] = serde_json::json!(diffs);
        }
    }

    // 必须无 BOM 写入，否则前端 JSON.parse 会抛（1.3.0 的老坑）
    let out = serde_json::to_string_pretty(&list).map_err(|e| e.to_string())?;
    std::fs::write(&path, out).map_err(|e| e.to_string())
}

/// 设置窗口标题（Electron 版用来显示谱面名）
#[tauri::command]
pub fn set_process_name(window: Window, name: String) {
    let _ = window.set_title(&name);
}
