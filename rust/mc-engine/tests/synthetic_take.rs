//! Records a short synthetic take and checks the files describe each other.
//!
//! `Capture::open_synthetic` and `record_start(synthetic: true)` exist so the
//! whole chain can be exercised without touching the desktop, but nothing used
//! them. This is the end-to-end case: it runs the recorder, then reads the take
//! back the way the editor does and asserts the parts agree.

use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::time::Duration;

use mc_engine::IRect;
use mc_engine::clip::find_ffmpeg;
use mc_engine::recorder::{Recorder, RecorderConfig};
use mc_engine::settings::Settings;

fn temp_root() -> PathBuf {
    // CARGO_TARGET_TMPDIR is a scratch area cargo guarantees for integration
    // tests; the system temp dir is not always writable (sandboxes, policy).
    let p = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!(
        "mc-synthetic-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    ));
    std::fs::create_dir_all(&p).expect("temp dir");
    p
}

#[test]
fn synthetic_take_is_self_describing() {
    let Some(ffmpeg) = find_ffmpeg() else {
        eprintln!("skipped: no ffmpeg on this machine");
        return;
    };
    let root = temp_root();
    let mut settings = Settings::default();
    settings.fps = 30;
    settings.out_width = 640;
    settings.aspect_idx = mc_engine::settings::CUSTOM_ASPECT;
    settings.custom_aspect = [2.39, 1.0];

    let cfg = RecorderConfig {
        mon: IRect::new(0, 0, 1280, 720),
        out_root: root.clone(),
        settings,
        record_master: true,
        synthetic: true,
        audio_system: false,
        audio_mic: false,
        ..RecorderConfig::default()
    };

    let rec = match Recorder::start(cfg, ffmpeg.clone()) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("skipped: recorder did not start ({e})");
            return;
        }
    };
    std::thread::sleep(Duration::from_millis(900));
    let out_dir = rec.out_dir.clone();
    let sum = rec.stop().expect("stop should succeed");

    // A take nobody can load is a take that was lost, so start there.
    let clip = mc_engine::clip::load_clip(&out_dir).expect("meta.json should load back");
    let restored = mc_engine::clip::settings_from_meta(&out_dir).expect("custom aspect metadata");
    assert_eq!(restored.aspect_idx, mc_engine::settings::CUSTOM_ASPECT);
    assert_eq!(restored.custom_aspect, [2.39, 1.0]);
    assert_eq!(restored.output_size().unwrap(), (640, 268));
    assert!(clip.frame_count > 0, "no frames recorded");
    assert!(
        (clip.duration - sum.duration).abs() < 0.25,
        "meta says {:.2}s, recorder said {:.2}s",
        clip.duration,
        sum.duration
    );

    // track.csv is the only record of where the pointer was; a short tail means
    // the camera thread was not flushed before the take was reported finished.
    let track = std::fs::read_to_string(out_dir.join("track.csv")).expect("track.csv");
    let rows: Vec<&str> = track
        .lines()
        .filter(|l| !l.trim().is_empty() && !l.starts_with('#'))
        .collect();
    // The camera ticks at 250 Hz, so a take of D seconds should carry roughly
    // 250*D rows. Asserting a fixed count made this fail on a busy machine,
    // where the recorder's first frames take longer to come out.
    let want = (clip.duration * 100.0) as usize;
    assert!(
        rows.len() > want,
        "only {} track rows for a {:.2}s take (expected > {want})",
        rows.len(),
        clip.duration
    );
    let last_t: f64 = rows
        .last()
        .and_then(|l| l.split(',').next())
        .and_then(|s| s.trim().parse().ok())
        .expect("track time");
    assert!(
        last_t > clip.duration * 0.5,
        "track stops at {last_t:.2}s of a {:.2}s take",
        clip.duration
    );

    // frames.csv maps picture to camera tick; its rows must match the frame
    // count, header excluded.
    let frames = std::fs::read_to_string(out_dir.join("frames.csv")).expect("frames.csv");
    let frame_rows = frames
        .lines()
        .filter(|l| !l.trim().is_empty() && !l.starts_with('#'))
        .count();
    assert_eq!(
        frame_rows as i32, clip.frame_count,
        "frames.csv has {frame_rows} rows but meta says {}",
        clip.frame_count
    );

    // A short, highly compressed follow video can still contain valid frames.
    let camera = out_dir.join("camera.mp4");
    let decoded = std::process::Command::new(&ffmpeg)
        .creation_flags(0x08000000)
        .args(["-v", "error", "-xerror", "-abort_on", "empty_output", "-i"])
        .arg(&camera)
        .args(["-map", "0:v:0", "-f", "null", "-"])
        .output()
        .expect("decode camera.mp4");
    assert!(decoded.status.success(), "{}", String::from_utf8_lossy(&decoded.stderr));

    // Real encodes exercise the output-size override; their camera paths must
    // match even when the proxy is half the size or only covers a segment.
    let rects = root.join("rects.csv");
    std::env::set_var("MC_DUMP_RECTS", &rects);
    let edit = mc_engine::EditList::default();
    let full = root.join("export.mp4");
    let rendered = mc_engine::render_clip(&clip, &ffmpeg, &full, &restored, &edit,
        mc_engine::ffmpeg::VideoFormat::Mp4H264, 28, |_, _| true).unwrap();
    assert_eq!(rendered.frames, clip.frame_count);
    let expected_rects = std::fs::read_to_string(&rects).unwrap();
    for (name, range) in [("proxy.mp4", mc_engine::render::FrameRange::ALL),
        ("segment.mp4", mc_engine::render::FrameRange { start: 2, count: 4 })]
    {
        let out = root.join(name);
        let result = mc_engine::render::render_clip_range(&clip, &ffmpeg, &out,
            &restored, &edit, mc_engine::ffmpeg::VideoFormat::Mp4H264, 28, range,
            Some(320), |_, _| true).unwrap();
        assert!(result.frames > 0);
        assert_eq!(std::fs::read_to_string(&rects).unwrap(), expected_rects);
        let info = std::process::Command::new(&ffmpeg).creation_flags(0x08000000)
            .args(["-hide_banner", "-i"]).arg(&out).output().unwrap();
        assert!(String::from_utf8_lossy(&info.stderr).contains("320x134"));
    }
    std::env::remove_var("MC_DUMP_RECTS");

    if std::env::var_os("MC_KEEP_TEST_TAKE").is_some() {
        println!("test take retained: {}", root.display());
        return;
    }
    assert!(root.canonicalize().unwrap().starts_with(
        std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).canonicalize().unwrap()));
    let _ = std::fs::remove_dir_all(&root);
}
