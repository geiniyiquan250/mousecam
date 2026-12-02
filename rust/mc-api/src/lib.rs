//! Command layer shared by the Tauri shell and the local HTTP demo server.
//! Both transports expose the same six operations, so the front-end is
//! transport-agnostic.

use base64::Engine as _;
use mc_engine::clip::{find_ffmpeg, load_clip, settings_from_meta};
use mc_engine::cursor::{arrow_sprite, draw as draw_cursor};
use mc_engine::edit::parse_edit;
use mc_engine::ffmpeg::FrameReader;
use mc_engine::render::{bake_path, frame_src_rect};
use mc_engine::resample::Resampler;
use mc_engine::Settings;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

#[derive(Serialize, Clone)]
pub struct ClipDto {
    pub dir: String,
    pub name: String,
    pub pointer_in_master: bool,
    pub fps: i32,
    pub frames: i32,
    pub duration: f64,
    pub mon_x: i32,
    pub mon_y: i32,
    pub mon_w: i32,
    pub mon_h: i32,
}

#[derive(Serialize)]
pub struct BakeDto {
    pub frames: i32,
    pub fps: i32,
    pub duration: f64,
    pub mon: [i32; 4],
    pub path: Vec<[f32; 4]>,
    pub ticks: Vec<u32>,
}

/// Where recordings are written. Order:
///   1. `MC_CAPTURES` (developer override)
///   2. the folder chosen in the settings dialog
///   3. the user's Videos library
///   4. `%LOCALAPPDATA%\MouseCam\captures` if the above is not writable
pub fn captures_root() -> PathBuf {
    let mut g = captures_root_cache().lock().unwrap();
    if let Some(p) = g.as_ref() {
        return p.clone();
    }
    let resolved = resolve_captures_root();
    *g = Some(resolved.clone());
    resolved
}

static CAPTURES_ROOT: std::sync::OnceLock<std::sync::Mutex<Option<PathBuf>>> = std::sync::OnceLock::new();

fn captures_root_cache() -> &'static std::sync::Mutex<Option<PathBuf>> {
    CAPTURES_ROOT.get_or_init(|| std::sync::Mutex::new(None))
}

fn invalidate_captures_root() {
    if let Some(m) = CAPTURES_ROOT.get() {
        *m.lock().unwrap() = None;
    }
}

/// Picks the first folder that can actually hold a recording.
///
/// The configured path is only a preference: on a machine where security software
/// blocks an unsigned executable from creating folders outside its own, every
/// write under the user profile fails with "access denied" and the recorder would
/// otherwise refuse to start with no way forward.
fn resolve_captures_root() -> PathBuf {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = settings().captures_dir.filter(|d| !d.trim().is_empty()) {
        candidates.push(PathBuf::from(dir));
    }
    candidates.push(default_captures_dir());
    candidates.push(local_app_dir().join("captures"));
    candidates.push(std::env::temp_dir().join("MouseCam").join("captures"));
    if let Ok(exe) = std::env::current_exe() {
        if let Some(d) = exe.parent() {
            candidates.push(d.join("captures"));
        }
    }

    let first = candidates.first().cloned();
    for c in &candidates {
        if std::fs::create_dir_all(c).is_ok() && writable(c) {
            if Some(c) != first.as_ref() {
                mc_engine::mc_warn!(
                    "captures",
                    "{} is not writable, using {} instead",
                    first.map(|p| p.display().to_string()).unwrap_or_default(),
                    c.display()
                );
            }
            return c.clone();
        }
    }
    mc_engine::mc_error!("captures", "no writable capture folder among {} candidates", candidates.len());
    candidates
        .into_iter()
        .next()
        .unwrap_or_else(|| PathBuf::from("captures"))
}

fn default_captures_dir() -> PathBuf {
    if let Ok(d) = std::env::var("MC_CAPTURES") {
        if !d.trim().is_empty() {
            return PathBuf::from(d);
        }
    }
    match videos_dir() {
        Some(v) => v.join("MouseCam"),
        None => local_app_dir().join("captures"),
    }
}

fn writable(dir: &std::path::Path) -> bool {
    let probe = dir.join(".mc_write_test");
    match std::fs::write(&probe, b"x") {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn local_app_dir() -> PathBuf {
    for k in ["LOCALAPPDATA", "USERPROFILE"] {
        if let Ok(v) = std::env::var(k) {
            if !v.trim().is_empty() {
                return PathBuf::from(v).join("MouseCam");
            }
        }
    }
    PathBuf::from("MouseCam")
}

/// The user's Videos library via `SHGetKnownFolderPath`.
fn videos_dir() -> Option<PathBuf> {
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::{FOLDERID_Videos, SHGetKnownFolderPath, KF_FLAG_DEFAULT};
    unsafe {
        let p = SHGetKnownFolderPath(&FOLDERID_Videos, KF_FLAG_DEFAULT, None).ok()?;
        let s = p.to_string().ok();
        CoTaskMemFree(Some(p.0 as *const _));
        let s = s?;
        if s.is_empty() {
            return None;
        }
        Some(PathBuf::from(s))
    }
}

// ---------------------------------------------------------------- settings
//
// Line based, like `.mcl`: `key=value`, `#` comments. No extra dependency and
// it stays readable if someone has to fix it by hand.

#[derive(Clone, Default)]
pub struct AppSettings {
    pub captures_dir: Option<String>,
    pub hw_encode: bool,
    pub hud_default: bool,
    pub verbose: bool,
    /// capture the desktop's own sound
    pub audio_system: bool,
    /// capture the microphone
    pub audio_mic: bool,
}

fn settings_file() -> PathBuf {
    // MC_SETTINGS lets a portable copy keep its settings next to the binary
    // (and lets the test harness point it at a writable folder).
    if let Ok(p) = std::env::var("MC_SETTINGS") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    local_app_dir().join("settings.ini")
}

fn settings_cell() -> &'static Mutex<Option<AppSettings>> {
    static CACHE: OnceLock<Mutex<Option<AppSettings>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

pub fn settings() -> AppSettings {
    let mut g = settings_cell().lock().unwrap();
    if let Some(s) = g.as_ref() {
        return s.clone();
    }
    let mut out = AppSettings {
        captures_dir: None,
        hw_encode: true,
        hud_default: true,
        // A debug build exists to be diagnosed, so log everything by default.
        verbose: cfg!(debug_assertions),
        audio_system: false,
        audio_mic: false,
    };
    if let Ok(txt) = std::fs::read_to_string(settings_file()) {
        for line in txt.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let Some((k, v)) = line.split_once('=') else {
                continue;
            };
            let v = v.trim();
            match k.trim() {
                "captures" if !v.is_empty() => out.captures_dir = Some(v.to_string()),
                "hw" => out.hw_encode = v == "1" || v.eq_ignore_ascii_case("true"),
                "hud" => out.hud_default = v == "1" || v.eq_ignore_ascii_case("true"),
                "verbose" => out.verbose = v == "1" || v.eq_ignore_ascii_case("true"),
                "audio_sys" => out.audio_system = v == "1" || v.eq_ignore_ascii_case("true"),
                "audio_mic" => out.audio_mic = v == "1" || v.eq_ignore_ascii_case("true"),
                _ => {}
            }
        }
    }
    *g = Some(out.clone());
    out
}

pub fn set_settings(
    captures_dir: String,
    hw: bool,
    hud: bool,
    verbose: bool,
    audio_system: bool,
    audio_mic: bool,
) -> Result<(), String> {
    let dir = captures_dir.trim().to_string();
    let path = settings_file();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let body = format!(
        "# MouseCam 设置\ncaptures={}\nhw={}\nhud={}\nverbose={}\naudio_sys={}\naudio_mic={}\n",
        dir,
        if hw { 1 } else { 0 },
        if hud { 1 } else { 0 },
        if verbose { 1 } else { 0 },
        if audio_system { 1 } else { 0 },
        if audio_mic { 1 } else { 0 }
    );
    std::fs::write(&path, body).map_err(|e| format!("写入配置失败: {e}"))?;
    *settings_cell().lock().unwrap() = None;
    // the capture folders depend on the setting, so resolve them again
    invalidate_captures_root();
    Ok(())
}

/// Opens a folder in Explorer.
pub fn open_folder(dir: String) -> Result<(), String> {
    let p = std::path::PathBuf::from(dir.trim());
    if p.as_os_str().is_empty() {
        return Err("没有可打开的文件夹".into());
    }
    std::fs::create_dir_all(&p).map_err(|e| format!("无法创建文件夹: {e}"))?;
    if !p.is_dir() {
        return Err(format!("不是文件夹: {}", p.display()));
    }
    if shell_open(&p).is_ok() {
        return Ok(());
    }
    // The shell refused (a restricted desktop does this) - a second copy of
    // explorer.exe would fail to initialise with 0xc0000142, so hand the user the
    // path instead of a dead button.
    if copy_to_clipboard(&p.as_os_str().to_string_lossy()) {
        return Err("无法打开文件夹，路径已复制到剪贴板".into());
    }
    Err("无法打开文件夹".into())
}

/// Puts text on the clipboard, used when the shell will not open a window.
fn copy_to_clipboard(text: &str) -> bool {
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
    const CF_UNICODETEXT: u32 = 13;
    unsafe {
        let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes = wide.len() * std::mem::size_of::<u16>();
        let h = match GlobalAlloc(GMEM_MOVEABLE, bytes) {
            Ok(h) => h,
            Err(_) => return false,
        };
        let dst = GlobalLock(h);
        if dst.is_null() {
            return false;
        }
        std::ptr::copy_nonoverlapping(wide.as_ptr() as *const u8, dst as *mut u8, bytes);
        let _ = GlobalUnlock(h);
        if OpenClipboard(None).is_err() {
            return false;
        }
        let _ = EmptyClipboard();
        // on success the clipboard owns the memory, so it must not be freed here
        let ok = SetClipboardData(CF_UNICODETEXT, Some(HANDLE(h.0))).is_ok();
        let _ = CloseClipboard();
        ok
    }
}

/// Asks the running shell to open a folder.
///
/// Spawning `explorer.exe` ourselves put a second copy of the shell on screen and
/// on some systems that copy fails to initialise (0xc0000142, "the application
/// was unable to start correctly"). `ShellExecute` hands the request to the shell
/// that is already running.
fn shell_open(p: &std::path::Path) -> Result<(), String> {
    use windows::core::HSTRING;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    unsafe {
        let op = HSTRING::from("open");
        let file = HSTRING::from(p.as_os_str().to_string_lossy().to_string());
        let r = ShellExecuteW(None, &op, &file, None, None, SW_SHOWNORMAL);
        // an HINSTANCE of 32 or below is an error code, not a handle
        if r.0 as isize <= 32 {
            return Err(format!("无法打开文件夹 (code {})", r.0 as isize));
        }
    }
    Ok(())
}

/// Opens the folder that holds the file. The shell cannot be asked to select a
/// file without COM plumbing, and opening the folder is what makes the log easy
/// to find.
pub fn reveal_file(path: String) -> Result<(), String> {
    let p = std::path::PathBuf::from(path.trim());
    if !p.exists() {
        return Err(format!("文件不存在: {}", p.display()));
    }
    let opened = match p.parent() {
        Some(dir) => shell_open(dir),
        None => shell_open(&p),
    };
    if opened.is_ok() {
        return Ok(());
    }
    if copy_to_clipboard(&p.as_os_str().to_string_lossy()) {
        return Err("无法打开文件夹，路径已复制到剪贴板".into());
    }
    Err("无法打开文件夹".into())
}

fn clip_dto(dir: &PathBuf) -> Option<ClipDto> {
    let clip = load_clip(dir).ok()?;
    Some(ClipDto {
        dir: dir.display().to_string(),
        name: dir
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default(),
        pointer_in_master: clip.pointer_in_master,
        fps: clip.fps,
        frames: clip.frame_count,
        duration: clip.duration,
        mon_x: clip.mon.x,
        mon_y: clip.mon.y,
        mon_w: clip.mon.w,
        mon_h: clip.mon.h,
    })
}

pub fn list_clips() -> Vec<ClipDto> {
    let root = captures_root();
    let mut out = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&root) {
        for e in rd.flatten() {
            let p = e.path();
            if !p.is_dir() {
                continue;
            }
            let name = p.file_name().map(|s| s.to_string_lossy().to_string());
            if !name.as_deref().unwrap_or("").starts_with("rec_") {
                continue;
            }
            if let Some(dto) = clip_dto(&p) {
                out.push(dto);
            }
        }
    }
    out.sort_by(|a, b| b.name.cmp(&a.name));
    out
}

pub fn open_clip(dir: String) -> Result<ClipDto, String> {
    clip_dto(&PathBuf::from(dir)).ok_or_else(|| "无法打开该素材".to_string())
}

fn build_settings(dir: &str, edit_text: &str) -> Result<(Settings, mc_engine::EditList), String> {
    let mut s = settings_from_meta(std::path::Path::new(dir))?;
    let edit = parse_edit(edit_text);
    edit.cam.apply(&mut s)?;
    s.output_size()?;
    Ok((s, edit))
}

pub fn api_bake(dir: String, edit: String) -> Result<BakeDto, String> {
    let clip = load_clip(std::path::Path::new(&dir))?;
    let (s, e) = build_settings(&dir, &edit)?;
    let (path, _ms) = bake_path(&clip, &s, &e);
    Ok(BakeDto {
        frames: clip.frame_count,
        fps: clip.fps,
        duration: clip.duration,
        mon: [clip.mon.x, clip.mon.y, clip.mon.w, clip.mon.h],
        path: path.iter().map(|f| [f.cx, f.cy, f.w, f.h]).collect(),
        ticks: clip.frame_ticks.clone(),
    })
}

pub fn track_points(dir: String) -> Result<Vec<Vec<f32>>, String> {
    let clip = load_clip(std::path::Path::new(&dir))?;
    let step = (clip.track.len() / 3000).max(1);
    Ok(clip
        .track
        .iter()
        .step_by(step)
        .map(|p| vec![p.t as f32, p.x as f32, p.y as f32, p.btn as f32])
        .collect())
}

fn encode_jpeg_bytes(bgra: &[u32], w: u32, h: u32, quality: u8) -> Result<Vec<u8>, String> {
    // The buffer is BGRA (D3D11 B8G8R8A8 / ffmpeg `-pix_fmt bgra`), which as a
    // little-endian u32 is 0xAARRGGBB: the LOW byte is blue and the HIGH byte is
    // red. Pushing low-to-high gave a red/blue swap in every still and preview.
    let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
    for &p in bgra {
        rgb.push(((p >> 16) & 0xFF) as u8); // R
        rgb.push(((p >> 8) & 0xFF) as u8);  // G
        rgb.push((p & 0xFF) as u8);         // B
    }
    let mut out = std::io::Cursor::new(Vec::new());
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality);
    enc.encode(&rgb, w, h, image::ExtendedColorType::Rgb8)
        .map_err(|e| format!("JPEG 编码失败: {e}"))?;
    Ok(out.into_inner())
}

fn encode_jpeg(bgra: &[u32], w: u32, h: u32, quality: u8) -> Result<String, String> {
    let bytes = encode_jpeg_bytes(bgra, w, h, quality)?;
    Ok(format!(
        "data:image/jpeg;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

fn preview_shot() -> Result<mc_engine::recorder::PreviewShot, String> {
    let from_rec = {
        let g = session().lock().unwrap();
        g.as_ref()
            .and_then(|s| s.sink.lock().ok().and_then(|x| x.clone()))
    };
    match from_rec {
        Some(s) => Ok(s),
        None => {
            let g = preview().lock().unwrap();
            g.as_ref()
                .and_then(|e| e.sink.lock().ok().and_then(|x| x.clone()))
                .ok_or_else(|| "预览尚未就绪".to_string())
        }
    }
}

/// Writes the preview frame to a file and returns its path. Shipping a 60 KB
/// base64 string through the IPC channel ten times a second is what an
/// equivalent recorder (Cap) avoids: the webview can load a file itself, so the
/// transport carries a path instead of the picture. Two names are alternated so
/// the browser cannot serve a cached copy.
pub fn preview_frame_path() -> Result<String, String> {
    let shot = preview_shot()?;
    let bytes = encode_jpeg_bytes(&shot.px, shot.w, shot.h, 82)?;
    static TICK: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = TICK.fetch_add(1, std::sync::atomic::Ordering::Relaxed) & 1;
    // Under the captures root: that folder is known to be writable (recordings
    // go there) and it is already inside the asset protocol scope. %TEMP% is
    // not guaranteed to exist as a usable directory.
    let dir = captures_root().join(".preview");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建预览目录失败: {e}"))?;
    let path = dir.join(format!("preview-{n}.jpg"));
    std::fs::write(&path, &bytes).map_err(|e| format!("写入预览失败: {e}"))?;
    Ok(path.display().to_string())
}

pub fn still(dir: String, edit: String, frame: i32, max_w: u32, kind: String) -> Result<String, String> {
    let clip = load_clip(std::path::Path::new(&dir))?;
    let ff = find_ffmpeg().ok_or("找不到 ffmpeg.exe")?;
    let (s, e) = build_settings(&dir, &edit)?;
    let (path, _) = bake_path(&clip, &s, &e);

    let frame = frame.clamp(0, (clip.frame_count - 1).max(0));
    let t = frame as f64 / clip.fps as f64;

    let mon = clip.mon;
    // Decode only as much as this request can use: a full 2560x1440 frame is
    // ~14.7 MB through the pipe and dominates the cost of a single still.
    let frect = frame_src_rect(&path[frame as usize], mon);
    let (dec_w, dec_h) = still_decode_size(&mon, &kind, &frect, max_w);
    let k = dec_w as f32 / mon.w as f32;

    let mut rd = FrameReader::open_scaled(
        &ff,
        &clip.master,
        Some(t),
        dec_w,
        dec_h,
        Some((dec_w, dec_h)),
    )
        .map_err(|e| format!("解码失败: {e}"))?;
    let mut src = vec![0u32; (dec_w * dec_h) as usize];
    if !rd.read_frame(&mut src) {
        return Err("无法解码该帧".into());
    }

    let mut rs = Resampler::new();

    if kind == "crop" {
        let r = frect;
        let lx = ((r.x - mon.x).max(0) as f32) * k;
        let ly = ((r.y - mon.y).max(0) as f32) * k;
        let rw = (r.w.min(mon.w).max(4) as f32) * k;
        let rh = (r.h.min(mon.h).max(4) as f32) * k;

        let out_w = max_w.min((rw / k) as u32).max(16) & !1;
        let out_h = ((out_w as f32 * rh / rw).round() as u32).max(16) & !1;

        let mut dst = vec![0u32; (out_w * out_h) as usize];
        rs.prep(lx, ly, rw, rh, out_w as i32, out_h as i32);
        rs.run(&src, dec_w, dec_h, &mut dst, out_w as i32);

        let sc = out_w as f32 / (rw / k);
        if s.click_ring {
            for (ct, cx, cy) in mc_engine::edit::click_points(&clip.track) {
                let age = (t - ct) / 0.45;
                if (0.0..=1.0).contains(&age) {
                    mc_engine::cursor::draw_click_ring(
                        &mut dst,
                        out_w as i32,
                        out_h as i32,
                        (cx - r.x as f32) * sc,
                        (cy - r.y as f32) * sc,
                        age as f32,
                        sc,
                    );
                }
            }
        }
        // 0.2+ records the pointer into master. Older clips need it rebuilt
        // from track.csv, because their master has no pointer to decode.
        if !clip.pointer_in_master {
            if let Some(spr) = arrow_sprite() {
                let smooth = mc_engine::track::smooth_track(&clip.track, s.cursor_smooth_ms);
                let p = mc_engine::edit::cursor_at(&smooth, &e, t);
                draw_cursor(
                    &mut dst,
                    out_w as i32,
                    out_h as i32,
                    (p.x - r.x as f32) * sc,
                    (p.y - r.y as f32) * sc,
                    sc,
                    &spr,
                );
            }
        }
        encode_jpeg(&dst, out_w, out_h, 84)
    } else {
        let out_w = max_w.min(mon.w as u32).max(16) & !1;
        let out_h = ((out_w as f32 * mon.h as f32 / mon.w as f32).round() as u32).max(16) & !1;
        let mut dst = vec![0u32; (out_w * out_h) as usize];
        rs.prep(0.0, 0.0, dec_w as f32, dec_h as f32, out_w as i32, out_h as i32);
        rs.run(&src, dec_w, dec_h, &mut dst, out_w as i32);
        encode_jpeg(&dst, out_w, out_h, 82)
    }
}

static RENDER_LOCK: Mutex<()> = Mutex::new(());
static EXPORT_STATE: Mutex<Option<ProgressDto>> = Mutex::new(None);

#[derive(Clone, Default, Serialize)]
pub struct ProgressDto {
    pub active: bool,
    pub done: i32,
    pub total: i32,
    /// "export" or "proxy" - the two share the counters but not the UI.
    pub kind: &'static str,
    pub job_id: Option<String>,
    pub attempt: i32,
    pub max_attempts: i32,
    #[serde(skip)]
    cancelled: bool,
}

pub fn export_progress() -> ProgressDto {
    EXPORT_STATE.lock().unwrap().clone().unwrap_or_default()
}

pub fn export_cancel(job_id: Option<String>) {
    if let Some(job) = EXPORT_STATE.lock().unwrap().as_mut() {
        if job.job_id == job_id {
            job.cancelled = true;
        }
    }
}

pub fn cancel_export_on_close() -> bool {
    if let Some(job) = EXPORT_STATE.lock().unwrap().as_mut() {
        job.cancelled = true;
        true
    } else {
        false
    }
}

struct ExportJob;

impl ExportJob {
    fn new(kind: &'static str, job_id: Option<String>, max_attempts: i32) -> Self {
        *EXPORT_STATE.lock().unwrap() = Some(ProgressDto {
            active: true, kind, job_id, max_attempts, ..ProgressDto::default()
        });
        Self
    }

    fn progress(&self, attempt: i32, done: i32, total: i32) -> bool {
        let mut state = EXPORT_STATE.lock().unwrap();
        let job = state.as_mut().unwrap();
        job.attempt = attempt;
        job.done = done;
        job.total = total;
        !job.cancelled
    }

    fn save(&self, from: &std::path::Path, to: &std::path::Path) -> Result<(), String> {
        let state = EXPORT_STATE.lock().unwrap();
        if state.as_ref().unwrap().cancelled {
            return Err("导出已取消".into());
        }
        std::fs::rename(from, to).map_err(|e| format!("保存 WebP 失败: {e}"))
    }

    fn cancelled(&self) -> bool {
        EXPORT_STATE.lock().unwrap().as_ref().unwrap().cancelled
    }
}

impl Drop for ExportJob {
    fn drop(&mut self) {
        *EXPORT_STATE.lock().unwrap() = None;
    }
}

const WEBP_MAX_ATTEMPTS: i32 = 7;
const WEBP_HIGHEST_QUALITY: i32 = 10;
const WEBP_LOWEST_QUALITY: i32 = 54;

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum WebpPriority {
    Quality,
    FrameRate,
    Balanced,
}

fn next_webp_crf(
    max_bytes: u64, oversized: (i32, u64), fitting: (i32, u64),
) -> i32 {
    let quality = |crf: i32| f64::from(WEBP_LOWEST_QUALITY - crf).ln_1p();
    let (larger_crf, larger_bytes) = oversized;
    let (smaller_crf, smaller_bytes) = fitting;
    let fraction = (max_bytes as f64 / larger_bytes as f64).ln()
        / (smaller_bytes as f64 / larger_bytes as f64).ln();
    let high = quality(larger_crf);
    let low = quality(smaller_crf);
    let estimate = f64::from(WEBP_LOWEST_QUALITY) - (high + (low - high) * fraction).exp_m1();
    estimate.round() as i32
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct WebpGeometry {
    width: i32,
    fps: i32,
}

struct WebpTrials(PathBuf);

impl WebpTrials {
    fn new(out: &std::path::Path) -> Result<Self, String> {
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?.as_nanos();
        let dir = out.with_file_name(format!(".mousecam-webp-{}-{stamp}", std::process::id()));
        std::fs::create_dir(&dir).map_err(|e| format!("创建 WebP 暂存目录失败: {e}"))?;
        Ok(Self(dir))
    }

    fn path(&self, slot: usize) -> PathBuf {
        self.0.join(if slot == 0 { "a.webp" } else { "b.webp" })
    }
}

impl Drop for WebpTrials {
    fn drop(&mut self) {
        for slot in 0..2 {
            let _ = std::fs::remove_file(self.path(slot));
        }
        let _ = std::fs::remove_dir(&self.0);
    }
}

fn webp_size(path: &std::path::Path) -> Result<u64, String> {
    let bytes = path.metadata().map_err(|e| format!("无法读取 WebP 文件体积: {e}"))?.len();
    if bytes == 0 {
        return Err("WebP 编码产生了空文件".into());
    }
    Ok(bytes)
}

fn webp_under_limit(
    out: &std::path::Path,
    max_bytes: u64,
    job: &ExportJob,
    preferred: WebpGeometry,
    min_width: i32,
    priority: WebpPriority,
    mut render: impl FnMut(&std::path::Path, i32, i32, WebpGeometry) -> Result<mc_engine::render::RenderSummary, String>,
) -> Result<(mc_engine::render::RenderSummary, u64, WebpGeometry), String> {
    let files = WebpTrials::new(out)?;
    let mut best = None;
    let mut smallest = u64::MAX;
    let mut slot = 0;
    // ponytail: fixed quality thresholds steer the geometry search. A
    // content-specific threshold would need more trial encodes.
    let quality_threshold = match priority {
        WebpPriority::Quality => 30,
        WebpPriority::Balanced => 42,
        WebpPriority::FrameRate => WEBP_LOWEST_QUALITY,
    };
    let (mut lo, mut hi) = (WEBP_HIGHEST_QUALITY, quality_threshold);
    let (mut oversized, mut fitting) = (None, None);
    let mut crf = lo;
    let mut geometry = preferred;
    let minimum = WebpGeometry { width: min_width, fps: preferred.fps.min(5) };
    for attempt in 1..=WEBP_MAX_ATTEMPTS {
        if !job.progress(attempt, 0, 0) {
            return Err("导出已取消".into());
        }
        let trial = files.path(slot);
        let summary = render(&trial, crf, attempt, geometry)?;
        let bytes = webp_size(&trial)?;
        smallest = smallest.min(bytes);
        if bytes <= max_bytes {
            best = Some((slot, summary, geometry));
            fitting = Some((crf, bytes));
            slot ^= 1;
            hi = crf - 1;
        } else if crf == hi && best.is_none() {
            if attempt == WEBP_MAX_ATTEMPTS {
                break;
            }
            // Reserve a lower-quality trial at the current size before
            // spending the last attempts on further geometry reductions.
            if geometry == minimum
                || (crf < WEBP_LOWEST_QUALITY && attempt >= WEBP_MAX_ATTEMPTS - 3)
            {
                if crf == WEBP_LOWEST_QUALITY {
                    break;
                }
                lo = crf + 1;
                oversized = Some((crf, bytes));
                hi = WEBP_LOWEST_QUALITY;
            } else {
                let ratio = max_bytes as f64 / bytes as f64;
                let scale = |value: i32, floor, factor: f64| {
                    ((value as f64 * (factor * 0.94).clamp(0.25, 0.90)) as i32).max(floor)
                };
                if attempt == WEBP_MAX_ATTEMPTS - 1 {
                    geometry = minimum;
                    hi = WEBP_LOWEST_QUALITY;
                } else if geometry.width == min_width
                    || (priority == WebpPriority::Quality && geometry.fps > minimum.fps)
                {
                    geometry.fps = scale(geometry.fps, minimum.fps, ratio);
                } else if geometry.fps == minimum.fps || priority == WebpPriority::FrameRate {
                    geometry.width = scale(geometry.width, min_width, ratio.sqrt());
                } else {
                    // Pixel count scales with width squared, so applying the
                    // same factor to width and fps scales work by its cube.
                    let factor = ratio.cbrt();
                    geometry.width = scale(geometry.width, min_width, factor);
                    geometry.fps = scale(geometry.fps, minimum.fps, factor);
                }
                lo = WEBP_HIGHEST_QUALITY;
                oversized = None;
            }
            crf = hi;
            continue;
        } else {
            oversized = Some((crf, bytes));
            lo = crf + 1;
        }
        if lo > hi {
            break;
        }
        crf = match (oversized, fitting) {
            // ponytail: estimate the next trial from measured sizes. Searching
            // every quality would cover nonmonotone sizes but take longer.
            (Some(larger), Some(smaller)) => next_webp_crf(max_bytes, larger, smaller).clamp(lo, hi),
            (None, Some(_)) => (lo + hi) / 2,
            _ => hi,
        };
    }
    if job.cancelled() {
        return Err("导出已取消".into());
    }
    let (slot, mut summary, geometry) = best.ok_or_else(|| format!(
        "在当前上限内未找到达标的 WebP。已试最小 {smallest} 字节，上限 {max_bytes} 字节。可缩短片段或提高上限。"
    ))?;
    let from = files.path(slot);
    let bytes = webp_size(&from)?;
    if bytes > max_bytes {
        return Err("成品超过体积上限，未保存".into());
    }
    job.save(&from, out)?;
    summary.out_path = out.to_path_buf();
    Ok((summary, bytes, geometry))
}

#[cfg(test)]
mod webp_limit_tests {
    use super::*;
    use mc_engine::render::RenderSummary;

    #[test]
    fn capped_webp_keeps_best_complete_candidate_and_preserves_existing_output_on_error() {
        let _lock = RENDER_LOCK.lock().unwrap();
        let dir = WebpTrials::new(&std::env::temp_dir().join("export.webp")).unwrap();
        let out = dir.path(0);
        std::fs::write(&out, b"existing").unwrap();
        let job = ExportJob::new("export", Some("test".into()), WEBP_MAX_ATTEMPTS);
        let geometry = WebpGeometry { width: 64, fps: 5 };
        let fake = |path: &std::path::Path, q, _, _| {
            std::fs::write(path, vec![q as u8; (70 - q) as usize]).unwrap();
            Ok(RenderSummary { frames: 3, duration: 0.3, elapsed: 0.0, out_path: path.into() })
        };
        let priority = WebpPriority::FrameRate;
        assert!(webp_under_limit(&out, 9, &job, geometry, 64, priority, fake).is_err());
        assert_eq!(std::fs::read(&out).unwrap(), b"existing");
        export_cancel(Some("older-job".into()));
        let (_, size, saved_geometry) = webp_under_limit(&out, 44, &job, geometry, 64, priority, fake).unwrap();
        assert_eq!(size, 44);
        assert_eq!(saved_geometry, geometry);
        assert_eq!(std::fs::read(&out).unwrap(), vec![26; 44]);
        let cancel_late = |path: &std::path::Path, q, attempt, geometry| {
            let result = fake(path, q, attempt, geometry);
            export_cancel(Some("test".into()));
            result
        };
        assert!(webp_under_limit(&out, 64, &job, geometry, 64, priority, cancel_late).err().unwrap().contains("取消"));
        drop(job);
        let job = ExportJob::new("export", Some("test".into()), WEBP_MAX_ATTEMPTS);
        let cancel_on_last_attempt = |path: &std::path::Path, q, attempt, geometry| {
            let result = fake(path, q, attempt, geometry);
            if q == WEBP_LOWEST_QUALITY {
                export_cancel(Some("test".into()));
            }
            result
        };
        assert!(webp_under_limit(&out, 9, &job, geometry, 64, priority, cancel_on_last_attempt).err().unwrap().contains("取消"));
        assert_eq!(std::fs::read(&out).unwrap(), vec![26; 44]);
        assert_eq!(std::fs::read_dir(&dir.0).unwrap().count(), 1);
    }

    #[test]
    fn capped_webp_adjusts_width_fps_and_quality_by_priority() {
        let _lock = RENDER_LOCK.lock().unwrap();
        let dir = WebpTrials::new(&std::env::temp_dir().join("export.webp")).unwrap();
        let out = dir.path(0);
        let job = ExportJob::new("export", None, WEBP_MAX_ATTEMPTS);
        let preferred = WebpGeometry { width: 1280, fps: 30 };
        let encode = |path: &std::path::Path, q, _, geometry: WebpGeometry| {
            let bytes = i64::from(geometry.width).pow(2) * i64::from(geometry.fps) * i64::from(70 - q) / 4096;
            std::fs::write(path, vec![q as u8; bytes as usize]).unwrap();
            Ok(RenderSummary { frames: geometry.fps, duration: 1.0, elapsed: 0.0, out_path: path.into() })
        };
        let run = |limit, priority| {
            let (_, size, geometry) = webp_under_limit(&out, limit, &job, preferred, 64, priority, encode).unwrap();
            assert!(size <= limit);
            let output = std::fs::read(&out).unwrap();
            assert_eq!(output.len() as u64, size);
            (geometry, output[0])
        };
        let (quality, quality_crf) = run(160_000, WebpPriority::Quality);
        let (balanced, balanced_crf) = run(160_000, WebpPriority::Balanced);
        let (frame_rate, frame_rate_crf) = run(160_000, WebpPriority::FrameRate);
        assert_eq!(quality.width, preferred.width);
        assert!(balanced.width < preferred.width);
        assert_eq!(frame_rate.fps, preferred.fps);
        assert!(quality.fps < balanced.fps && balanced.fps < frame_rate.fps);
        assert!(quality_crf < balanced_crf && balanced_crf < frame_rate_crf);
        for priority in [WebpPriority::Quality, WebpPriority::FrameRate, WebpPriority::Balanced] {
            let (small, _) = run(85, priority);
            assert_eq!(small, WebpGeometry { width: 64, fps: 5 });
        }
    }

    #[test]
    fn measured_webp_limit_uses_the_encoded_file() {
        use mc_engine::{clip::ClipInfo, ffmpeg::VideoFormat, IRect};
        use std::{os::windows::process::CommandExt, process::Command};
        let Some(ffmpeg) = find_ffmpeg() else { return };
        let _lock = RENDER_LOCK.lock().unwrap();
        let dir = WebpTrials::new(&std::env::temp_dir().join("export.webp")).unwrap();
        let master = dir.path(1).with_extension("mp4");
        let generated = Command::new(&ffmpeg).creation_flags(0x0800_0000)
            .args(["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=128x72:rate=10:duration=2",
                "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p"])
            .arg(&master).output().unwrap();
        assert!(generated.status.success(), "{}", String::from_utf8_lossy(&generated.stderr));
        let clip = ClipInfo {
            dir: dir.0.clone(), master: master.clone(), pointer_in_master: true,
            mon: IRect::new(0, 0, 128, 72), fps: 10, frame_count: 20, duration: 2.0,
            track: vec![], frame_ticks: vec![],
        };
        let settings = Settings { out_width: 128, fps: 10, ..Settings::default() };
        let edit = parse_edit("trim 0.2 1.8\nspeed 0.4 1.6 2");
        let render = |path: &std::path::Path, crf, progress: &mut dyn FnMut(i32, i32) -> bool| {
            mc_engine::render_clip(&clip, &ffmpeg, path, &settings, &edit, VideoFormat::WebPAnim,
                crf, progress)
        };
        let reference = dir.path(1);
        let high = render(&reference, 10, &mut |_, _| true).unwrap();
        let upper = webp_size(&reference).unwrap();
        let out = dir.path(0);
        let job = ExportJob::new("export", None, WEBP_MAX_ATTEMPTS);
        let geometry = WebpGeometry { width: 128, fps: 10 };
        let mut complete = |path: &std::path::Path, q, _, actual| {
            assert_eq!(actual, geometry);
            render(path, q, &mut |_, _| true)
        };
        let priority = WebpPriority::FrameRate;
        let (saved, bytes, _) = webp_under_limit(&out, upper, &job, geometry, 64, priority, &mut complete).unwrap();
        assert_eq!((saved.frames, bytes), (high.frames, upper));
        assert_eq!(std::fs::read(&out).unwrap(), std::fs::read(&reference).unwrap());
        let (_, reduced, _) = webp_under_limit(&out, upper - 1, &job, geometry, 64, priority, &mut complete).unwrap();
        assert!(reduced < upper);
        let mut end_checks = 0;
        let stopped = render(&reference, 10, &mut |done, total| {
            if done == total { end_checks += 1; }
            end_checks < 2
        });
        assert!(stopped.err().unwrap().contains("取消"));
        assert!(!reference.exists());
        let mut truncated = clip;
        truncated.frame_count += 5;
        truncated.duration += 0.5;
        let broken = mc_engine::render_clip(&truncated, &ffmpeg, &reference, &settings,
            &parse_edit(""), VideoFormat::WebPAnim, 10, |_, _| true);
        assert!(broken.err().unwrap().contains("未完成"));
        assert!(!reference.exists());
        std::fs::remove_file(master).unwrap();
    }
}

/// The edit that belongs to one take, as the UI's own shape.
///
/// `edit.mcl` is the authority when it exists - it is what `mc-render` picks up
/// too, so the GUI and the CLI agree on what a clip looks like. Without one the
/// values come from meta.json, which is why they survive a restart at all.
#[derive(Serialize)]
pub struct EditStateDto {
    pub source: String,
    pub zoom: f32,
    pub expand: f32,
    pub threshold: f32,
    pub smooth: f32,
    pub resp: f32,
    pub follow: f32,
    pub look: f32,
    pub aspect: i32,
    pub aspect_w: f64,
    pub aspect_h: f64,
    pub width: i32,
    pub dz: f32,
    pub cs: f32,
    pub clk: i32,
    pub trims: Vec<[f64; 2]>,
    pub speeds: Vec<[f64; 3]>,
    pub kfs: Vec<[f64; 3]>,
}

pub fn load_edit(dir: String) -> Result<EditStateDto, String> {
    let p = std::path::PathBuf::from(&dir);
    let mut s = mc_engine::clip::settings_from_meta(&p)?;
    let mcl = p.join("edit.mcl");
    let (source, edit) = if mcl.is_file() {
        let text = std::fs::read_to_string(&mcl).map_err(|e| format!("读取 edit.mcl 失败: {e}"))?;
        ("mcl".to_string(), Some(parse_edit(&text)))
    } else {
        ("meta".to_string(), None)
    };
    let mut trims = Vec::new();
    let mut speeds = Vec::new();
    let mut kfs = Vec::new();
    if let Some(e) = &edit {
        e.cam.apply(&mut s)?;
        trims = e.trims.iter().map(|t| [t.0, t.1]).collect();
        speeds = e.speeds.iter().map(|v| [v.a, v.b, v.speed]).collect();
        kfs = e.kf.iter().map(|k| [k.t, k.x as f64, k.y as f64]).collect();
    }
    s.output_size()?;
    Ok(EditStateDto {
        source,
        zoom: s.zoom,
        expand: s.speed_expand,
        threshold: s.speed_threshold,
        smooth: s.smooth,
        resp: s.speed_resp,
        follow: s.follow_hz,
        look: s.lookahead_ms,
        aspect: s.aspect_idx as i32,
        aspect_w: s.custom_aspect[0],
        aspect_h: s.custom_aspect[1],
        width: s.out_width,
        dz: (s.dead_zone * 100.0 * 10.0).round() / 10.0,
        cs: s.cursor_smooth_ms,
        clk: if s.click_ring { 1 } else { 0 },
        trims,
        speeds,
        kfs,
    })
}

/// Writes `edit.mcl` next to the take, atomically so a crash cannot leave half
/// a file that `mc-render` would then parse.
pub fn save_edit(dir: String, text: String) -> Result<(), String> {
    build_settings(&dir, &text)?;
    let p = std::path::PathBuf::from(&dir).join("edit.mcl");
    let tmp = p.with_extension("mcl.tmp");
    std::fs::write(&tmp, text).map_err(|e| format!("写入 edit.mcl 失败: {e}"))?;
    std::fs::rename(&tmp, &p).map_err(|e| format!("替换 edit.mcl 失败: {e}"))
}

pub fn export(
    dir: String,
    edit: String,
    out: String,
    format: Option<String>,
    quality: Option<i32>,
    width: Option<i32>,
    fps: Option<i32>,
    max_bytes: Option<u64>,
    webp_priority: Option<WebpPriority>,
    job_id: Option<String>,
) -> Result<String, String> {
    let fmt = mc_engine::ffmpeg::VideoFormat::parse(format.as_deref().unwrap_or_default());
    let is_webp = fmt == mc_engine::ffmpeg::VideoFormat::WebPAnim;
    if let Some(bytes) = max_bytes {
        if !is_webp || bytes == 0 || bytes > 9_007_199_254_740_991 {
            return Err("WebP 体积上限必须是有效的正字节数".into());
        }
    }
    let _render = RENDER_LOCK.try_lock().map_err(|_| "已有导出或代理生成任务")?;
    let job = ExportJob::new("export", job_id, if max_bytes.is_some() { WEBP_MAX_ATTEMPTS } else { 1 });
    mc_engine::mc_info!("export", "{} -> {} format={:?}", dir, out, format);
    let clip = load_clip(std::path::Path::new(&dir))?;
    let ff = find_ffmpeg().ok_or("找不到 ffmpeg.exe")?;
    let (mut s, e) = build_settings(&dir, &edit)?;

    let crf = quality.unwrap_or(18).clamp(8, 40);
    let output_width = width.filter(|w| *w >= 64);
    s.output_size_for_width(output_width.unwrap_or(s.out_width))?;
    if let Some(f) = fps {
        if f >= 5 {
            s.fps = f;
        }
    }

    let out_path = if out.is_empty() {
        PathBuf::from(&dir).join(format!("export.{}", fmt.extension()))
    } else {
        PathBuf::from(out)
    };
    let render = |path: &std::path::Path, q, attempt, settings: &Settings, width| {
        mc_engine::render::render_clip_range(&clip, &ff, path, settings, &e, fmt, q,
            mc_engine::render::FrameRange::ALL, width,
            |done, total| job.progress(attempt, done, total))
    };
    let (sum, bytes, geometry) = if let Some(limit) = max_bytes {
        if !out_path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("webp")) {
            return Err("限定体积的输出文件须使用 .webp 扩展名".into());
        }
        let identify = || -> Result<_, String> {
            let m = clip.master.metadata().map_err(|e| format!("读取原片信息失败: {e}"))?;
            Ok((m.len(), m.modified().map_err(|e| e.to_string())?))
        };
        let source = identify()?;
        let preferred = WebpGeometry { width: output_width.unwrap_or(s.out_width), fps: s.fps };
        let min_width = (16..=preferred.width)
            .find(|&width| s.output_size_for_width(width).is_ok())
            .unwrap_or(preferred.width);
        let mut settings = s.clone();
        // Requests without a priority keep the original width-first search.
        let priority = webp_priority.unwrap_or(WebpPriority::FrameRate);
        let (sum, bytes, geometry) = webp_under_limit(&out_path, limit, &job, preferred, min_width, priority, |path, q, attempt, geometry| {
            if identify()? != source { return Err("原片已变化，请重新导出".into()); }
            settings.fps = geometry.fps;
            let sum = render(path, q, attempt, &settings, Some(geometry.width))?;
            if identify()? != source { return Err("原片已变化，请重新导出".into()); }
            Ok(sum)
        })?;
        (sum, Some(bytes), Some(geometry))
    } else {
        let sum = render(&out_path, crf, 1, &s, output_width)?;
        let bytes = if is_webp { Some(webp_size(&sum.out_path)?) } else { None };
        (sum, bytes, None)
    };

    // The frames were written without sound (`FrameWriter` pipes raw video), so
    // the take's audio has to be attached afterwards - otherwise trimming or
    // changing the frame size silently produces a mute file.
    let audio: Vec<PathBuf> = ["audio_system.wav", "audio_mic.wav"]
        .iter()
        .map(|n| PathBuf::from(&dir).join(n))
        .filter(|p| p.is_file() && p.metadata().map(|m| m.len() > 1024).unwrap_or(false))
        .collect();
    let ext = sum
        .out_path
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    // Animated GIF and WebP have no audio stream to mux into.
    if !audio.is_empty() && !is_webp && ext != "gif" && ext != "webp" {
        // The sound follows the same timeline as the picture: every kept range
        // is cut from its own start, and a speed region stretches that piece the
        // way the frames were stretched. Without an edit this stays None and the
        // plain offset path is used.
        let segs = mc_engine::edit::kept_segments(clip.duration, &e);
        let pieces: Option<Vec<mc_engine::ffmpeg::AudioPiece>> = if e.trims.is_empty()
            && e.speeds.is_empty()
        {
            None
        } else {
            let mut v = Vec::new();
            for (a, b, _) in segs {
                for (x, y) in mc_engine::edit::split_by_speed(a, b, &e.speeds) {
                    let speed = mc_engine::edit::speed_at(&e.speeds, (x + y) * 0.5);
                    v.push(mc_engine::ffmpeg::AudioPiece { a: x, b: y, speed });
                }
            }
            Some(v)
        };
        let at = if pieces.is_some() {
            0.0
        } else {
            e.trims.first().map(|t| t.0).unwrap_or(0.0)
        };
        let dur = sum.frames as f64 / s.fps as f64;
        if let Err(err) =
            mc_engine::ffmpeg::mux_audio(&ff, &sum.out_path, &audio, at, Some(dur), pieces.as_deref())
        {
            mc_engine::mc_warn!("export", "封装音频失败: {err}");
        } else {
            mc_engine::mc_info!("export", "已加入 {} 条音轨，起点 {at:.3}s", audio.len());
        }
    }
    // The size is read off the finished file, so it includes the audio muxed
    // after rendering and is the number the user sees in Explorer.
    let size = if let Some(bytes) = bytes {
        format!("{:.3} MB（{bytes} 字节）", bytes as f64 / 1_000_000.0)
    } else {
        human_size(std::fs::metadata(&sum.out_path).map(|m| m.len()).unwrap_or(0))
    };
    let dimensions = geometry.map_or_else(String::new, |geometry| {
        let (w, h) = s.output_size_for_width(geometry.width).unwrap();
        format!("{}×{} @ {} fps / ", w, h, geometry.fps)
    });
    Ok(format!(
        "{}  ({} 帧 / {:.1}s / {dimensions}{})",
        sum.out_path.display(),
        sum.frames,
        sum.duration,
        size
    ))
}

fn human_size(bytes: u64) -> String {
    const MB: f64 = 1024.0 * 1024.0;
    if bytes == 0 {
        return "—".into();
    }
    if bytes as f64 >= MB {
        format!("{:.1} MB", bytes as f64 / MB)
    } else {
        format!("{:.0} KB", bytes as f64 / 1024.0)
    }
}


// ============================================================
//  Live recording
// ============================================================

struct Session {
    rec: mc_engine::Recorder,
    root: PathBuf,
    t0: Instant,
    sink: mc_engine::recorder::PreviewSink,
    debug: mc_engine::recorder::DebugSink,
}

static SESSION: OnceLock<Mutex<Option<Session>>> = OnceLock::new();

fn session() -> &'static Mutex<Option<Session>> {
    SESSION.get_or_init(|| Mutex::new(None))
}

#[derive(Serialize)]
pub struct RecStatus {
    pub recording: bool,
    pub dir: String,
    pub elapsed: f64,
}

pub fn record_start(
    edit: String,
    monitor: Option<i32>,
    hw: Option<bool>,
    audio_system: Option<bool>,
    audio_mic: Option<bool>,
    fps: Option<i32>,
    synthetic: Option<bool>,
) -> Result<String, String> {
    let mut s = Settings::default();
    parse_edit(&edit).cam.apply(&mut s)?;
    s.output_size()?;
    // None means no explicit choice (the hotkey path): use the saved
    // preference, but only when this machine can encode in hardware.
    let hw = Some(hw.unwrap_or_else(|| settings().hw_encode && nvenc_available()));
    // Headless mode: generated frames and a scripted pointer, so a recording can
    // be exercised without touching the desktop somebody else is using. Debug
    // builds only - a release build must keep reading the real screen.
    let synthetic = synthetic.unwrap_or(false) && cfg!(debug_assertions);
    if synthetic {
        mc_engine::mc_warn!("record", "合成模式：不读取桌面，光标走脚本轨迹");
    }
    let (saved_sys, saved_mic) = audio_prefs();
    let want_sys = audio_system.unwrap_or(saved_sys);
    let want_mic = audio_mic.unwrap_or(saved_mic);
    if want_sys || want_mic {
        mc_engine::mc_info!("record", "audio: system={want_sys} mic={want_mic}");
    }
    mc_engine::mc_info!("record", "start: monitor={:?} hw={:?}", monitor, hw);
    if session().lock().unwrap().is_some() {
        return Err("已经在录制".into());
    }
    let ff = find_ffmpeg().ok_or("找不到 ffmpeg.exe")?;

    let mon = monitor_rect(monitor);
    if mon.w <= 0 || mon.h <= 0 {
        return Err("无法获取主显示器尺寸".into());
    }

    // Release the preview only after all framing parameters were accepted.
    *last_start().lock().unwrap() = (edit.clone(), monitor, hw);
    preview_stop();
    mc_engine::hud::start();
    // The capture rate is chosen on the record page, not carried in the edit
    // list: a take is captured once, at one rate, and everything downstream
    // (meta.json, frames.csv, the export's "follow the clip" option) reads it
    // back from there.
    if let Some(f) = fps {
        s.fps = f.clamp(5, 120);
    }
    mc_engine::mc_info!("record", "capture rate: {} fps", s.fps);

    // GPU encoding keeps the recording near idle; software x264 costs about a
    // core and a half at 1440p30 with two streams running.
    let (vfmt, vq) = if hw.unwrap_or(false) {
        (mc_engine::ffmpeg::VideoFormat::Mp4Nvenc, 20)
    } else {
        (mc_engine::ffmpeg::VideoFormat::Mp4H264, 18)
    };

    let sink = mc_engine::recorder::new_sink();
    let debug = mc_engine::recorder::new_debug_sink();
    let cfg = mc_engine::RecorderConfig {
        mon,
        out_root: captures_root(),
        settings: s,
        record_master: true,
        format: vfmt,
        quality: vq,
        camera_format: vfmt,
        camera_quality: vq + 4,
        audio_system: want_sys,
        audio_mic: want_mic,
        preview: Some(sink.clone()),
        debug: Some(debug.clone()),
        synthetic,
        cursor: if synthetic {
            mc_engine::recorder::CursorSource::Scripted
        } else {
            mc_engine::recorder::CursorSource::Real
        },
    };

    // hide the framing overlay for the take, or it ends up in the video
    HUD_WAS_ON.store(mc_engine::hud::enabled(), Ordering::Relaxed);
    if HUD_WAS_ON.load(Ordering::Relaxed) {
        mc_engine::mc_info!("record", "hud: hidden for the take");
        mc_engine::hud::set_enabled(false);
    }

    let rec = match mc_engine::Recorder::start(cfg, ff) {
        Ok(r) => r,
        Err(e) => {
            // nothing was recorded, so put the overlay back
            if HUD_WAS_ON.load(Ordering::Relaxed) {
                mc_engine::hud::set_enabled(true);
            }
            return Err(e);
        }
    };
    let root = rec.out_dir.clone();
    *session().lock().unwrap() = Some(Session {
        rec,
        root: root.clone(),
        t0: Instant::now(),
        sink,
        debug,
    });
    Ok(root.display().to_string())
}

/// Whether the framing HUD was on before this take started.
///
/// The HUD cannot simply be left alone during a recording: DXGI Desktop
/// Duplication ignores `WDA_EXCLUDEFROMCAPTURE`, so the frame would be baked
/// into the video. It is switched off for the take and restored afterwards.
static HUD_WAS_ON: AtomicBool = AtomicBool::new(false);

/// The health report of one take, as JSON for the UI and for scripts.
#[derive(Serialize)]
pub struct ProbeDto {
    pub dir: String,
    pub good: bool,
    pub frames: i64,
    pub duplicates: i64,
    pub leading_frozen_ms: f64,
    pub stalled_frames: i64,
    pub tick_regressions: i64,
    pub duration: f64,
    pub video_secs: f64,
    pub audio_secs: f64,
    pub dropped: u32,
    pub clamped_frames: i64,
    pub issues: Vec<String>,
}

fn to_dto(dir: &std::path::Path, p: mc_engine::probe::Probe) -> ProbeDto {
    ProbeDto {
        dir: dir.display().to_string(),
        good: p.good(),
        frames: p.frames,
        duplicates: p.duplicates,
        leading_frozen_ms: p.leading_frozen_ms,
        stalled_frames: p.stalled_frames,
        tick_regressions: p.tick_regressions,
        duration: p.duration,
        video_secs: p.video_secs,
        audio_secs: p.audio_secs,
        dropped: p.dropped,
        clamped_frames: p.clamped_frames,
        issues: p.issues,
    }
}

/// Health report for one take.
pub fn probe_clip(dir: String) -> Result<ProbeDto, String> {
    let path = PathBuf::from(&dir);
    let ff = find_ffmpeg();
    let p = mc_engine::probe::probe(&path, ff.as_deref())?;
    Ok(to_dto(&path, p))
}

/// Health report for the most recent take.
pub fn probe_latest() -> Result<ProbeDto, String> {
    let root = captures_root();
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    if let Ok(rd) = std::fs::read_dir(&root) {
        for e in rd.flatten() {
            let p = e.path();
            if !p.is_dir() || !p.join("meta.json").exists() {
                continue;
            }
            let Ok(md) = std::fs::metadata(&p) else {
                continue;
            };
            let Ok(stamp) = md.modified() else {
                continue;
            };
            if best.as_ref().map(|(t, _)| stamp > *t).unwrap_or(true) {
                best = Some((stamp, p));
            }
        }
    }
    let (_, dir) = best.ok_or_else(|| "还没有任何素材".to_string())?;
    probe_clip(dir.display().to_string())
}

#[derive(Serialize)]
pub struct CameraSnapDto {
    pub expand: f32,
    pub speed: f32,
    pub center: [f32; 2],
    pub src: [f32; 2],
}

/// Everything worth knowing about the running app in one call.
#[derive(Serialize)]
pub struct DebugSnapshot {
    pub recording: bool,
    pub dir: String,
    pub elapsed: f64,
    pub frames: i64,
    pub dropped: u32,
    pub last_frame_ms: f32,
    pub p95_frame_ms: f32,
    pub grab_ms: f32,
    pub master_ms: f32,
    pub resample_ms: f32,
    pub camera_ms: f32,
    pub write_ms: f32,
    pub camera: CameraSnapDto,
    pub captures_root: String,
    pub disk_free_mb: Option<u64>,
    pub hud: bool,
    pub preview: bool,
    pub monitors: Vec<MonitorDto>,
    pub log: String,
}

pub fn debug_snapshot() -> DebugSnapshot {
    let (recording, dir, elapsed, stats) = {
        let g = session().lock().unwrap();
        match g.as_ref() {
            Some(s) => {
                let st = s.debug.lock().map(|d| d.clone_stats()).unwrap_or_default();
                (
                    true,
                    s.root.display().to_string(),
                    s.t0.elapsed().as_secs_f64(),
                    st,
                )
            }
            None => (false, String::new(), 0.0, Default::default()),
        }
    };
    let root = captures_root();
    DebugSnapshot {
        recording,
        dir,
        elapsed,
        frames: stats.frames,
        dropped: stats.dropped,
        last_frame_ms: stats.last_ms,
        p95_frame_ms: stats.p95_ms,
        grab_ms: stats.grab_ms,
        master_ms: stats.master_ms,
        camera_ms: stats.camera_ms,
        resample_ms: stats.resample_ms,
        write_ms: stats.write_ms,
        camera: CameraSnapDto {
            expand: stats.expand,
            speed: stats.speed,
            center: stats.center,
            src: stats.src,
        },
        disk_free_mb: mc_engine::recorder::free_space_mb(&root),
        captures_root: root.display().to_string(),
        hud: hud_get(),
        preview: preview_active(),
        monitors: list_monitors(),
        log: mc_engine::log::path().display().to_string(),
    }
}

#[derive(Serialize)]
pub struct FitDto {
    pub requested: [f32; 2],
    pub actual: [f32; 2],
    pub limited: bool,
    pub effective_zoom: f32,
    pub monitor: [i32; 4],
}

/// What the viewport will really be on this monitor, so the UI can say "the
/// screen is too small for this zoom" before a take is wasted.
pub fn viewport_fit(edit: String, monitor: Option<i32>) -> Result<FitDto, String> {
    let mut s = Settings::default();
    parse_edit(&edit).cam.apply(&mut s)?;
    s.output_size()?;
    let mons = list_monitors();
    let idx = monitor.unwrap_or(0).max(0) as usize;
    let m = mons.get(idx).or_else(|| mons.first());
    let Some(m) = m else {
        return Ok(FitDto {
            requested: [0.0, 0.0],
            actual: [0.0, 0.0],
            limited: false,
            effective_zoom: s.zoom,
            monitor: [0; 4],
        });
    };
    let (rw, rh) = mc_engine::camera::requested_viewport(&s);
    let (aw, ah, limited) =
        mc_engine::camera::fit_viewport(&s, mc_engine::camera::IRect::new(m.x, m.y, m.w, m.h));
    Ok(FitDto {
        requested: [rw, rh],
        actual: [aw, ah],
        limited,
        effective_zoom: s.out_width as f32 / aw.max(1.0),
        monitor: [m.x, m.y, m.w, m.h],
    })
}

pub fn record_status() -> RecStatus {
    let g = session().lock().unwrap();
    match g.as_ref() {
        Some(s) => RecStatus {
            recording: true,
            dir: s.root.display().to_string(),
            elapsed: s.t0.elapsed().as_secs_f64(),
        },
        None => RecStatus {
            recording: false,
            dir: String::new(),
            elapsed: 0.0,
        },
    }
}

/// True while a recording is running (used by the window-close guard).
pub fn recording_active() -> bool {
    session().lock().unwrap().is_some()
}

pub fn record_stop() -> Result<String, String> {
    mc_engine::mc_info!("record", "stop requested");
    // take the session out before joining, so status polling never blocks on it
    let sess = session().lock().unwrap().take();
    let s = sess.ok_or_else(|| "没有在录制".to_string())?;
    let dir = s.root.clone();
    let sum = s.rec.stop()?;
    if HUD_WAS_ON.swap(false, Ordering::Relaxed) {
        mc_engine::mc_info!("record", "hud: restored after the take");
        mc_engine::hud::set_enabled(true);
    }
    Ok(format!(
        "{}  ({} 帧 / {:.1}s)",
        dir.display(),
        sum.frames,
        sum.duration
    ))
}

// ============================================================
//  Proxy render (low-res cut used for smooth playback)
// ============================================================

fn proxy_width(s: &Settings, height: u32) -> Result<i32, String> {
    let (w, h) = s.output_size()?;
    let scale = (height.clamp(180, 1080) as f64 / h as f64).min(1.0);
    let width = ((w as f64 * scale).round() as i32).max(16) & !1;
    s.output_size_for_width(width)?;
    Ok(width)
}

#[cfg(test)]
mod aspect_tests {
    use super::*;

    #[test]
    fn full_source_previews_preserve_time_and_reuse_cache() {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        let ff = find_ffmpeg().expect("FFmpeg required for preview integration test");
        let dir = std::env::temp_dir().join(format!("mc-source-preview-{}-{}",
            std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir(&dir).unwrap();
        let master = dir.join("master.mp4");
        let input = Command::new(&ff).creation_flags(0x08000000)
            .args(["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=60:duration=4",
                "-c:v", "libx264", "-threads", "4", "-preset", "ultrafast"]).arg(&master).output().unwrap();
        assert!(input.status.success(), "{}", String::from_utf8_lossy(&input.stderr));
        let dir_str = dir.to_string_lossy().to_string();
        for (height, size) in [(480, "854x480"), (720, "1280x720")] {
            let path = source_preview(dir_str.clone(), height, next_source_preview()).unwrap();
            let file = std::path::Path::new(&path);
            let modified = file.metadata().unwrap().modified().unwrap();
            assert_eq!(source_preview(dir_str.clone(), height, next_source_preview()).unwrap(), path);
            assert_eq!(file.metadata().unwrap().modified().unwrap(), modified);
            let decode = Command::new(&ff).creation_flags(0x08000000)
                .args(["-hide_banner", "-ss", "3", "-i"]).arg(file)
                .args(["-frames:v", "1", "-f", "null", "-"]).output().unwrap();
            let info = String::from_utf8_lossy(&decode.stderr);
            assert!(decode.status.success() && info.contains(size) && info.contains("30 fps")
                && info.contains("frame=    1"), "{info}");
            let duration = mc_engine::ffmpeg::media_duration(&ff, file);
            assert!((duration - 4.0).abs() <= 1.0 / 30.0, "{duration}");
            let start = Instant::now();
            let decoded = Command::new(&ff).creation_flags(0x08000000)
                .args(["-v", "error", "-threads", "2", "-i"]).arg(file)
                .args(["-f", "null", "-"]).output().unwrap();
            assert!(decoded.status.success());
            println!("{size}: decoded {duration:.2} source seconds in {:.3}s including process startup",
                start.elapsed().as_secs_f64());
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn proxy_keeps_framing_and_invalid_params_do_not_replace_hotkey_settings() {
        let mut s = Settings::default();
        parse_edit("aspect 6\naspect_custom 2 1").cam.apply(&mut s).unwrap();
        let before = mc_engine::camera::requested_viewport(&s);
        assert_eq!(proxy_width(&s, 480).unwrap(), 960);
        assert_eq!(s.output_size_for_width(960).unwrap(), (960, 480));
        assert_eq!(mc_engine::camera::requested_viewport(&s), before);
        assert_eq!(before, (1080.0, 540.0));

        let saved = last_start().lock().unwrap().clone();
        let edit = "aspect 6\naspect_custom 2.39 1".to_string();
        preview_set_params(edit.clone()).unwrap();
        assert_eq!(last_start().lock().unwrap().0, edit);
        assert!(preview_set_params("aspect 6\naspect_custom 1 0".into()).is_err());
        assert!(record_start("aspect 6\naspect_custom 1 0".into(), None, None,
            None, None, None, None).is_err());
        assert_eq!(last_start().lock().unwrap().0, edit);
        assert!(!recording_active());
        *last_start().lock().unwrap() = saved;
    }
}

/// Renders one output-time slice of the proxy.
///
/// A long take takes minutes to bake end to end, and only the stretch being
/// watched matters, so the proxy is built in segments: the caller names the
/// output second to cover and gets a file back. Segment indices are exclusive,
/// so two calls cannot write the same file.
#[allow(clippy::too_many_arguments)]
pub fn render_proxy_segment(
    dir: String,
    edit: String,
    height: u32,
    from_sec: f64,
    to_sec: f64,
) -> Result<String, String> {
    let _render = RENDER_LOCK.try_lock().map_err(|_| "已有导出或代理生成任务")?;
    let clip = load_clip(std::path::Path::new(&dir))?;
    let ff = find_ffmpeg().ok_or("找不到 ffmpeg.exe")?;
    let (s, e) = build_settings(&dir, &edit)?;
    let output_width = proxy_width(&s, height)?;

    let start = (from_sec.max(0.0) * s.fps as f64).floor() as i32;
    let count = (((to_sec.max(0.0) - from_sec.max(0.0)) * s.fps as f64).round() as i32).max(1);
    let out = PathBuf::from(&dir).join(format!("proxy_{:07}.mp4", start));
    // Drop any segment this one will overlap. Baking around the playhead leaves
    // pieces that partly cover each other, and overlapping segments make "which
    // one covers this second" ambiguous.
    let new_from = start as f64 / s.fps as f64;
    let new_to = (start + count) as f64 / s.fps as f64;
    for seg in proxy_segment_list(dir.clone(), s.fps) {
        let a = seg.start;
        let b = seg.start + seg.duration;
        if b > new_from + 1e-3 && a < new_to - 1e-3 && seg.path != out.display().to_string() {
            let _ = std::fs::remove_file(&seg.path);
        }
    }

    let job = ExportJob::new("proxy", None, 1);
    let rendered = mc_engine::render::render_clip_range(
        &clip,
        &ff,
        &out,
        &s,
        &e,
        mc_engine::ffmpeg::VideoFormat::Mp4H264,
        30,
        mc_engine::render::FrameRange { start, count },
        Some(output_width),
        |done, total| job.progress(1, done, total),
    );
    let sum = rendered?;
    Ok(format!("{}|{}", out.display(), sum.frames))
}

pub fn render_proxy(dir: String, edit: String, height: u32) -> Result<String, String> {
    let _render = RENDER_LOCK.try_lock().map_err(|_| "已有导出或代理生成任务")?;
    let clip = load_clip(std::path::Path::new(&dir))?;
    let ff = find_ffmpeg().ok_or("找不到 ffmpeg.exe")?;
    let (s, e) = build_settings(&dir, &edit)?;
    let output_width = proxy_width(&s, height)?;

    let out = PathBuf::from(&dir).join("proxy.mp4");
    // A long take takes minutes here, so it reports progress and can be
    // cancelled the same way an export can.
    let job = ExportJob::new("proxy", None, 1);
    let rendered = mc_engine::render::render_clip_range(
        &clip,
        &ff,
        &out,
        &s,
        &e,
        mc_engine::ffmpeg::VideoFormat::Mp4H264,
        30,
        mc_engine::render::FrameRange::ALL,
        Some(output_width),
        |done, total| job.progress(1, done, total),
    );
    rendered?;
    Ok(out.display().to_string())
}

/// Absolute path of a clip's media file, for <video> playback.
pub fn media_path(dir: String, which: String) -> Result<String, String> {
    let base = PathBuf::from(&dir);
    let name = match which.as_str() {
        "master" => "master.mp4",
        "proxy" => "proxy.mp4",
        "camera" => "camera.mp4",
        _ => return Err(format!("未知媒体: {which}")),
    };
    let p = base.join(name);
    if !p.is_file() {
        return Err(format!("{} 不存在", p.display()));
    }
    Ok(p.display().to_string())
}

pub fn proxy_exists(dir: String) -> bool {
    PathBuf::from(&dir).join("proxy.mp4").is_file()
}

// Only the selected take and quality need an encoder. Keep the child here so
// changing the selection or closing the window can stop a long encode.
static SOURCE_JOB: Mutex<(u64, Option<(std::process::Child, PathBuf)>)> = Mutex::new((0, None));

pub fn next_source_preview() -> u64 {
    let mut job = SOURCE_JOB.lock().unwrap();
    job.0 += 1;
    if let Some((mut child, tmp)) = job.1.take() {
        let _ = child.kill();
        let _ = child.wait();
        let _ = std::fs::remove_file(tmp);
    }
    job.0
}

pub fn source_preview(dir: String, height: u32, id: u64) -> Result<String, String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    let master = PathBuf::from(media_path(dir, "master".into())?);
    let max_w = match height {
        0 => return Ok(master.display().to_string()),
        480 => 854, 720 => 1280,
        _ => return Err("不支持的预览清晰度".into()),
    };
    let meta = master.metadata().map_err(|e| e.to_string())?;
    let modified = meta.modified().map_err(|e| e.to_string())?
        .duration_since(std::time::UNIX_EPOCH).map_err(|e| e.to_string())?.as_nanos();
    let out = master.with_file_name(format!("preview-{height}-{}-{modified}.mp4", meta.len()));
    if out.metadata().is_ok_and(|m| m.len() > 0) { return Ok(out.display().to_string()); }
    let ff = find_ffmpeg().ok_or("找不到 ffmpeg.exe")?;
    let tmp = out.with_extension(format!("{}-{id}.tmp", std::process::id()));
    let scale = format!("fps='if(gt(source_fps,0),min(source_fps,30),30)',scale=w='min(iw,{max_w})':h='min(ih,{height})':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=fast_bilinear,setsar=1");
    {
        let mut job = SOURCE_JOB.lock().unwrap();
        if job.0 != id { return Err("预览已切换".into()); }
        let child = Command::new(ff).creation_flags(0x08004000) // hidden, below normal priority
            .args(["-nostdin", "-loglevel", "error", "-y", "-threads", "2", "-i"]).arg(&master)
            .args(["-map", "0:v:0", "-an", "-filter_threads", "1", "-vf", &scale,
                "-c:v", "libx264", "-threads", "2", "-preset", "ultrafast", "-crf", "23",
                "-g", "8", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-f", "mp4"])
            .arg(&tmp).stderr(Stdio::null()).spawn().map_err(|e| e.to_string())?;
        job.1 = Some((child, tmp.clone()));
    }
    loop {
        std::thread::sleep(Duration::from_millis(75));
        let mut job = SOURCE_JOB.lock().unwrap();
        if job.0 != id { return Err("预览已切换".into()); }
        let child = &mut job.1.as_mut().unwrap().0;
        let result = match child.try_wait() {
            Ok(None) => continue,
            Ok(Some(s)) if s.success() => std::fs::rename(&tmp, &out).map_err(|e| e.to_string()),
            Ok(Some(s)) => Err(format!("预览编码失败 ({s})")),
            Err(e) => { let _ = child.kill(); let _ = child.wait(); Err(e.to_string()) }
        };
        job.1 = None;
        if result.is_err() { let _ = std::fs::remove_file(&tmp); }
        return result.map(|_| out.display().to_string());
    }
}

/// The proxy segment that covers a given output second, as
/// `{"path": ..., "start": <output seconds>}`, or `None` when nothing covers it.
///
/// Segments are named after their first output frame, so the covering one is
/// the last whose name sorts at or before the requested time.
#[derive(Serialize)]
pub struct ProxySegmentDto {
    pub path: String,
    /// Output second the segment starts at.
    pub start: f64,
    /// How long the segment runs, so the caller knows when to switch.
    pub duration: f64,
}

fn proxy_segments(dir: &PathBuf, fps: i32) -> Vec<(i64, PathBuf)> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else { return out };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(rest) = name.strip_prefix("proxy_") else { continue };
        let Some(num) = rest.strip_suffix(".mp4") else { continue };
        let Ok(start) = num.parse::<i64>() else { continue };
        let ok = entry.metadata().map(|m| m.len() > 1024).unwrap_or(false);
        if ok {
            out.push((start, entry.path()));
        }
    }
    out.sort_by_key(|(s, _)| *s);
    let _ = fps;
    out
}

/// Every baked segment, so the UI can tell which stretches are ready.
pub fn proxy_segment_list(dir: String, fps: i32) -> Vec<ProxySegmentDto> {
    let base = PathBuf::from(&dir);
    let fps = fps.max(1);
    let segs = proxy_segments(&base, fps);
    let ff = find_ffmpeg();
    segs.iter()
        .map(|(start, path)| {
            let duration = ff
                .as_ref()
                .map(|f| mc_engine::ffmpeg::media_duration(f, path))
                .unwrap_or(0.0);
            ProxySegmentDto {
                path: path.display().to_string(),
                start: *start as f64 / fps as f64,
                duration,
            }
        })
        .collect()
}

/// The baked segment covering an output second, if one exists.
pub fn proxy_segment_at(dir: String, out_sec: f64, fps: i32) -> Option<ProxySegmentDto> {
    let base = PathBuf::from(&dir);
    let fps = fps.max(1);
    let want = (out_sec.max(0.0) * fps as f64).floor() as i64;
    let (start, path) = proxy_segments(&base, fps)
        .into_iter()
        .filter(|(s, _)| *s <= want)
        .next_back()?;
    let duration = find_ffmpeg()
        .map(|f| mc_engine::ffmpeg::media_duration(&f, &path))
        .unwrap_or(0.0);
    let from = start as f64 / fps as f64;
    // Behind the segment's end means it cannot show this second.
    if duration > 0.0 && out_sec > from + duration {
        return None;
    }
    Some(ProxySegmentDto {
        path: path.display().to_string(),
        start: from,
        duration,
    })
}


// ============================================================
//  Live preview (idle). While recording, the recorder's own sink is used
//  instead - DXGI allows only one duplication per output.
// ============================================================

struct PreviewEng {
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
    sink: mc_engine::recorder::PreviewSink,
    params: Arc<Mutex<Settings>>,
}

static PREVIEW: OnceLock<Mutex<Option<PreviewEng>>> = OnceLock::new();

fn preview() -> &'static Mutex<Option<PreviewEng>> {
    PREVIEW.get_or_init(|| Mutex::new(None))
}

fn cursor_pos() -> mc_engine::Vec2 {
    unsafe {
        let mut p = windows::Win32::Foundation::POINT::default();
        if windows::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut p).is_ok() {
            mc_engine::Vec2::new(p.x as f32, p.y as f32)
        } else {
            mc_engine::Vec2::default()
        }
    }
}

#[derive(Serialize, Clone)]
pub struct MonitorDto {
    pub index: i32,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub primary: bool,
    pub label: String,
}

/// Adopts `rec_*` folders that have a recording but no `meta.json`, which is what
/// a crash or a forced close leaves behind. Without this they exist on disk and
/// are invisible in the library, so the take is effectively lost.
pub fn recover_orphan_clips() -> usize {
    let root = captures_root();
    let Ok(rd) = std::fs::read_dir(&root) else {
        return 0;
    };
    let mon = list_monitors()
        .into_iter()
        .find(|m| m.primary)
        .or_else(|| list_monitors().into_iter().next());
    let Some(mon) = mon else {
        return 0;
    };
    let mut recovered = 0;
    for e in rd.flatten() {
        let dir = e.path();
        if !dir.is_dir() {
            continue;
        }
        let name = dir.file_name().and_then(|s| s.to_str()).unwrap_or("");
        if !name.starts_with("rec_") || dir.join("meta.json").exists() {
            continue;
        }
        let master = dir.join("master.mp4");
        let track = dir.join("track.csv");
        if !master.exists() || !track.exists() {
            continue;
        }
        let duration = find_ffmpeg()
            .map(|ff| mc_engine::ffmpeg::media_duration(&ff, &master))
            .unwrap_or(0.0);
        // The header line is not a frame, and the frame rate has to come from the
        // data: assuming 30 fps for a 60 fps take bends every timestamp in it.
        let frames = std::fs::read_to_string(dir.join("frames.csv"))
            .map(|t| {
                t.lines()
                    .filter(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))
                    .count()
            })
            .unwrap_or(0);
        let fps = if duration > 0.5 && frames > 1 {
            (((frames as f64 - 1.0) / duration).round() as i32).clamp(5, 120)
        } else {
            30
        };
        let meta = format!(
            concat!(
                "{{\n",
                "  \"app\": \"MouseCam\",\n",
                "  \"recovered\": true,\n",
                "  \"complete\": false,\n",
                "  \"pointerInMaster\": 1,\n",
                "  \"monitor\": {{\"x\": {}, \"y\": {}, \"w\": {}, \"h\": {}}},\n",
                "  \"fps\": {},\n",
                "  \"outWidth\": 1080,\n",
                "  \"outHeight\": 608,\n",
                "  \"aspectIdx\": 0,\n",
                "  \"zoom\": 1.0,\n",
                "  \"duration\": {:.6},\n",
                "  \"frames\": {}\n",
                "}}\n"
            ),
            mon.x, mon.y, mon.w, mon.h, fps, duration, frames.max(1)
        );
        if std::fs::write(dir.join("meta.json"), meta).is_ok() {
            recovered += 1;
            mc_engine::mc_warn!(
                "captures",
                "adopted an interrupted recording: {} ({:.1}s)",
                name,
                duration
            );
        }
    }
    recovered
}

pub fn list_monitors() -> Vec<MonitorDto> {
    mc_engine::capture::monitors()
        .into_iter()
        .enumerate()
        .map(|(i, m)| MonitorDto {
            index: i as i32,
            x: m.x,
            y: m.y,
            w: m.w,
            h: m.h,
            primary: m.primary,
            label: format!(
                "\u{5c4f}\u{5e55} {} \u{b7} {}\u{d7}{}{}",
                i + 1,
                m.w,
                m.h,
                if m.primary { " \u{b7} \u{4e3b}" } else { "" }
            ),
        })
        .collect()
}

/// Resolves the requested display, clamped to what actually exists.
fn monitor_rect(which: Option<i32>) -> mc_engine::IRect {
    let list = mc_engine::capture::monitors();
    let i = which.unwrap_or(0).max(0) as usize;
    match list.get(i).or_else(|| list.first()).copied() {
        Some(m) => mc_engine::IRect::new(m.x, m.y, m.w, m.h),
        None => mc_engine::capture::primary_monitor_rect(),
    }
}

pub fn preview_start(edit: String, monitor: Option<i32>) -> Result<(), String> {
    let mut s = Settings::default();
    parse_edit(&edit).cam.apply(&mut s)?;
    s.output_size()?;

    let mon = monitor_rect(monitor);
    if mon.w <= 0 || mon.h <= 0 {
        return Err("无法获取显示器尺寸".into());
    }

    *last_start().lock().unwrap() = (edit.clone(), monitor, None);
    preview_stop();
    mc_engine::hud::start();

    let sink = mc_engine::recorder::new_sink();
    let params = Arc::new(Mutex::new(s));
    let stop = Arc::new(AtomicBool::new(false));

    let sink2 = sink.clone();
    let params2 = params.clone();
    let stop2 = stop.clone();

    let handle = std::thread::Builder::new()
        .name("mc-preview".into())
        .spawn(move || {
            let mut cap = match mc_engine::capture::Capture::open(mon) {
                Ok(c) => c,
                Err(_) => return,
            };
            let mut cam = mc_engine::Camera::new();
            cam.set_screen(mon);

            let mut buf = vec![0u32; (mon.w * mon.h) as usize];
            let mut out: Vec<u32> = Vec::new();
            let mut rs = mc_engine::resample::Resampler::new();
            let mut sprites = mc_engine::cursor::SpriteCache::new();

            let step = 1.0 / 250.0;
            let mut next = Instant::now() + Duration::from_secs_f64(step);
            let mut t_prev = 0.0f64;
            let t0 = Instant::now();
            let pos0 = cursor_pos();
            cam.reset(pos0);
            let mut tick: u64 = 0;
            // The preview path used to be completely silent, so a frozen or black
            // preview left no trace at all. These two counters fix that.
            let mut published: u64 = 0;
            let mut grab_fails: u64 = 0;

            while !stop2.load(Ordering::Relaxed) {
                let t = t0.elapsed().as_secs_f64();
                let mut dt = t - t_prev;
                if dt < 1.0 / 1000.0 {
                    dt = 1.0 / 1000.0;
                }
                if dt > 1.0 / 25.0 {
                    dt = 1.0 / 25.0;
                }
                t_prev = t;
                let pos = cursor_pos();
                let s = params2.lock().unwrap().clone();
                cam.tick(&s, pos, dt);
                tick += 1;

                // capture roughly 15 times a second
                if tick % 16 == 0 && cap.grab(&mut buf) {
                    let r = cam.source_rect();
                    let mut lx = r.x - mon.x;
                    let mut ly = r.y - mon.y;
                    let mut rw = r.w;
                    let mut rh = r.h;
                    if lx < 0 { lx = 0; }
                    if ly < 0 { ly = 0; }
                    if lx + rw > mon.w { rw = mon.w - lx; }
                    if ly + rh > mon.h { rh = mon.h - ly; }
                    if rw >= 4 && rh >= 4 {
                        mc_engine::hud::set_frame(
                            Some(mc_engine::IRect::new(lx + mon.x, ly + mon.y, rw, rh)),
                            Some(mon),
                            &format!("{}×{}", rw, rh),
                        );
                        let pw = 1080i32.min(rw) & !1;
                        let ph = ((pw as f32 * rh as f32 / rw as f32).round() as i32).max(2) & !1;
                        out.resize((pw * ph) as usize, 0);
                        published += 1;
                        if published % 90 == 0 {
                            mc_engine::mc_debug!("preview", "{} frames published, crop {}x{}", published, rw, rh);
                        }
                        rs.prep(lx as f32, ly as f32, rw as f32, rh as f32, pw, ph);
                        rs.run(&buf, mon.w, mon.h, &mut out, pw);

                        if let Some(spr) = sprites.get() {
                            let sc = pw as f32 / rw as f32;
                            mc_engine::cursor::draw(
                                &mut out, pw, ph,
                                (pos.x - r.x as f32) * sc,
                                (pos.y - r.y as f32) * sc,
                                sc, spr,
                            );
                        }
                        if let Ok(mut g) = sink2.lock() {
                            *g = Some(mc_engine::recorder::PreviewShot {
                                w: pw as u32,
                                h: ph as u32,
                                px: out.clone(),
                            });
                            // A frame counter alone cannot tell "producing" from "producing black".
                            // Sample the output so a black preview says so in the log.
                            if published % 45 == 0 {
                                let step = (out.len() / 512).max(4);
                                let sum: u64 = out.iter().step_by(step).map(|&v| (v >> 16 & 0xFF) as u64
                                    + (v >> 8 & 0xFF) as u64 + (v & 0xFF) as u64).sum();
                                let n = (out.len() / step).max(1) as u64;
                                let luma = sum / (n * 3);
                                if luma < 6 {
                                    mc_engine::mc_warn!("preview", "published frame {} is BLACK (luma {})", published, luma);
                                } else {
                                    mc_engine::mc_debug!("preview", "frame {} luma {} crop {}x{}", published, luma, rw, rh);
                                }
                            }
                        }
                    }
                } else if tick % 16 == 0 {
                    grab_fails += 1;
                    if grab_fails % 20 == 1 {
                        mc_engine::mc_warn!("preview", "capture grab failed ({} times)", grab_fails);
                    }
                }
                let now = Instant::now();
                if now < next {
                    std::thread::sleep(next - now);
                }
                next += Duration::from_secs_f64(step);
                if Instant::now() > next + Duration::from_millis(100) {
                    next = Instant::now();
                }
            }
        })
        .map_err(|e| format!("启动预览线程失败: {e}"))?;

    *preview().lock().unwrap() = Some(PreviewEng {
        stop,
        handle: Some(handle),
        sink,
        params,
    });
    Ok(())
}

pub fn preview_stop() {
    mc_engine::hud::set_rect(None, "");
    let eng = preview().lock().unwrap().take();
    if let Some(mut e) = eng {
        e.stop.store(true, Ordering::Relaxed);
        if let Some(h) = e.handle.take() {
            let _ = h.join();
        }
    }
}

pub fn preview_set_params(edit: String) -> Result<(), String> {
    let mut s = Settings::default();
    parse_edit(&edit).cam.apply(&mut s)?;
    s.output_size()?;
    // Global recording hotkeys use this even when the preview is stopped.
    last_start().lock().unwrap().0 = edit;
    let g = preview().lock().unwrap();
    if let Some(e) = g.as_ref() {
        *e.params.lock().unwrap() = s;
    }
    Ok(())
}

/// Latest follow-cam frame as a JPEG data URL (works while recording too).
pub fn preview_frame() -> Result<String, String> {
    let shot = preview_shot()?;
    encode_jpeg(&shot.px, shot.w, shot.h, 82)
}

pub fn hud_set(enabled: bool) {
    mc_engine::hud::set_enabled(enabled);
    if enabled {
        mc_engine::hud::start();
    } else {
        mc_engine::hud::set_rect(None, "");
    }
}

pub fn hud_get() -> bool {
    mc_engine::hud::enabled()
}

pub fn hud_set_config(thickness: i32, label: bool, brackets: bool) {
    mc_engine::hud::set_config(mc_engine::hud::HudConfig {
        thickness: thickness.clamp(1, 8),
        show_label: label,
        brackets,
    });
}

pub fn hud_get_config() -> (i32, bool, bool) {
    let c = mc_engine::hud::config();
    (c.thickness, c.show_label, c.brackets)
}

pub fn preview_active() -> bool {
    if session().lock().unwrap().is_some() {
        return true;
    }
    preview().lock().unwrap().is_some()
}

/// Decode size for one still: never above the source, never so small that the
/// requested output would have to be upscaled.
fn still_decode_size(
    mon: &mc_engine::IRect,
    kind: &str,
    rect: &mc_engine::IRect,
    max_w: u32,
) -> (i32, i32) {
    let even = |v: f32| ((v.round() as i32).max(2)) & !1;
    let mut w = if kind == "crop" {
        let frac = (rect.w.min(mon.w).max(1) as f32) / mon.w as f32;
        (max_w as f32 / frac).min(mon.w as f32)
    } else {
        max_w as f32
    };
    w = w.clamp(320.0, mon.w as f32);
    let d_w = even(w).min(mon.w & !1);
    let d_h = even(d_w as f32 * mon.h as f32 / mon.w as f32).min(mon.h & !1);
    (d_w, d_h)
}


// ============================================================
//  Global hotkeys: Ctrl+Alt+R or F9 toggles recording, so a take can be
//  started without bringing the window forward.
// ============================================================

fn last_start() -> &'static Mutex<(String, Option<i32>, Option<bool>)> {
    static LAST: OnceLock<Mutex<(String, Option<i32>, Option<bool>)>> = OnceLock::new();
    LAST.get_or_init(|| Mutex::new((String::new(), None, None)))
}

static HOTKEYS: OnceLock<Mutex<Option<HotkeyThread>>> = OnceLock::new();
static HOTKEY_FLAGS: OnceLock<Mutex<(bool, bool)>> = OnceLock::new();

struct HotkeyThread {
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

fn hotkeys() -> &'static Mutex<Option<HotkeyThread>> {
    HOTKEYS.get_or_init(|| Mutex::new(None))
}

fn hotkey_flags() -> &'static Mutex<(bool, bool)> {
    HOTKEY_FLAGS.get_or_init(|| Mutex::new((false, false)))
}

/// (Ctrl+Alt+R registered, F9 registered)
pub fn hotkey_status() -> (bool, bool) {
    *hotkey_flags().lock().unwrap()
}

fn toggle_recording() {
    let recording = session().lock().unwrap().is_some();
    if recording {
        let _ = record_stop();
    } else {
        let (edit, mon, hw) = last_start().lock().unwrap().clone();
        let _ = record_start(edit, mon, hw, None, None, None, None);
    }
}

pub fn hotkeys_start() {
    if hotkeys().lock().unwrap().is_some() {
        return;
    }
    let stop = Arc::new(AtomicBool::new(false));
    let stop2 = stop.clone();

    let handle = std::thread::Builder::new()
        .name("mc-hotkeys".into())
        .spawn(move || unsafe {
            use windows::Win32::UI::Input::KeyboardAndMouse::{
                RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT,
            };
            use windows::Win32::UI::WindowsAndMessaging::{PeekMessageW, MSG, PM_REMOVE, WM_HOTKEY};

            const ID_COMBO: i32 = 0xA1;
            const ID_F9: i32 = 0xA2;

            let a = RegisterHotKey(
                None,
                ID_COMBO,
                MOD_CONTROL | MOD_ALT | MOD_NOREPEAT,
                0x52, // 'R'
            )
            .is_ok();
            let b = RegisterHotKey(None, ID_F9, MOD_NOREPEAT, 0x78).is_ok();
            *hotkey_flags().lock().unwrap() = (a, b);

            while !stop2.load(Ordering::Relaxed) {
                let mut msg = MSG::default();
                while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                    if msg.message == WM_HOTKEY {
                        let id = msg.wParam.0 as i32;
                        if id == ID_COMBO || id == ID_F9 {
                            toggle_recording();
                        }
                    }
                }
                std::thread::sleep(Duration::from_millis(12));
            }

            let _ = UnregisterHotKey(None, ID_COMBO);
            let _ = UnregisterHotKey(None, ID_F9);
        })
        .ok();

    *hotkeys().lock().unwrap() = Some(HotkeyThread { stop, handle });
}

pub fn hotkeys_stop() {
    let t = hotkeys().lock().unwrap().take();
    if let Some(mut t) = t {
        t.stop.store(true, Ordering::Relaxed);
        if let Some(h) = t.handle.take() {
            let _ = h.join();
        }
    }
}

/// Whether the GPU encoder can actually be used here.
pub fn nvenc_available() -> bool {
    match find_ffmpeg() {
        Some(ff) => mc_engine::ffmpeg::nvenc_available(&ff),
        None => false,
    }
}

/// (effective output dir, configured dir or "" for the default, hw, hud)
/// The saved capture preferences: audio switches live here because they belong
/// to the act of recording, not to how a clip is later framed.
pub fn audio_prefs() -> (bool, bool) {
    let st = settings();
    (st.audio_system, st.audio_mic)
}

pub fn app_settings() -> (String, String, bool, bool, bool, bool, bool) {
    let st = settings();
    let effective = captures_root().display().to_string();
    (
        effective,
        st.captures_dir.unwrap_or_default(),
        st.hw_encode,
        st.hud_default,
        st.verbose,
        st.audio_system,
        st.audio_mic,
    )
}

pub fn set_app_settings(
    captures_dir: String,
    hw: bool,
    hud: bool,
    verbose: bool,
    audio_system: bool,
    audio_mic: bool,
) -> Result<(), String> {
    // Saves used to succeed with an unusable folder, and the failure only showed
    // up later as "创建目录失败" when recording started. Refuse it here instead.
    let trimmed = captures_dir.trim();
    if !trimmed.is_empty() {
        let p = PathBuf::from(trimmed);
        std::fs::create_dir_all(&p).map_err(|e| format!("无法创建该文件夹: {e}"))?;
        if !writable(&p) {
            return Err(format!("该文件夹不可写: {}", p.display()));
        }
    }
    set_settings(captures_dir, hw, hud, verbose, audio_system, audio_mic)
        .map_err(|e| e)
        .inspect(|_| mc_engine::log::set_verbose(verbose))
}
