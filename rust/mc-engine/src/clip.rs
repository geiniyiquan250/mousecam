//! A recorded clip on disk: `master.mp4` + `track.csv` + `meta.json`.

use crate::camera::IRect;
use crate::ffmpeg::media_duration;
use crate::settings::Settings;
use crate::track::{load_track, TrackPt};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug)]
pub struct ClipInfo {
    pub dir: PathBuf,
    pub master: PathBuf,
    /// 0.2+ paints the pointer into the master take.
    pub pointer_in_master: bool,
    pub mon: IRect,
    pub fps: i32,
    pub frame_count: i32,
    pub duration: f64,
    pub track: Vec<TrackPt>,
    /// camera tick index used for each output frame (empty for older clips)
    pub frame_ticks: Vec<u32>,
}

fn json_num(s: &str, key: &str) -> Option<f64> {
    let pat = format!("\"{}\"", key);
    let p = s.find(&pat)?;
    let rest = &s[p + pat.len()..];
    let c = rest.find(':')?;
    let v = rest[c + 1..].trim_start();
    let end = v
        .find(|ch: char| {
            !(ch.is_ascii_digit() || ch == '-' || ch == '+' || ch == '.' || ch == 'e' || ch == 'E')
        })
        .unwrap_or(v.len());
    v[..end].parse().ok()
}

fn json_i32(s: &str, key: &str, def: i32) -> i32 {
    json_num(s, key).map(|v| v as i32).unwrap_or(def)
}

fn parse_monitor(meta: &str) -> Option<IRect> {
    let p = meta.find("\"monitor\"")?;
    let b = meta[p..].find('{')? + p;
    let e = meta[b..].find('}')? + b;
    let block = &meta[b..e];
    Some(IRect::new(
        json_num(block, "x")? as i32,
        json_num(block, "y")? as i32,
        json_num(block, "w")? as i32,
        json_num(block, "h")? as i32,
    ))
}

/// 0.2 added cursorSmoothMs at the same time it started recording the pointer
/// into master. Older clips have neither and need an editor-side reconstruction.
fn meta_has_pointer(meta: &str) -> bool {
    // Explicit flag first: `recover_orphan_clips` writes a minimal meta, so
    // inferring from an unrelated field would call a recovered 0.2+ take
    // "pointer-free" and the export would draw a second arrow on it.
    if let Some(v) = crate::clip::json_num(meta, "pointerInMaster") {
        return v != 0.0;
    }
    // Older takes predate the flag; cursorSmoothMs shipped with the same change
    // that started painting the pointer into master.
    meta.contains("\"cursorSmoothMs\"")
}

fn aspect_from_ratio(w: i32, h: i32) -> i32 {
    if h <= 0 {
        return 0;
    }
    let a = w as f32 / h as f32;
    let mut best = 0;
    let mut bd = f32::MAX;
    for (i, (_, v)) in crate::settings::ASPECTS.iter().enumerate() {
        let d = (a - v).abs();
        if d < bd {
            bd = d;
            best = i as i32;
        }
    }
    best
}

/// Locates ffmpeg: env override, next to the binary, or in a sibling `dist/`.
pub fn find_ffmpeg() -> Option<PathBuf> {
    // Resolved once: this is called from every still/bake/export.
    static CACHED: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    CACHED.get_or_init(find_ffmpeg_uncached).clone()
}

fn find_ffmpeg_uncached() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("MC_FFMPEG") {
        let pb = PathBuf::from(p);
        if pb.is_file() {
            return Some(pb);
        }
    }
    let exe = std::env::current_exe().ok()?;
    let mut dir = exe.parent()?.to_path_buf();
    for _ in 0..6 {
        for cand in ["ffmpeg.exe", "dist/ffmpeg.exe", "bin/ffmpeg.exe", "tools/ffmpeg.exe"] {
            let p = dir.join(cand);
            if p.is_file() {
                return Some(p);
            }
        }
        if !dir.pop() {
            break;
        }
    }
    // PATH
    if let Ok(paths) = std::env::var("PATH") {
        for d in std::env::split_paths(&paths) {
            let p = d.join("ffmpeg.exe");
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

pub fn load_clip(dir: &Path) -> Result<ClipInfo, String> {
    let meta_path = dir.join("meta.json");
    let meta = std::fs::read_to_string(&meta_path)
        .map_err(|e| format!("读取 {} 失败: {e}", meta_path.display()))?;

    let mon = parse_monitor(&meta).ok_or_else(|| "meta.json 里没有有效的显示器矩形".to_string())?;
    if mon.w <= 0 || mon.h <= 0 {
        return Err("meta.json 里的显示器矩形无效".into());
    }

    let mut fps = json_i32(&meta, "fps", 30);
    if fps < 5 {
        fps = 30;
    }

    let track_path = dir.join("track.csv");
    let track = load_track(&track_path)
        .map_err(|e| format!("读取 {} 失败: {e}", track_path.display()))?;
    if track.is_empty() {
        return Err("track.csv 为空".into());
    }

    let master = dir.join("master.mp4");

    // Prefer what the recorder wrote. Probing costs a whole ffmpeg process
    // launch and used to happen on every still/bake.
    let recorded_dur = json_f64(&meta, "duration", 0.0);
    let recorded_frames = json_i32(&meta, "frames", 0);

    let duration = if recorded_dur > 0.0 {
        recorded_dur
    } else {
        let probed = match find_ffmpeg() {
            Some(ff) => memo_duration(&ff, &master),
            None => 0.0,
        };
        if probed > 0.0 {
            probed
        } else {
            track.last().map(|p| p.t).unwrap_or(0.0)
        }
    };

    let frame_count = if recorded_frames > 0 {
        recorded_frames
    } else {
        ((duration * fps as f64).round() as i32).max(1)
    };

    let mut frame_ticks: Vec<u32> = Vec::new();
    if let Ok(txt) = std::fs::read_to_string(dir.join("frames.csv")) {
        for line in txt.lines() {
            let l = line.trim();
            if l.is_empty() || l.starts_with('#') {
                continue;
            }
            if let Some((_, v)) = l.split_once(',') {
                if let Ok(v) = v.trim().parse::<u32>() {
                    frame_ticks.push(v);
                }
            }
        }
    }

    Ok(ClipInfo {
        dir: dir.to_path_buf(),
        master,
        pointer_in_master: meta_has_pointer(&meta),
        mon,
        fps,
        frame_count,
        duration,
        track,
        frame_ticks,
    })
}

/// Settings as recorded, with the edit list applied on top.
pub fn settings_from_meta(dir: &Path) -> Result<Settings, String> {
    let meta = std::fs::read_to_string(dir.join("meta.json"))
        .map_err(|e| format!("读取 meta.json 失败: {e}"))?;
    settings_from_meta_text(&meta)
}

fn settings_from_meta_text(meta: &str) -> Result<Settings, String> {
    let mut s = Settings::default();
    s.fps = json_i32(&meta, "fps", 30).max(5);
    s.out_width = json_i32(&meta, "outWidth", 1280).max(16);
    s.aspect_idx = json_i32(
        &meta,
        "aspectIdx",
        aspect_from_ratio(
            json_i32(&meta, "outWidth", 1280),
            json_i32(&meta, "outHeight", 720),
        ),
    ) as usize;
    if s.aspect_idx > crate::settings::CUSTOM_ASPECT {
        s.aspect_idx = 0;
    }
    let pair = [json_num(meta, "aspectWidth"), json_num(meta, "aspectHeight")];
    if let [Some(w), Some(h)] = pair {
        if w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0 {
            s.custom_aspect = [w, h];
        } else if s.aspect_idx == crate::settings::CUSTOM_ASPECT {
            return Err("meta.json 的自定义比例无效".into());
        }
    } else if s.aspect_idx == crate::settings::CUSTOM_ASPECT {
        return Err("meta.json 的自定义比例缺少宽或高".into());
    }
    s.zoom = json_num(&meta, "zoom").unwrap_or(1.0) as f32;
    s.speed_expand = json_num(&meta, "speedExpand").unwrap_or(1.5) as f32;
    s.speed_threshold = json_num(&meta, "speedThreshold").unwrap_or(1500.0) as f32;
    s.smooth = json_num(&meta, "smooth").unwrap_or(55.0) as f32;
    s.speed_resp = json_num(&meta, "speedResp").unwrap_or(35.0) as f32;
    s.follow_hz = json_num(&meta, "followHz").unwrap_or(2.2) as f32;
    s.lookahead_ms = json_num(&meta, "lookaheadMs").unwrap_or(60.0) as f32;
    // These were written but never read back, so re-opening a take silently
    // replaced them with whatever the UI had on its sliders.
    if let Some(v) = json_num(&meta, "deadZone") {
        s.dead_zone = (v as f32).clamp(0.0, 0.25);
    }
    if let Some(v) = json_num(&meta, "cursorSmoothMs") {
        s.cursor_smooth_ms = (v as f32).clamp(0.0, 250.0);
    }
    if let Some(v) = json_num(&meta, "clickRing") {
        s.click_ring = v != 0.0;
    }
    s.output_size()?;
    Ok(s)
}

/// `media_duration` spawns ffmpeg, so remember the answer per file. Keyed on
/// path + size + mtime so a re-recorded clip is re-probed.
fn memo_duration(ffmpeg: &Path, file: &Path) -> f64 {
    use std::collections::HashMap;
    use std::sync::Mutex;
    use std::sync::OnceLock;

    static CACHE: OnceLock<Mutex<HashMap<String, f64>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));

    let md = std::fs::metadata(file).ok();
    let key = format!(
        "{}|{}|{:?}",
        file.display(),
        md.as_ref().map(|m| m.len()).unwrap_or(0),
        md.as_ref().and_then(|m| m.modified().ok())
    );

    if let Ok(g) = cache.lock() {
        if let Some(v) = g.get(&key) {
            return *v;
        }
    }
    let d = crate::ffmpeg::media_duration(ffmpeg, file);
    if d > 0.0 {
        if let Ok(mut g) = cache.lock() {
            g.insert(key, d);
        }
    }
    d
}

/// Reads a float field out of meta.json without pulling in serde.
pub fn json_f64(text: &str, key: &str, dflt: f64) -> f64 {
    let pat = format!("\"{key}\"");
    let Some(i) = text.find(&pat) else { return dflt };
    let rest = &text[i + pat.len()..];
    let Some(colon) = rest.find(':') else { return dflt };
    let tail = rest[colon + 1..].trim_start();
    let end = tail
        .find(|c: char| c != '-' && c != '+' && c != '.' && !c.is_ascii_digit() && c != 'e' && c != 'E')
        .unwrap_or(tail.len());
    tail[..end].trim().parse::<f64>().unwrap_or(dflt)
}

#[cfg(test)]
mod tests {
    use super::meta_has_pointer;

    #[test]
    fn custom_meta_round_trip_and_old_presets() {
        for pair in [[2.39, 1.0], [32.0, 18.0], [2.39e-12, 1e-12]] {
            let meta = format!(r#"{{"aspectIdx":6,"outWidth":1080,"aspectWidth":{},"aspectHeight":{}}}"#,
                pair[0], pair[1]);
            let s = super::settings_from_meta_text(&meta).unwrap();
            assert_eq!(s.aspect_idx, crate::settings::CUSTOM_ASPECT);
            assert_eq!(s.custom_aspect, pair);
        }
        for meta in [r#"{"aspectIdx":6}"#, r#"{"aspectIdx":6,"aspectWidth":5}"#,
            r#"{"aspectIdx":6,"aspectWidth":5,"aspectHeight":0}"#,
            r#"{"aspectIdx":6,"aspectWidth":1e300,"aspectHeight":1e-300}"#]
        {
            assert!(super::settings_from_meta_text(meta).is_err(), "{meta}");
        }
        let old = super::settings_from_meta_text(r#"{"outWidth":1080,"outHeight":1080}"#).unwrap();
        assert_eq!(old.aspect_idx, 2);
        let preset = super::settings_from_meta_text(r#"{"aspectIdx":0,"aspectWidth":0}"#).unwrap();
        assert_eq!(preset.aspect_idx, 0);
        assert_eq!(preset.custom_aspect, [16.0, 9.0]);
    }

    #[test]
    fn detects_pointer_recorded_into_master() {
        assert!(meta_has_pointer(r#"{"cursorSmoothMs": 60.0}"#));
        assert!(!meta_has_pointer(r#"{"app":"MouseCam"}"#));
    }

    /// A recovered take writes a minimal meta with no cursorSmoothMs, but it is
    /// a current take and its master does contain the pointer.
    #[test]
    fn explicit_flag_wins_over_inference() {
        assert!(meta_has_pointer(r#"{"pointerInMaster": 1}"#));
        assert!(!meta_has_pointer(r#"{"pointerInMaster": 0}"#));
        assert!(meta_has_pointer(r#"{"pointerInMaster": 1, "recovered": true}"#));
    }
}
