//! osu! 谱面（.osz）解析与转换
//!
//! 语义与 Electron 版 `src/main/osz-reader.ts` 对齐：
//!   - mania（Mode 3）：按 CircleSize 分键数，x 坐标算列，type 第 7 位是长条
//!   - 其它模式：统一压成 1K，circle→普通音符、slider→长条（按长度估时长）、spinner→长条
//!   - timing：只取 uninherited 且 beatLength > 0 的点，bpm = 60000 / beatLength
//!
//! 有一处刻意保留原实现的行为：`uninherited` 判断为 `(v || 1) === 1`，
//! 也就是 parts[6] 写 0（继承点）时也会被当作 uninherited；原实现靠
//! `beatLength <= 0` 把它们过滤掉（继承点的 beatLength 是负的），结果一致。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{json, Value};

use crate::pack;

/// 当前正在被"预览/合并"的 osz（编辑器的导入向导要用，`/__osz__/` 也读它）
pub static CURRENT: Mutex<Option<PathBuf>> = Mutex::new(None);

pub fn clear_current() {
    if let Ok(mut c) = CURRENT.lock() {
        *c = None;
    }
}

#[derive(Default)]
struct TimingPoint {
    time: i64,
    beat_length: f64,
    meter: i64,
    uninherited: bool,
}

#[derive(Default)]
struct HitObject {
    x: i64,
    time: i64,
    kind: i64,
    params: String,
}

#[derive(Default)]
struct Osu {
    general: HashMap<String, String>,
    metadata: HashMap<String, String>,
    difficulty: HashMap<String, f64>,
    timing: Vec<TimingPoint>,
    hits: Vec<HitObject>,
    events: Vec<String>,
}

fn num(s: &str) -> f64 {
    s.trim().parse::<f64>().unwrap_or(0.0)
}

fn parse_osu(content: &str) -> Osu {
    let mut bm = Osu::default();
    let mut section = String::new();

    for raw in content.lines() {
        let line = raw.trim();
        if line.starts_with('[') && line.ends_with(']') {
            section = line[1..line.len() - 1].to_string();
            continue;
        }
        if line.is_empty() || line.starts_with("//") {
            continue;
        }

        match section.as_str() {
            "General" | "Metadata" | "Difficulty" => {
                if let Some((k, v)) = line.split_once(':') {
                    let key = k.trim().to_string();
                    let val = v.trim().to_string();
                    if section == "Difficulty" {
                        bm.difficulty.insert(key, num(&val));
                    } else if section == "General" {
                        bm.general.insert(key, val);
                    } else {
                        bm.metadata.insert(key, val);
                    }
                }
            }
            "TimingPoints" => {
                let p: Vec<&str> = line.split(',').collect();
                if p.len() < 2 {
                    continue;
                }
                let meter = p.get(2).and_then(|s| s.trim().parse::<i64>().ok()).unwrap_or(0);
                let sixth = p.get(6).and_then(|s| s.trim().parse::<i64>().ok()).unwrap_or(0);
                bm.timing.push(TimingPoint {
                    time: p[0].trim().parse::<i64>().unwrap_or(0),
                    beat_length: num(p[1]),
                    meter: if meter == 0 { 4 } else { meter },
                    uninherited: (if sixth == 0 { 1 } else { sixth }) == 1,
                });
            }
            "HitObjects" => {
                let p: Vec<&str> = line.split(',').collect();
                if p.len() < 5 {
                    continue;
                }
                bm.hits.push(HitObject {
                    x: p[0].trim().parse::<i64>().unwrap_or(0),
                    time: p[2].trim().parse::<i64>().unwrap_or(0),
                    kind: p[3].trim().parse::<i64>().unwrap_or(0),
                    params: p.get(5).map(|s| s.to_string()).unwrap_or_default(),
                });
            }
            "Events" => bm.events.push(line.to_string()),
            _ => {}
        }
    }
    bm
}

fn lane_of(x: i64, key_count: i64) -> i64 {
    let lane = (x * key_count) / 512;
    lane.clamp(0, key_count - 1)
}

fn end_time(params: &str) -> i64 {
    params
        .split(':')
        .next()
        .and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(0)
}

fn slider_duration(params: &str, bm: &Osu) -> i64 {
    let parts: Vec<&str> = params.split(',').collect();
    if parts.len() < 3 {
        return 100;
    }
    let slides = parts[1].trim().parse::<i64>().unwrap_or(1);
    let length = num(parts[2]);
    let mult = *bm.difficulty.get("SliderMultiplier").unwrap_or(&1.4);
    let beat = bm
        .timing
        .iter()
        .find(|t| t.uninherited)
        .map(|t| t.beat_length)
        .unwrap_or(500.0);
    (length / (mult * 100.0) * beat * slides as f64).round() as i64
}

fn convert(bm: &Osu, is_mania: bool) -> Value {
    let mut timing = Vec::new();
    for tp in &bm.timing {
        if !tp.uninherited || tp.beat_length <= 0.0 {
            continue;
        }
        timing.push(json!({
            "time": tp.time,
            "bpm": 60000.0 / tp.beat_length,
            "den": 4,
            "num": tp.meter,
        }));
    }
    timing.sort_by_key(|t| t["time"].as_i64().unwrap_or(0));

    let key_count = if is_mania {
        let cs = *bm.difficulty.get("CircleSize").unwrap_or(&4.0);
        if cs < 1.0 { 1 } else { cs as i64 }
    } else {
        1
    };

    let mut notes = Vec::new();
    if is_mania {
        for h in &bm.hits {
            let lane = lane_of(h.x, key_count);
            if h.kind & 128 != 0 {
                let len = end_time(&h.params) - h.time;
                notes.push(json!({ "time": h.time, "lane": lane, "width": 1, "len": len }));
            } else {
                notes.push(json!({ "time": h.time, "lane": lane, "width": 1, "snm": 0 }));
            }
        }
    } else {
        for h in &bm.hits {
            if h.kind & 1 != 0 {
                notes.push(json!({ "time": h.time, "lane": 0, "width": 1, "snm": 0 }));
            } else if h.kind & 2 != 0 {
                let len = slider_duration(&h.params, bm);
                notes.push(json!({ "time": h.time, "lane": 0, "width": 1, "len": len }));
            } else if h.kind & 8 != 0 {
                let len = end_time(&h.params) - h.time;
                notes.push(json!({ "time": h.time, "lane": 0, "width": 1, "len": len }));
            }
        }
    }
    notes.sort_by_key(|n| n["time"].as_i64().unwrap_or(0));

    let mut diff = json!({
        "notes": notes,
        "timing": timing,
        "meta": {
            "charter": bm.metadata.get("Creator").cloned().unwrap_or_default(),
            "diff1": bm.metadata.get("Version").cloned().unwrap_or_default(),
            "diff2": key_count.to_string(),
            "diff_name": bm.metadata.get("Version").cloned().unwrap_or_default(),
            "rating": 0,
        }
    });
    if !is_mania {
        diff["override"] = json!({ "max_lane": 1 });
    }
    diff
}

fn is_mania(bm: &Osu) -> bool {
    bm.general
        .get("Mode")
        .and_then(|m| m.trim().parse::<i64>().ok())
        .map(|m| m == 3)
        .unwrap_or(false)
}

fn bg_name(bm: &Osu) -> String {
    for e in &bm.events {
        if let Some(rest) = e.strip_prefix("0,0,") {
            let parts: Vec<&str> = rest.split(',').collect();
            if let Some(p) = parts.first() {
                return p.replace('"', "");
            }
        }
    }
    String::new()
}

fn song_info(bm: &Osu) -> Value {
    let avg = {
        let bpms: Vec<f64> = bm
            .timing
            .iter()
            .filter(|t| t.uninherited && t.beat_length > 0.0)
            .map(|t| 60000.0 / t.beat_length)
            .collect();
        if bpms.is_empty() {
            String::new()
        } else {
            format!("{}", (bpms.iter().sum::<f64>() / bpms.len() as f64).round() as i64)
        }
    };
    let get = |k: &str| bm.metadata.get(k).cloned();
    json!({
        "name": get("TitleUnicode").or_else(|| get("Title")).unwrap_or_else(|| "N/A".into()),
        "name_roman": get("Title").unwrap_or_else(|| "N/A".into()),
        "composer": get("ArtistUnicode").or_else(|| get("Artist")).unwrap_or_else(|| "N/A".into()),
        "composer_roman": get("Artist").unwrap_or_else(|| "N/A".into()),
        "bpm": avg,
        "source": get("Source").unwrap_or_else(|| "N/A".into()),
        "sprite": bg_name(bm),
        "ref": get("BeatmapSetID").unwrap_or_else(|| "N/A".into()),
    })
}

pub struct Parsed {
    pub diffs: Vec<Value>,
    pub song: Value,
    pub audio: Option<(String, Vec<u8>)>,
    pub images: Vec<(String, Vec<u8>)>,
}

/// 解出 osz 的全部内容（difficulty、歌曲信息、音频、图片）
pub fn parse(path: &Path) -> Result<Parsed, String> {
    let entries = pack::list(path)?;
    let mut diffs = Vec::new();
    let mut first: Option<Osu> = None;

    for e in &entries {
        if e.is_dir || !e.name.to_lowercase().ends_with(".osu") {
            continue;
        }
        let Some(raw) = pack::read(path, &e.name)? else {
            continue;
        };
        let text = String::from_utf8_lossy(&raw).to_string();
        let bm = parse_osu(&text);
        if first.is_none() {
            diffs.push(convert(&bm, is_mania(&bm)));
            first = Some(bm);
        } else {
            diffs.push(convert(&bm, is_mania(&bm)));
        }
    }

    let Some(first) = first else {
        return Err(String::from("压缩包里没有 .osu 文件"));
    };

    // 音频：优先用第一个 .osu 里 AudioFilename 指定的，找不到再退回任意音频
    let mut audio = None;
    if let Some(name) = first.general.get("AudioFilename") {
        let clean = name.trim().replace('\\', "/");
        if !clean.is_empty() {
            let base = clean.rsplit('/').next().unwrap_or(&clean).to_string();
            if let Some(data) = pack::read(path, &clean)? {
                audio = Some((ext_of(&clean), data));
            } else if let Some(data) = pack::read(path, &base)? {
                audio = Some((ext_of(&base), data));
            }
        }
    }
    if audio.is_none() {
        if let Some((name, data)) = pack::first_with_ext(path, &[".mp3", ".ogg", ".wav", ".m4a"])? {
            audio = Some((ext_of(&name), data));
        }
    }

    Ok(Parsed {
        diffs,
        song: song_info(&first),
        audio,
        images: pack::images(path)?,
    })
}

fn ext_of(name: &str) -> String {
    Path::new(name)
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
        .unwrap_or_default()
}

/// 预览用：难度列表 + 歌曲信息 + 图片数量（不返回图片内容）
pub fn preview(path: &Path) -> Option<Value> {
    let parsed = parse(path).ok()?;
    *CURRENT.lock().ok()? = Some(path.to_path_buf());
    Some(json!({
        "diff": parsed.diffs,
        "song": parsed.song,
        "pix": parsed.images.len(),
    }))
}

/// `/__osz__/<ix>`：当前包里第 ix 张图片
pub fn image_bytes(ix: usize) -> Option<(String, Vec<u8>)> {
    let path = CURRENT.lock().ok()?.clone()?;
    let imgs = pack::images(&path).ok()?;
    imgs.get(ix).cloned()
}
