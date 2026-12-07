//! zip 包读取（osz / svc 共用）
//!
//! 只做三件事：列条目、按名取内容、整体解包到目录。
//! 文件名编码是坑点：osu 的 .osz 里常见 GBK，也有 cp437；这里先试 UTF-8，再试 GBK，
//! 最后退回有损解码——匹配音频/图片时用「扩展名 + 小写比较」兜底，不依赖名字完全一致。

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

use encoding_rs::GBK;

pub struct Entry {
    pub name: String,
    pub is_dir: bool,
}

fn decode_name(raw: &[u8], utf8_hint: bool) -> String {
    if let Ok(s) = std::str::from_utf8(raw) {
        // 有些包标了 UTF-8 标志但其实写的是 GBK，判断一下有没有替换字符
        if utf8_hint || !s.contains('\u{FFFD}') {
            return s.to_string();
        }
    }
    let (cow, _, had_errors) = GBK.decode(raw);
    if !had_errors {
        return cow.into_owned();
    }
    String::from_utf8_lossy(raw).into_owned()
}

fn open(path: &Path) -> Result<zip::ZipArchive<File>, String> {
    let f = File::open(path).map_err(|e| format!("打开压缩包失败: {e}"))?;
    zip::ZipArchive::new(f).map_err(|e| format!("解析压缩包失败: {e}"))
}

/// 列出所有条目（名字已解码）
pub fn list(path: &Path) -> Result<Vec<Entry>, String> {
    let mut zip = open(path)?;
    let mut out = Vec::with_capacity(zip.len());
    for i in 0..zip.len() {
        let f = match zip.by_index_raw(i) {
            Ok(f) => f,
            Err(_) => continue,
        };
        let raw = f.name_raw().to_vec();
        let utf8_hint = true;
        drop(f);
        out.push(Entry {
            name: decode_name(&raw, utf8_hint),
            is_dir: false,
        });
    }
    // 目录标记要单独取（by_index_raw 不给 is_dir 的可靠结果）
    for (i, e) in out.iter_mut().enumerate() {
        if let Ok(f) = zip.by_index_raw(i) {
            e.is_dir = f.is_dir();
        }
    }
    Ok(out)
}

/// 取单个条目内容（按解码后的名字精确匹配，大小写不敏感）
pub fn read(path: &Path, wanted: &str) -> Result<Option<Vec<u8>>, String> {
    let mut zip = open(path)?;
    let target = wanted.replace('\\', "/").to_lowercase();
    for i in 0..zip.len() {
        let mut f = match zip.by_index(i) {
            Ok(f) => f,
            Err(_) => continue,
        };
        if f.is_dir() {
            continue;
        }
        let name = f.name().replace('\\', "/").to_lowercase();
        if name != target {
            continue;
        }
        let mut buf = Vec::new();
        f.read_to_end(&mut buf)
            .map_err(|e| format!("读取条目失败: {e}"))?;
        return Ok(Some(buf));
    }
    Ok(None)
}

/// 安全解包：拒绝绝对路径与 `..`
pub fn extract_all(path: &Path, dest: &Path) -> Result<Vec<String>, String> {
    std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    let mut zip = open(path)?;
    let mut written = Vec::new();
    for i in 0..zip.len() {
        let mut f = match zip.by_index(i) {
            Ok(f) => f,
            Err(_) => continue,
        };
        let name = f.name().replace('\\', "/");
        if name.is_empty() || name.contains("..") || name.starts_with('/') {
            continue;
        }
        let out_path: PathBuf = dest.join(&name);
        if f.is_dir() {
            let _ = std::fs::create_dir_all(&out_path);
            continue;
        }
        if let Some(parent) = out_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let mut buf = Vec::new();
        if f.read_to_end(&mut buf).is_err() {
            continue;
        }
        if std::fs::write(&out_path, &buf).is_ok() {
            written.push(name);
        }
    }
    Ok(written)
}

/// 按扩展名找第一个条目（返回名字 + 内容）
pub fn first_with_ext(path: &Path, exts: &[&str]) -> Result<Option<(String, Vec<u8>)>, String> {
    let mut zip = open(path)?;
    for i in 0..zip.len() {
        let mut f = match zip.by_index(i) {
            Ok(f) => f,
            Err(_) => continue,
        };
        if f.is_dir() {
            continue;
        }
        let name = f.name().replace('\\', "/");
        let lower = name.to_lowercase();
        if !exts.iter().any(|e| lower.ends_with(e)) {
            continue;
        }
        let mut buf = Vec::new();
        f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        return Ok(Some((name, buf)));
    }
    Ok(None)
}

/// 取所有图片条目（名字 + 内容），按包内顺序
pub fn images(path: &Path) -> Result<Vec<(String, Vec<u8>)>, String> {
    let mut zip = open(path)?;
    let mut out = Vec::new();
    for i in 0..zip.len() {
        let mut f = match zip.by_index(i) {
            Ok(f) => f,
            Err(_) => continue,
        };
        if f.is_dir() {
            continue;
        }
        let name = f.name().replace('\\', "/");
        let lower = name.to_lowercase();
        if ![".jpg", ".jpeg", ".png", ".gif", ".bmp"]
            .iter()
            .any(|e| lower.ends_with(e))
        {
            continue;
        }
        let mut buf = Vec::new();
        if f.read_to_end(&mut buf).is_ok() {
            out.push((name, buf));
        }
    }
    Ok(out)
}

pub fn has_entry_named(path: &Path, names: &[&str]) -> bool {
    let Ok(entries) = list(path) else {
        return false;
    };
    entries
        .iter()
        .any(|e| names.iter().any(|n| e.name.eq_ignore_ascii_case(n)))
}

pub fn has_ext(path: &Path, ext: &str) -> bool {
    let Ok(entries) = list(path) else {
        return false;
    };
    entries
        .iter()
        .any(|e| !e.is_dir && e.name.to_lowercase().ends_with(ext))
}
