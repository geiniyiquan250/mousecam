//! Recording / re-render parameters. Mirrors the C++ `Settings` subset that the
//! offline renderer needs.

pub const ASPECTS: [(&str, f32); 6] = [
    ("16:9", 16.0 / 9.0),
    ("9:16", 9.0 / 16.0),
    ("1:1", 1.0),
    ("4:3", 4.0 / 3.0),
    ("21:9", 21.0 / 9.0),
    ("3:2", 3.0 / 2.0),
];

pub const CUSTOM_ASPECT: usize = ASPECTS.len();
pub const MAX_OUTPUT_SIDE: i32 = 8192;
pub const MAX_OUTPUT_PIXELS: i64 = 16_777_216;

pub fn aspect_value(idx: usize) -> f32 {
    ASPECTS.get(idx).map(|a| a.1).unwrap_or(ASPECTS[0].1)
}

#[derive(Clone, Debug)]
pub struct Settings {
    pub fps: i32,
    pub out_width: i32,
    pub aspect_idx: usize,
    pub custom_aspect: [f64; 2],
    pub zoom: f32,
    pub speed_expand: f32,
    pub speed_threshold: f32,
    pub smooth: f32,
    pub speed_resp: f32,
    pub follow_hz: f32,
    pub lookahead_ms: f32,
    /// Soft dead zone as a fraction of the resting viewport width. While the
    /// pointer stays inside it the camera does not move at all, which is what
    /// keeps a small circling gesture from swinging the whole frame.
    pub dead_zone: f32,
    /// Zero-phase smoothing applied to the pointer drawn into the export, in ms.
    /// 0 draws the recorded positions untouched. The recording itself keeps the
    /// raw track, so this is a look applied at render time and can be re-tuned on
    /// a clip that has already been recorded.
    pub cursor_smooth_ms: f32,
    /// draw a ring that expands from each left click
    pub click_ring: bool,
    pub clamp_to_screen: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            fps: 30,
            out_width: 1080,
            aspect_idx: 0,
            custom_aspect: [16.0, 9.0],
            zoom: 1.0,
            speed_expand: 1.2,
            speed_threshold: 3400.0,
            smooth: 66.0,
            speed_resp: 35.0,
            follow_hz: 1.0,
            lookahead_ms: 60.0,
            dead_zone: 0.07,
            cursor_smooth_ms: 60.0,
            click_ring: true,
            clamp_to_screen: true,
        }
    }
}

impl Settings {
    pub fn aspect_value(&self) -> f32 {
        if self.aspect_idx == CUSTOM_ASPECT {
            (self.custom_aspect[0] / self.custom_aspect[1]) as f32
        } else {
            aspect_value(self.aspect_idx)
        }
    }

    pub fn output_size(&self) -> Result<(i32, i32), String> {
        self.output_size_for_width(self.out_width)
    }

    /// Validate before casting a height or allocating any frame buffers.
    /// The limits are an application memory budget, not encoder capabilities.
    pub fn output_size_for_width(&self, width: i32) -> Result<(i32, i32), String> {
        if self.aspect_idx > CUSTOM_ASPECT {
            return Err("未知画面比例".into());
        }
        let h = if self.aspect_idx == CUSTOM_ASPECT {
            let [w, h] = self.custom_aspect;
            if !w.is_finite() || !h.is_finite() || w <= 0.0 || h <= 0.0 {
                return Err("自定义比例的宽和高必须是有限正数".into());
            }
            let ratio = w / h;
            if !ratio.is_finite() || ratio <= 0.0 || !self.aspect_value().is_finite()
                || self.aspect_value() <= 0.0
            {
                return Err("自定义比例超出支持范围".into());
            }
            (width as f64 / ratio).round()
        } else {
            // Preserve the original preset rounding, including 1080 -> 608.
            (width as f32 / self.aspect_value()).round() as f64
        };
        if !(16..=MAX_OUTPUT_SIDE).contains(&width) || !h.is_finite()
            || h < 16.0 || h > MAX_OUTPUT_SIDE as f64
        {
            return Err(format!("输出宽高须在 16～{MAX_OUTPUT_SIDE} 像素之间，请调整宽度或比例"));
        }
        let (w, h) = (width & !1, (h as i32) & !1);
        if i64::from(w) * i64::from(h) > MAX_OUTPUT_PIXELS {
            return Err("输出总像素不能超过 16,777,216，请减小宽度或调整比例".into());
        }
        Ok((w, h))
    }

    /// One Euro parameters derived from the two UI sliders.
    pub fn euro_params(&self) -> (f32, f32) {
        let t = (self.smooth / 100.0).clamp(0.0, 1.0);
        let min_cutoff = 10f32.powf(0.70 - 1.40 * t);
        let r = (self.speed_resp / 100.0).clamp(0.0, 1.0);
        let beta = (0.055 * r * r / 0.1225).max(0.0);
        (min_cutoff, beta)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_dimensions_and_preset_rounding() {
        let mut s = Settings::default();
        for (idx, (_, ratio)) in ASPECTS.iter().enumerate() {
            s.aspect_idx = idx;
            for width in [854, 1080, 1280, 1440, 1920, 2560] {
                s.out_width = width;
                assert_eq!(s.output_size().unwrap(),
                    (width, ((width as f32 / ratio).round() as i32) & !1));
            }
        }
        s.aspect_idx = CUSTOM_ASPECT;
        s.out_width = 1080;
        for (pair, height) in [([5.0, 4.0], 864), ([4.0, 5.0], 1350),
            ([2.39, 1.0], 452), ([32.0, 18.0], 608), ([2.39e-12, 1e-12], 452)]
        {
            s.custom_aspect = pair;
            assert_eq!(s.output_size().unwrap(), (1080, height));
        }
        for pair in [[0.0, 1.0], [-1.0, 1.0], [f64::NAN, 1.0],
            [1.0, f64::INFINITY], [1e300, 1e-300], [1.0, 10000.0], [10000.0, 1.0]]
        {
            s.custom_aspect = pair;
            assert!(s.output_size().is_err(), "{pair:?}");
        }
        s.custom_aspect = [1.0, 1.0];
        assert_eq!(s.output_size_for_width(4096).unwrap(), (4096, 4096));
        assert!(s.output_size_for_width(4098).is_err());
        assert!(s.output_size_for_width(8193).is_err());
        assert!(s.output_size_for_width(15).is_err());
    }
}
