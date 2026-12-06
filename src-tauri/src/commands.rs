//! R1 的命令面：配置读写 + 窗口控制 + 关闭握手
//!
//! 命名约定：Rust 侧用 snake_case，前端通道名沿用 Electron 时代的 kebab-case，
//! 由前端 `platform/tauri.ts` 做 `-` → `_` 的映射，调用点不用改。

use std::sync::atomic::Ordering;

use tauri::{AppHandle, Window};

use crate::{data_root, CLOSE_CONFIRMED};
use tauri_plugin_dialog::DialogExt;

/// 谱面文件名（与 Electron 版 chart-manager 一致）
const CHART_FILE: &str = "vs-chart.json";

#[derive(serde::Serialize)]
pub struct OpenSongResult {
    data: Option<String>,
    path: String,
}

#[derive(serde::Serialize)]
pub struct AskResult {
    path: String,
    name: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ImportState {
    Success,
    Existed,
    Failed,
}

#[derive(serde::Serialize)]
pub struct ImportResult {
    state: ImportState,
    #[serde(skip_serializing_if = "Option::is_none")]
    folder: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    json: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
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

// ---------------------------------------------------------------------------
// 导入
// ---------------------------------------------------------------------------

fn charts_json_path(root: &std::path::Path) -> std::path::PathBuf {
    root.join("charts").join("charts.json")
}

fn read_charts_list(root: &std::path::Path) -> Vec<serde_json::Value> {
    std::fs::read_to_string(charts_json_path(root))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

/// 无 BOM 写回 charts.json
fn write_charts_list(root: &std::path::Path, list: &[serde_json::Value]) -> Result<(), String> {
    let out = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    std::fs::write(charts_json_path(root), out).map_err(|e| e.to_string())
}

/// 选音乐文件（对应 Electron 的 ask-song）
#[tauri::command]
pub fn ask_song(app: AppHandle) -> Option<AskResult> {
    let picked = app
        .dialog()
        .file()
        .add_filter("Music Files", &["mp3", "wav", "ogg", "m4a"])
        .blocking_pick_file()?;
    let path = picked.into_path().ok()?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    Some(AskResult {
        path: path.to_string_lossy().to_string(),
        name,
    })
}

/// 导入歌曲：建目录 / 拷音频 / 顺带迁移同目录的谱面 JSON，并登记到 charts.json
#[tauri::command]
pub fn import_song(app: AppHandle, id: String, path: String) -> ImportResult {
    let fail = |reason: String| ImportResult {
        state: ImportState::Failed,
        folder: None,
        json: None,
        reason: Some(reason),
    };

    if id.is_empty() || id.contains('/') || id.contains('\\') || id.contains("..") {
        return fail(format!("非法 id: {id}"));
    }

    let root = data_root(&app);
    let folder = root.join("charts").join(&id);
    if folder.exists() {
        return ImportResult {
            state: ImportState::Existed,
            folder: None,
            json: None,
            reason: None,
        };
    }

    let src = std::path::PathBuf::from(&path);
    let Some(ext) = src
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
    else {
        return fail(String::from("文件没有扩展名"));
    };

    if let Err(e) = std::fs::create_dir_all(&folder) {
        return fail(format!("建目录失败: {e}"));
    }
    let song = folder.join(format!("song{ext}"));
    if let Err(e) = std::fs::copy(&src, &song) {
        let _ = std::fs::remove_dir_all(&folder);
        return fail(format!("拷贝音频失败: {e}"));
    }

    // 同目录下有谱面 json 就一起带过来（Electron 版同时认这两种文件名）
    let parent = src.parent().unwrap_or(std::path::Path::new("."));
    let sibling = parent
        .join(CHART_FILE)
        .exists()
        .then(|| parent.join(CHART_FILE))
        .or_else(|| parent.join("chart.json").exists().then(|| parent.join("chart.json")));

    let stem = src
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();

    let (name, composer, bpm, diffs, json_path) = match sibling {
        Some(src_json) => {
            let dst_json = folder.join(CHART_FILE);
            if let Err(e) = std::fs::copy(&src_json, &dst_json) {
                let _ = std::fs::remove_dir_all(&folder);
                return fail(format!("拷贝谱面失败: {e}"));
            }
            let parsed: serde_json::Value = std::fs::read_to_string(&dst_json)
                .ok()
                .and_then(|t| serde_json::from_str(&t).ok())
                .unwrap_or(serde_json::Value::Null);

            let diffs: Vec<String> = parsed["diffs"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .map(|d| {
                            let d1 = d["meta"]["diff1"].as_str().unwrap_or("");
                            let d2 = d["meta"]["diff2"].as_str().unwrap_or("");
                            format!("{d1} {d2}").trim().to_string()
                        })
                        .collect()
                })
                .unwrap_or_default();
            let bpm = match &parsed["song"]["bpm"] {
                serde_json::Value::String(s) => s.clone(),
                serde_json::Value::Number(n) => n.to_string(),
                _ => String::from("unknown"),
            };
            (
                stem.clone(),
                parsed["song"]["composer"]
                    .as_str()
                    .unwrap_or("unknown")
                    .to_string(),
                bpm,
                diffs,
                Some(dst_json.to_string_lossy().to_string()),
            )
        }
        None => (
            stem,
            String::from("unknown"),
            String::from("unknown"),
            Vec::new(),
            None,
        ),
    };

    let mut list = read_charts_list(&root);
    if list.iter().any(|c| c["id"].as_str() == Some(id.as_str())) {
        return ImportResult {
            state: ImportState::Existed,
            folder: None,
            json: None,
            reason: None,
        };
    }
    list.push(serde_json::json!({
        "last_open": now_millis(),
        "id": id,
        "name": name,
        "composer": composer,
        "bpm": bpm,
        "ext": ext,
        "diffs": diffs,
    }));
    if let Err(e) = write_charts_list(&root, &list) {
        let _ = std::fs::remove_dir_all(&folder);
        return fail(format!("写 charts.json 失败: {e}"));
    }

    ImportResult {
        state: ImportState::Success,
        folder: Some(song.to_string_lossy().to_string()),
        json: json_path,
        reason: None,
    }
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// 压缩包格式的占位实现
//
// OSZ / MCZ / VSP / ZIP 需要 zip 解析与图片抽取，VSB 需要二进制解析，都还没搬过来。
// 这里先让前端拿到"明确的不支持提示"，而不是 "Command not found" 这种未捕获异常，
// 同时返回值取"UI 不会额外弹通用错误"的那一档，避免两条提示叠在一起。
// ---------------------------------------------------------------------------

fn toast(app: &AppHandle, msg: &str) {
    use tauri::Emitter;
    let _ = app.emit(
        "notify-normal",
        serde_json::json!({ "msg": msg, "dur": 4000 }),
    );
}

/// 让 .zip/.svc 走到 import_zip 分支（那里会给出明确提示）
#[tauri::command]
pub fn detect_chart_pack(_fp: String) -> &'static str {
    "svc"
}

#[tauri::command]
pub fn import_zip(app: AppHandle, _id: String, _fp: String) -> bool {
    toast(&app, "这个版本还不支持压缩包导入，后续补上");
    true
}

#[tauri::command]
pub fn import_vsp(app: AppHandle, _id: String, _fp: String) -> ImportResult {
    toast(&app, "这个版本还不支持 .vsp 导入，后续补上");
    ImportResult {
        state: ImportState::Success,
        folder: None,
        json: None,
        reason: None,
    }
}

#[tauri::command]
pub fn import_osz(app: AppHandle, _id: String, _fp: String) -> i64 {
    toast(&app, "这个版本还不支持 .osz 导入，后续补上");
    1
}

#[tauri::command]
pub fn import_mcz(app: AppHandle, _id: String, _fp: String) -> i64 {
    toast(&app, "这个版本还不支持 .mcz 导入，后续补上");
    1
}

/// VSB 解析还没搬过来，先当作用户取消了选择
#[tauri::command]
pub fn ask_vsb(_app: AppHandle) -> Option<AskResult> {
    None
}

/// 设置窗口标题（Electron 版用来显示谱面名）
#[tauri::command]
pub fn set_process_name(window: Window, name: String) {
    let _ = window.set_title(&name);
}
