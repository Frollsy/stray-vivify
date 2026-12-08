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

/// 导出时附带的 .vsc（游戏可读格式），由渲染层用 Chart_diff.to_vsc 生成
#[derive(serde::Deserialize)]
pub struct VscFile {
    name: String,
    text: String,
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
///
/// 必须 async：Tauri 的同步命令跑在主线程上，而 `blocking_pick_file` 会阻塞到用户选完，
/// 两者一叠就把主线程（连带 webview）锁死——表现就是"点导入没反应"。
/// 所以统一丢到阻塞线程池里跑。
#[tauri::command]
pub async fn ask_song(app: AppHandle) -> Option<AskResult> {
    tauri::async_runtime::spawn_blocking(move || {
        pick_file(&app, "Music Files", &["mp3", "wav", "ogg", "m4a"])
    })
    .await
    .ok()
    .flatten()
}

fn pick_file(app: &AppHandle, name: &str, extensions: &[&str]) -> Option<AskResult> {
    let picked = app
        .dialog()
        .file()
        .add_filter(name, extensions)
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

/// Electron 的 ask-file 约定：第一个元素是过滤器名称，其余是扩展名。
#[tauri::command]
pub async fn ask_file(app: AppHandle, file: Vec<String>) -> Option<String> {
    let (name, extensions) = file.split_first()?;
    let name = name.clone();
    let extensions: Vec<String> = extensions.to_vec();
    tauri::async_runtime::spawn_blocking(move || {
        let refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
        pick_file(&app, &name, &refs).map(|picked| picked.path)
    })
    .await
    .ok()
    .flatten()
}

/// 导入歌曲：建目录 / 拷音频 / 顺带迁移同目录的谱面 JSON，并登记到 charts.json
/// 导入歌曲（世界阻塞操作丢到阻塞线程池，避免卡住主线程/界面）
#[tauri::command]
pub async fn import_song(app: AppHandle, id: String, path: String) -> ImportResult {
    tauri::async_runtime::spawn_blocking(move || import_song_inner(app, id, path))
        .await
        .unwrap_or(ImportResult { state: ImportState::Failed, folder: None, json: None, reason: Some(String::from("导入线程异常")) })
}
fn import_song_inner(app: AppHandle, id: String, path: String) -> ImportResult {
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
// 压缩包导入
// ---------------------------------------------------------------------------

fn toast(app: &AppHandle, msg: &str) {
    use tauri::Emitter;
    let _ = app.emit(
        "notify-normal",
        serde_json::json!({ "msg": msg, "dur": 4000 }),
    );
}

/// 判断一个压缩包是 svc（带 chart.json 的 zip）还是 osz（带 .osu 的包）
#[tauri::command]
pub fn detect_chart_pack(fp: String) -> &'static str {
    let p = std::path::Path::new(&fp);
    if !p.is_file() {
        return "invalid";
    }
    if crate::pack::has_entry_named(p, &["chart.json", "vs-chart.json"]) {
        return "svc";
    }
    if crate::pack::has_ext(p, ".osu") {
        return "osz";
    }
    "invalid"
}

fn ext_of(name: &str) -> String {
    std::path::Path::new(name)
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
        .unwrap_or_default()
}

fn register_chart(
    root: &std::path::Path,
    id: &str,
    name: &str,
    composer: &str,
    bpm: &str,
    ext: &str,
    diffs: Vec<String>,
) -> Result<(), String> {
    let mut list = read_charts_list(root);
    if list.iter().any(|c| c["id"].as_str() == Some(id)) {
        return Ok(());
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
    write_charts_list(root, &list)
}

/// svc / zip：包里带 chart.json 的谱面包，整体解包即可
#[tauri::command]
pub async fn import_zip(app: AppHandle, id: String, fp: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || import_zip_inner(app, id, fp))
        .await
        .unwrap_or(false)
}
fn import_zip_inner(app: AppHandle, id: String, fp: String) -> bool {
    if id.is_empty() || id.contains('/') || id.contains('\\') || id.contains("..") {
        return false;
    }
    let src = std::path::Path::new(&fp);
    if !src.is_file() {
        return false;
    }
    let Some((song_name, _)) = crate::pack::first_with_ext(src, &[".mp3", ".wav", ".ogg", ".m4a"])
        .ok()
        .flatten()
    else {
        return false;
    };
    let chart_raw = crate::pack::read(src, "vs-chart.json")
        .ok()
        .flatten()
        .or_else(|| crate::pack::read(src, "chart.json").ok().flatten());
    let Some(chart_raw) = chart_raw else {
        return false;
    };
    let Ok(chart) = serde_json::from_slice::<serde_json::Value>(&chart_raw) else {
        return false;
    };

    let root = data_root(&app);
    let folder = root.join("charts").join(&id);
    if folder.exists() {
        return false;
    }
    if crate::pack::extract_all(src, &folder).is_err() {
        let _ = std::fs::remove_dir_all(&folder);
        return false;
    }
    // Electron 的 rename()：chart.json → vs-chart.json
    let legacy = folder.join("chart.json");
    if legacy.exists() {
        let _ = std::fs::rename(&legacy, folder.join(CHART_FILE));
    }

    let version_ok = chart["version"].as_i64().map(|v| v != 0).unwrap_or(false);
    let (name, composer, bpm, diffs) = if version_ok {
        let diffs = chart["diffs"]
            .as_array()
            .map(|a| {
                a.iter()
                    .map(|d| {
                        format!(
                            "{} {}",
                            d["meta"]["diff1"].as_str().unwrap_or(""),
                            d["meta"]["diff2"].as_str().unwrap_or("")
                        )
                        .trim()
                        .to_string()
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let bpm = match &chart["song"]["bpm"] {
            serde_json::Value::String(s) => s.clone(),
            serde_json::Value::Number(n) => n.to_string(),
            _ => String::from("unknown"),
        };
        (
            chart["song"]["name"].as_str().unwrap_or("unknown").to_string(),
            chart["song"]["composer"].as_str().unwrap_or("unknown").to_string(),
            bpm,
            diffs,
        )
    } else {
        let stem = std::path::Path::new(&song_name)
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        (stem, String::from("unknown"), String::from("unknown"), Vec::new())
    };

    if register_chart(&root, &id, &name, &composer, &bpm, &ext_of(&song_name), diffs).is_err() {
        let _ = std::fs::remove_dir_all(&folder);
        return false;
    }
    true
}

/// osz：解析全部 .osu 并生成 vs-chart.json
#[tauri::command]
pub async fn import_osz(app: AppHandle, id: String, fp: String) -> i64 {
    tauri::async_runtime::spawn_blocking(move || import_osz_inner(app, id, fp))
        .await
        .unwrap_or(0)
}
fn import_osz_inner(app: AppHandle, id: String, fp: String) -> i64 {
    if id.is_empty() || id.contains('/') || id.contains('\\') || id.contains("..") {
        return 0;
    }
    let src = std::path::Path::new(&fp);
    let Ok(parsed) = crate::osz::parse(src) else {
        toast(&app, "这个 osz 解析失败（没有 .osu 或压缩包损坏）");
        return 0;
    };
    let Some((audio_ext, audio)) = parsed.audio.clone() else {
        toast(&app, "这个 osz 里没有音频文件");
        return 0;
    };

    let root = data_root(&app);
    let folder = root.join("charts").join(&id);
    if folder.exists() {
        return 0;
    }
    if std::fs::create_dir_all(&folder).is_err() {
        return 0;
    }
    if std::fs::write(folder.join(format!("song{audio_ext}")), &audio).is_err() {
        let _ = std::fs::remove_dir_all(&folder);
        return 0;
    }
    if let Some((iname, idata)) = parsed.images.first() {
        let _ = std::fs::write(folder.join(format!("song{}", ext_of(iname))), idata);
    }

    let diffs_meta: Vec<String> = parsed
        .diffs
        .iter()
        .map(|d| {
            format!(
                "{} {}",
                d["meta"]["diff1"].as_str().unwrap_or(""),
                d["meta"]["diff2"].as_str().unwrap_or("")
            )
            .trim()
            .to_string()
        })
        .collect();

    let chart = serde_json::json!({
        "diffs": parsed.diffs,
        "song": parsed.song,
        "version": -1,
    });
    let Ok(text) = serde_json::to_string_pretty(&chart) else {
        let _ = std::fs::remove_dir_all(&folder);
        return 0;
    };
    if std::fs::write(folder.join(CHART_FILE), text).is_err() {
        let _ = std::fs::remove_dir_all(&folder);
        return 0;
    }

    let name = parsed.song["name"].as_str().unwrap_or("unknown").to_string();
    let composer = parsed.song["composer"].as_str().unwrap_or("unknown").to_string();
    let bpm = parsed.song["bpm"].as_str().unwrap_or("unknown").to_string();
    if register_chart(&root, &id, &name, &composer, &bpm, &audio_ext, diffs_meta).is_err() {
        let _ = std::fs::remove_dir_all(&folder);
        return 0;
    }
    1
}

/// 编辑器内的 osz 预览（导入向导）
#[tauri::command]
pub fn read_osz(fp: String) -> Option<serde_json::Value> {
    crate::osz::preview(std::path::Path::new(&fp))
}

/// 向导里"我要这个背景"：把当前 osz 的第 ix 张图存成 song<ext>
#[tauri::command]
pub fn import_osz_pics(app: AppHandle, id: String, ix: i64) -> bool {
    let Some((name, data)) = crate::osz::image_bytes(ix.max(0) as usize) else {
        return false;
    };
    let dir = data_root(&app).join("charts").join(&id);
    if std::fs::create_dir_all(&dir).is_err() {
        return false;
    }
    std::fs::write(dir.join(format!("song{}", ext_of(&name))), data).is_ok()
}

#[tauri::command]
pub fn close_osz() {
    crate::osz::clear_current();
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
pub fn import_mcz(app: AppHandle, _id: String, _fp: String) -> i64 {
    toast(&app, "这个版本还不支持 .mcz 导入，后续补上");
    1
}

#[tauri::command]
pub async fn ask_vsb(app: AppHandle) -> Option<AskResult> {
    tauri::async_runtime::spawn_blocking(move || pick_file(&app, "VSB", &["vsb"]))
        .await
        .ok()
        .flatten()
}

#[tauri::command]
pub async fn read_vsb(fp: String) -> Result<crate::vsb::ChartData, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = std::fs::read(fp).map_err(|e| format!("无法打开文件：{e}"))?;
        crate::vsb::parse(&bytes).map_err(str::to_owned)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 设置窗口标题（Electron 版用来显示谱面名）
#[tauri::command]
pub fn set_process_name(window: Window, name: String) {
    let _ = window.set_title(&name);
}

/// 读文本文件（.vsc 导入用；对应 Electron 的 open-file-utf）
#[tauri::command]
pub async fn open_file_utf(path: String) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || std::fs::read_to_string(path).ok())
        .await
        .ok()
        .flatten()
}

// ---------------------------------------------------------------------------
// 导出 / 删除 / 图片导入
// ---------------------------------------------------------------------------

fn safe_component(name: &str) -> bool {
    !name.is_empty() && !name.contains('/') && !name.contains('\\') && !name.contains("..")
}

fn chart_folder(app: &AppHandle, id: &str) -> Option<std::path::PathBuf> {
    if !safe_component(id) {
        return None;
    }
    Some(data_root(app).join("charts").join(id))
}

fn find_image(folder: &std::path::Path, stem: &str) -> Option<std::path::PathBuf> {
    for e in std::fs::read_dir(folder).ok()?.flatten() {
        let p = e.path();
        if !p.is_file() {
            continue;
        }
        let name = p.file_name()?.to_string_lossy().to_lowercase();
        let ext = p
            .extension()
            .map(|x| x.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if name.starts_with(stem) && ["png", "jpg", "jpeg", "gif", "webp"].contains(&ext.as_str()) {
            return Some(p);
        }
    }
    None
}

fn find_audio(folder: &std::path::Path) -> Option<std::path::PathBuf> {
    for e in std::fs::read_dir(folder).ok()?.flatten() {
        let p = e.path();
        let ext = p
            .extension()
            .map(|x| x.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if p.is_file() && ["mp3", "ogg", "wav", "m4a"].contains(&ext.as_str()) {
            return Some(p);
        }
    }
    None
}

/// 打包：音频 + vs-chart.json + 封面 + 附带的 .vsc（游戏可读格式）
fn export_pack(
    app: &AppHandle,
    id: &str,
    ext: &str,
    vsc: Option<Vec<VscFile>>,
) -> Result<String, String> {
    let folder = chart_folder(app, id).ok_or_else(|| String::from("非法 id"))?;
    if !folder.is_dir() {
        return Err(format!("找不到谱面目录: {}", folder.display()));
    }
    let audio = find_audio(&folder).ok_or_else(|| String::from("谱面目录里没有音频"))?;
    // 1.3.0 写 vs-chart.json；存量目录里是旧名 chart.json，两个都认
    let chart_json = if folder.join(CHART_FILE).is_file() {
        folder.join(CHART_FILE)
    } else if folder.join("chart.json").is_file() {
        folder.join("chart.json")
    } else {
        return Err(String::from("谱面目录里没有 vs-chart.json / chart.json"));
    };

    let out = data_root(app).join("charts").join(format!("{id}{ext}"));
    let file = std::fs::File::create(&out).map_err(|e| format!("创建失败: {e}"))?;
    let mut zw = zip::ZipWriter::new(file);
    let opts =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

    let mut add = |name: String, bytes: Vec<u8>| -> Result<(), String> {
        zw.start_file(name, opts).map_err(|e| e.to_string())?;
        std::io::Write::write_all(&mut zw, &bytes).map_err(|e| e.to_string())
    };

    add(
        audio.file_name().unwrap().to_string_lossy().to_string(),
        std::fs::read(&audio).map_err(|e| e.to_string())?,
    )?;
    add(
        chart_json
            .file_name()
            .unwrap()
            .to_string_lossy()
            .to_string(),
        std::fs::read(&chart_json).map_err(|e| e.to_string())?,
    )?;
    if let Some(img) = find_image(&folder, "song") {
        let name = img.file_name().unwrap().to_string_lossy().to_string();
        add(name, std::fs::read(&img).map_err(|e| e.to_string())?)?;
    }
    if let Some(list) = vsc {
        for f in list {
            if !safe_component(&f.name) {
                continue;
            }
            add(format!("{}.vsc", f.name), f.text.into_bytes())?;
        }
    }
    zw.finish().map_err(|e| e.to_string())?;

    Ok(out.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn export_svc(app: AppHandle, id: String, vsc: Option<Vec<VscFile>>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || export_svc_inner(app, id, vsc))
        .await
        .unwrap_or_else(|e| Err(format!("导出线程异常: {e}")))
}
fn export_svc_inner(app: AppHandle, id: String, vsc: Option<Vec<VscFile>>) -> Result<String, String> {
    export_pack(&app, &id, ".svc", vsc)
}

#[tauri::command]
pub async fn export_zip(app: AppHandle, id: String, vsc: Option<Vec<VscFile>>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || export_zip_inner(app, id, vsc))
        .await
        .unwrap_or_else(|e| Err(format!("导出线程异常: {e}")))
}
fn export_zip_inner(app: AppHandle, id: String, vsc: Option<Vec<VscFile>>) -> Result<String, String> {
    export_pack(&app, &id, ".zip", vsc)
}

/// 往谱面目录写文本文件（"导出为 vsc" 按钮）
#[tauri::command]
pub fn write_file(app: AppHandle, id: String, fname: String, data: String) -> Result<(), String> {
    if !safe_component(&fname) {
        return Err(format!("非法文件名: {fname}"));
    }
    let folder = chart_folder(&app, &id).ok_or_else(|| String::from("非法 id"))?;
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    std::fs::write(folder.join(fname), data).map_err(|e| e.to_string())
}

/// 在文件管理器里定位文件（替代 Electron 的 shell.showItemInFolder）
#[tauri::command]
pub fn show_file(app: AppHandle, id: String, fname: String) -> Result<(), String> {
    let folder = chart_folder(&app, &id).ok_or_else(|| String::from("非法 id"))?;
    let target = folder.join(&fname);
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(format!("/select,{}", target.display()))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&target)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&folder)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 删除谱面：目录 + charts.json 条目
#[tauri::command]
pub async fn remove_chart(app: AppHandle, id: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || remove_chart_inner(app, id))
        .await
        .unwrap_or_else(|e| Err(format!("删除线程异常: {e}")))
}
fn remove_chart_inner(app: AppHandle, id: String) -> Result<bool, String> {
    let root = data_root(&app);
    let folder = chart_folder(&app, &id).ok_or_else(|| String::from("非法 id"))?;
    let mut list = read_charts_list(&root);
    let before = list.len();
    list.retain(|c| c["id"].as_str() != Some(id.as_str()));
    if folder.exists() {
        std::fs::remove_dir_all(&folder).map_err(|e| format!("删除目录失败: {e}"))?;
    }
    if list.len() != before {
        write_charts_list(&root, &list)?;
    }
    Ok(true)
}

/// 导入封面：走已有的文件路径（Electron 的 import-sprite）
#[tauri::command]
pub fn import_sprite(app: AppHandle, id: String, fp: String) -> Result<bool, String> {
    let folder = chart_folder(&app, &id).ok_or_else(|| String::from("非法 id"))?;
    let src = std::path::PathBuf::from(&fp);
    let ext = src
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
        .ok_or_else(|| String::from("文件没有扩展名"))?;
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    std::fs::copy(&src, folder.join(format!("song{ext}"))).map_err(|e| e.to_string())?;
    Ok(true)
}

/// 导入背景图：弹对话框选图，存成 bg<ext>
#[tauri::command]
pub async fn import_background(app: AppHandle, id: String) -> Result<bool, String> {
    let folder = chart_folder(&app, &id).ok_or_else(|| String::from("非法 id"))?;
    let picker = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        picker
            .dialog()
            .file()
            .add_filter("pictures", &["png", "jpg", "gif", "jpeg"])
            .blocking_pick_file()
    })
    .await
    .ok()
    .flatten();
    let Some(picked) = picked else {
        return Ok(false);
    };
    let src = picked.into_path().map_err(|e| e.to_string())?;
    let ext = src
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
        .ok_or_else(|| String::from("文件没有扩展名"))?;
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    std::fs::copy(&src, folder.join(format!("bg{ext}"))).map_err(|e| e.to_string())?;
    Ok(true)
}
