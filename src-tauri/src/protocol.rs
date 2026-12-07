//! `stray://` 协议（R2）
//!
//! 与 Electron 版 `src/main/stray.ts` 一一对应，但有两处平台差异：
//!   1. WebView2 不拦截自定义 scheme，必须用 `http://stray.localhost/...` 访问
//!      → 渲染层由 `platform.asset()` 统一改写，这里只认 path
//!   2. 支持 Range（206），给后续 `<audio>` 流式播放/拖动留路
//!
//! 路由：
//!   /__skin__/<file>       → <root>/skin/<file>
//!   /__song__/<id>?name=…  → <root>/charts/<id>/<匹配 name 的音频>
//!   /__sprite__/<id>       → <root>/charts/<id>/<匹配 "song" 的图片>
//!   /__bg__/<id>           → <root>/charts/<id>/<匹配 "bg" 的图片>
//!   /__hit__/              → <root>/skin/<匹配 "hit" 的音频>
//! 其余一律 404（OSZ/MCZ 预览图依赖进程内的解包状态，留到 R3）

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};

use tauri::http::{header, Request, Response, StatusCode};
use tauri::{AppHandle, UriSchemeResponder};

use crate::data_root;

const SKIN: &str = "/__skin__/";
const SONG: &str = "/__song__/";
const SPRITE: &str = "/__sprite__/";
const BG: &str = "/__bg__/";
const HIT: &str = "/__hit__/";

const AUDIO_EXT: [&str; 4] = ["mp3", "ogg", "m4a", "wav"];
const IMAGE_EXT: [&str; 4] = ["jpg", "png", "gif", "webp"];

/// 回环资源服务的端口。渲染层用 `http://127.0.0.1:37653/stray/...` 访问。
pub const PORT: u16 = 37653;

fn mime_of(p: &Path) -> &'static str {
    match p.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("css") => "text/css",
        Some("json") => "application/json",
        Some("mp3") => "audio/mpeg",
        Some("ogg") => "audio/ogg",
        Some("m4a") => "audio/mp4",
        Some("wav") => "audio/wav",
        _ => "application/octet-stream",
    }
}

/// 在目录里找「文件名包含 needle 且扩展名在 exts 内」的第一个条目
fn find_by_name(dir: &Path, needle: &str, exts: &[&str]) -> Option<PathBuf> {
    let entries = std::fs::read_dir(dir).ok()?;
    let needle = needle.to_ascii_lowercase();
    let mut fallback: Option<PathBuf> = None;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase());
        let Some(ext) = ext else { continue };
        if !exts.iter().any(|x| *x == ext) {
            continue;
        }
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if stem.contains(&needle) {
            return Some(path);
        }
        if fallback.is_none() {
            fallback = Some(path);
        }
    }
    fallback
}

fn query_param(query: Option<&str>, key: &str) -> Option<String> {
    let q = query?;
    for pair in q.split('&') {
        let mut it = pair.splitn(2, '=');
        let k = it.next()?;
        if k != key {
            continue;
        }
        let v = it.next().unwrap_or("");
        // 极简 percent-decode（够用于文件名）
        let mut out = String::with_capacity(v.len());
        let bytes = v.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'%' && i + 2 < bytes.len() {
                if let Ok(b) = u8::from_str_radix(&v[i + 1..i + 3], 16) {
                    out.push(b as char);
                    i += 3;
                    continue;
                }
            }
            out.push(bytes[i] as char);
            i += 1;
        }
        return Some(out);
    }
    None
}

/// 解析请求路径到真实文件；None = 404
fn resolve(root: &Path, path: &str, query: Option<&str>) -> Option<PathBuf> {
    if let Some(rest) = path.strip_prefix(SKIN) {
        let name = rest.trim_start_matches('/');
        if name.is_empty() || name.contains("..") || name.contains('/') {
            return None;
        }
        let p = root.join("skin").join(name);
        return p.is_file().then_some(p);
    }

    if let Some(id) = path.strip_prefix(SONG) {
        let id = id.trim_start_matches('/');
        if id.is_empty() || id.contains("..") || id.contains('/') {
            return None;
        }
        let dir = root.join("charts").join(id);
        let needle = query_param(query, "name").unwrap_or_else(|| "song".to_string());
        return find_by_name(&dir, &needle, &AUDIO_EXT)
            .or_else(|| find_by_name(&dir, "song", &AUDIO_EXT));
    }

    if let Some(id) = path.strip_prefix(SPRITE) {
        let id = id.trim_start_matches('/');
        if id.is_empty() || id.contains("..") || id.contains('/') {
            return None;
        }
        return find_by_name(&root.join("charts").join(id), "song", &IMAGE_EXT);
    }

    if let Some(id) = path.strip_prefix(BG) {
        let id = id.trim_start_matches('/');
        if id.is_empty() || id.contains("..") || id.contains('/') {
            return None;
        }
        return find_by_name(&root.join("charts").join(id), "bg", &IMAGE_EXT);
    }

    if path.starts_with(HIT) {
        return find_by_name(&root.join("skin"), "hit", &AUDIO_EXT);
    }

    None
}

fn not_found() -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn with_cors(builder: tauri::http::response::Builder) -> tauri::http::response::Builder {
    builder
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, OPTIONS")
        .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range")
        .header(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            "Content-Range, Content-Length, Accept-Ranges, Content-Type",
        )
}

fn build_response(path: &Path, range: Option<&str>) -> Response<Vec<u8>> {
    let Ok(bytes) = std::fs::read(path) else {
        return not_found();
    };
    let total = bytes.len() as u64;
    let mime = mime_of(path);

    // Range: bytes=start-end（end 可省；只支持单段）
    if let Some(spec) = range.and_then(|r| r.strip_prefix("bytes=")) {
        let spec = spec.split(',').next().unwrap_or("");
        let mut it = spec.splitn(2, '-');
        let start: u64 = it.next().unwrap_or("").trim().parse().unwrap_or(0);
        let end: u64 = it
            .next()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .unwrap_or(total.saturating_sub(1));

        if start < total {
            let end = end.min(total.saturating_sub(1));
            let slice = bytes[start as usize..=end as usize].to_vec();
            return with_cors(Response::builder())
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_TYPE, mime)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(
                    header::CONTENT_RANGE,
                    format!("bytes {}-{}/{}", start, end, total),
                )
                .header(header::CONTENT_LENGTH, slice.len())
                .header(header::CACHE_CONTROL, "no-store")
                .body(slice)
                .unwrap_or_else(|_| not_found());
        }
        return with_cors(Response::builder())
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, format!("bytes */{}", total))
            .body(Vec::new())
            .unwrap_or_else(|_| not_found());
    }

    with_cors(Response::builder())
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, total)
        .header(header::CACHE_CONTROL, "no-store")
        .body(bytes)
        .unwrap_or_else(|_| not_found())
}

pub fn handle(app: &AppHandle, request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    // CORS 预检：页面源是 http://tauri.localhost，资源在 http://stray.localhost
    if request.method() == tauri::http::Method::OPTIONS {
        let resp = with_cors(Response::builder())
            .status(StatusCode::NO_CONTENT)
            .body(Vec::new())
            .unwrap_or_else(|_| Response::new(Vec::new()));
        responder.respond(resp);
        return;
    }

    let root = data_root(app);
    let uri = request.uri().clone();
    let path = uri.path().to_string();
    let query = uri.query().map(|q| q.to_string());
    let range = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.to_string());

    // 大文件读取放到独立线程，避免卡住 webview 线程
    std::thread::spawn(move || {
        let response = match resolve(&root, &path, query.as_deref()) {
            Some(file) => build_response(&file, range.as_deref()),
            None => not_found(),
        };
        responder.respond(response);
    });
}

// ---------------------------------------------------------------------------
// 回环 HTTP 服务
//
// 保留自定义 scheme 的注册（别的机器上可能能用），但 Windows 上实测 WebView2 不会
// 拦截 `http://stray.localhost/*`（handler 零调用），所以实际走这个本地服务：
//   http://127.0.0.1:37653/__skin__/1.png
// 好处是 Range/CORS 完全可控，而且能用 curl 直接验证。
// ---------------------------------------------------------------------------

/// 启动资源服务（幂等，只绑一次）
pub fn start_server(root: PathBuf) {
    let listener = match TcpListener::bind(("127.0.0.1", PORT)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[asset] 绑定 127.0.0.1:{PORT} 失败：{e}（贴图/音频将不可用）");
            return;
        }
    };
    eprintln!("[asset] serving {root:?} on http://127.0.0.1:{PORT}");

    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let root = root.clone();
            std::thread::spawn(move || {
                let _ = serve_conn(stream, &root);
            });
        }
    });
}

fn serve_conn(mut stream: TcpStream, root: &Path) -> std::io::Result<()> {
    // 读请求头（一次请求一个连接，读完头即响应）
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() > 64 * 1024 {
            break;
        }
    }

    let text = String::from_utf8_lossy(&buf).to_string();
    let mut lines = text.lines();
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("GET").to_string();
    let target = parts.next().unwrap_or("/").to_string();

    let mut range: Option<String> = None;
    for line in lines {
        if line.is_empty() {
            break;
        }
        let lower = line.to_ascii_lowercase();
        if let Some(v) = lower.strip_prefix("range:") {
            let _ = v;
            if let Some((_, val)) = line.split_once(':') {
                range = Some(val.trim().to_string());
            }
        }
    }

    if method == "OPTIONS" {
        return write_head(&mut stream, 204, "No Content", &[], &[]);
    }

    // 拆 path / query
    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p.to_string(), Some(q.to_string())),
        None => (target.clone(), None),
    };
    let path = path.split('#').next().unwrap_or(&path).to_string();

    let Some(file) = resolve(root, &path, query.as_deref()) else {
        // osz 预览图：内容在内存里（当前打开的包），不走文件系统
        if let Some(ix) = path.strip_prefix("/__osz__/") {
            if let Ok(ix) = ix.trim_end_matches('/').parse::<usize>() {
                if let Some((name, data)) = crate::osz::image_bytes(ix) {
                    let mime = mime_of(Path::new(&name));
                    let extra = vec![
                        ("Content-Type".to_string(), mime.to_string()),
                        ("Cache-Control".to_string(), "no-store".to_string()),
                    ];
                    return write_body(&mut stream, 200, "OK", &extra, &data);
                }
            }
        }
        return write_head(&mut stream, 404, "Not Found", &[], &[]);
    };
    let Ok(bytes) = std::fs::read(&file) else {
        return write_head(&mut stream, 404, "Not Found", &[], &[]);
    };

    let total = bytes.len();
    let mime = mime_of(&file);
    let mut extra: Vec<(String, String)> = vec![
        ("Content-Type".into(), mime.into()),
        ("Accept-Ranges".into(), "bytes".into()),
        ("Cache-Control".into(), "no-store".into()),
    ];

    if let Some(spec) = range.as_deref().and_then(|r| r.strip_prefix("bytes=")) {
        let spec = spec.split(',').next().unwrap_or("");
        let mut it = spec.splitn(2, '-');
        let start: usize = it.next().unwrap_or("").trim().parse().unwrap_or(0);
        let end: usize = it
            .next()
            .and_then(|s| s.trim().parse::<usize>().ok())
            .unwrap_or(total.saturating_sub(1));
        if start < total {
            let end = end.min(total.saturating_sub(1));
            let body = &bytes[start..=end];
            extra.push((
                "Content-Range".into(),
                format!("bytes {}-{}/{}", start, end, total),
            ));
            return write_body(&mut stream, 206, "Partial Content", &extra, body);
        }
        return write_head(
            &mut stream,
            416,
            "Range Not Satisfiable",
            &[("Content-Range".to_string(), format!("bytes */{}", total))],
            &[],
        );
    }

    write_body(&mut stream, 200, "OK", &extra, &bytes)
}

const CORS: [(&str, &str); 5] = [
    ("Access-Control-Allow-Origin", "*"),
    ("Access-Control-Allow-Methods", "GET, OPTIONS"),
    ("Access-Control-Allow-Headers", "Range"),
    (
        "Access-Control-Expose-Headers",
        "Content-Range, Content-Length, Accept-Ranges, Content-Type",
    ),
    // WebView2/Chromium 的 Private Network Access：页面在 tauri.localhost（非环回），
    // 访问 127.0.0.1 会被当作「公网 → 私网」而需要显式放行
    ("Access-Control-Allow-Private-Network", "true"),
];

fn write_body(
    stream: &mut TcpStream,
    code: u16,
    reason: &str,
    headers: &[(String, String)],
    body: &[u8],
) -> std::io::Result<()> {
    let mut head = format!("HTTP/1.1 {code} {reason}\r\n");
    for (k, v) in CORS.iter() {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    for (k, v) in headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    head.push_str("Connection: close\r\n\r\n");
    stream.write_all(head.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

fn write_head(
    stream: &mut TcpStream,
    code: u16,
    reason: &str,
    headers: &[(String, String)],
    body: &[u8],
) -> std::io::Result<()> {
    write_body(stream, code, reason, headers, body)
}
