//! 离屏取证落盘：RGBA(top-down) → 不透明 RGB PNG，一次写到位。
//! 返回真实扩展名，避免 BMP→PNG 中间产物与上一轮目检素材混用。

use std::io::Write;
use std::path::Path;

/// Read one RGB triplet from an RGBA image when the coordinates are in bounds.
pub fn pixel_rgb(px: &[u8], width: u32, height: u32, x: u32, y: u32) -> Option<[u8; 3]> {
    if x >= width || y >= height { return None; }
    let offset = (y as usize).checked_mul(width as usize)?.checked_add(x as usize)?.checked_mul(4)?;
    let pixel = px.get(offset..offset.checked_add(3)?)?;
    Some([pixel[0], pixel[1], pixel[2]])
}

pub fn rgb_near(actual: [u8; 3], expected: [u8; 3], tolerance: i32) -> bool {
    actual.iter().zip(expected).all(|(actual, expected)| (*actual as i32 - expected as i32).abs() <= tolerance)
}

pub fn has_contrast_pixel(
    px: &[u8], width: u32, height: u32, y0: u32, y1: u32, x0: u32, x1: u32,
    background: [u8; 3], minimum_deviation: i32,
) -> bool {
    for y in y0..y1.min(y0.saturating_add(400)).min(height) {
        for x in x0..x1.min(x0.saturating_add(1200)).min(width) {
            if let Some(pixel) = pixel_rgb(px, width, height, x, y) {
                let deviation = pixel.iter().zip(background).map(|(a, b)| (*a as i32 - b as i32).abs()).max().unwrap_or(0);
                if deviation >= minimum_deviation { return true; }
            }
        }
    }
    false
}

pub fn shadow_ramp_stats(row: &[u8], card_left: usize, scrim: u8, reach: usize) -> (usize, usize, usize) {
    let Some(mut x) = card_left.checked_sub(5) else { return (0, 0, 0); };
    if x == 0 || x >= row.len() { return (0, 0, 0); }
    let stop = x.saturating_sub(reach);
    let mut previous = row[x];
    let (mut plateau, mut run, mut jump, mut length) = (1usize, 1usize, 0usize, 0usize);
    x -= 1;
    while x > stop {
        let value = row[x];
        if (value as i32 - scrim as i32).abs() <= 1 { break; }
        jump = jump.max((value as i32 - previous as i32).abs() as usize);
        run = if value == previous { run + 1 } else { 1 };
        plateau = plateau.max(run);
        length += 1;
        previous = value;
        x -= 1;
    }
    (plateau, jump, length)
}

pub fn card_shadow_row(px: &[u8], width: u32, height: u32, surface: [u8; 3]) -> Option<(Vec<u8>, usize)> {
    let expected = (width as usize).checked_mul(height as usize)?.checked_mul(4)?;
    if px.len() < expected { return None; }
    let mut best = 0usize;
    let mut best_rows = Vec::new();
    let mut rows = Vec::with_capacity(height as usize);
    for y in 0..height {
        let row = (0..width).map(|x| {
            let pixel = pixel_rgb(px, width, height, x, y).unwrap_or_default();
            ((pixel[0] as u32 * 299 + pixel[1] as u32 * 587 + pixel[2] as u32 * 114) / 1000) as u8
        }).collect::<Vec<_>>();
        let (mut run, mut start, mut run_best, mut at) = (0usize, 0usize, 0usize, 0usize);
        for x in 0..width as usize {
            let matches = pixel_rgb(px, width, height, x as u32, y)
                .is_some_and(|pixel| rgb_near(pixel, surface, 8));
            if matches {
                if run == 0 { start = x; }
                run += 1;
                if run > run_best { run_best = run; at = start; }
            } else { run = 0; }
        }
        match run_best.cmp(&best) {
            std::cmp::Ordering::Greater => { best = run_best; best_rows = vec![rows.len()]; }
            std::cmp::Ordering::Equal if run_best > 0 => best_rows.push(rows.len()),
            _ => {}
        }
        rows.push((row, at, run_best));
    }
    if best < 200 || best_rows.is_empty() { return None; }
    let (row, at, _) = rows[best_rows[best_rows.len() / 2]].clone();
    if at < 210 { return None; }
    Some((row, at))
}

/// 写出取证图，返回实际落盘路径；旧 `.bmp` 请求就地改成 `.png`。
pub fn write(path: &str, w: u32, h: u32, px: &[u8]) -> String {
    let out_path = png_name(path);
    if let Some(parent) = Path::new(&out_path).parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent).expect("create screenshot directory");
    }
    let expected = w as usize * h as usize * 4;
    assert_eq!(px.len(), expected, "回读像素与声明尺寸不符（{w}×{h} 应有 {expected} 字节）");

    // RGBA → RGB（打平 alpha），PNG 无损：编码参数只影响体积/速度，不影响像素值
    let mut rgb = Vec::with_capacity(px.len() / 4 * 3);
    for c in px.chunks_exact(4) {
        rgb.extend_from_slice(&c[..3]);
    }
    let mut buf = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut buf, w, h);
        enc.set_color(png::ColorType::Rgb);
        enc.set_depth(png::BitDepth::Eight);
        enc.set_compression(png::Compression::Fast);
        enc.write_header()
            .expect("png header")
            .write_image_data(&rgb)
            .expect("png data");
    }
    std::fs::File::create(&out_path)
        .and_then(|mut f| f.write_all(&buf))
        .expect("write png");
    out_path
}

fn png_name(path: &str) -> String {
    let (base, ext) = match path.rfind('.') {
        Some(i) => (&path[..i], &path[i..]),
        None => (path, ""),
    };
    if ext.eq_ignore_ascii_case(".bmp") {
        format!("{base}.png")
    } else {
        path.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rgb_sampling_and_contrast_are_bounded_to_the_rgba_buffer() {
        let pixels = [10, 20, 30, 255, 200, 210, 220, 255];
        assert_eq!(pixel_rgb(&pixels, 2, 1, 0, 0), Some([10, 20, 30]));
        assert_eq!(pixel_rgb(&pixels, 2, 1, 1, 0), Some([200, 210, 220]));
        assert_eq!(pixel_rgb(&pixels, 2, 1, 2, 0), None);
        assert_eq!(pixel_rgb(&pixels[..5], 2, 1, 1, 0), None);
        assert!(rgb_near([10, 20, 30], [12, 18, 31], 2));
        assert!(!rgb_near([10, 20, 30], [13, 20, 30], 2));
        assert!(has_contrast_pixel(&pixels, 2, 1, 0, 1, 0, 2, [10, 20, 30], 50));
        assert!(!has_contrast_pixel(&pixels, 2, 1, 2, 3, 0, 2, [10, 20, 30], 50));
    }

    #[test]
    fn shadow_ramp_stats_rejects_bands_and_accepts_smooth_falloff() {
        let (card_left, scrim) = (236usize, 157u8);
        let mut banded = vec![scrim; 300];
        for (index, level) in [136u8, 141, 146, 151].iter().enumerate() {
            let to = card_left - 4 - index * 24;
            for value in &mut banded[to - 24..to] { *value = *level; }
        }
        let (plateau, jump, length) = shadow_ramp_stats(&banded, card_left, scrim, 160);
        assert!(plateau >= 20 && jump >= 4 && length >= 20);

        let mut smooth = vec![scrim; 300];
        for x in 0..card_left - 4 {
            let t = (card_left - 5 - x) as f32 / 96.0;
            smooth[x] = if t >= 1.0 { scrim } else {
                (scrim as f32 - 24.0 * (1.0 - t) * (1.0 - t)).round().max(0.0) as u8
            };
        }
        let smooth = shadow_ramp_stats(&smooth, card_left, scrim, 160);
        assert!(smooth.0 <= 10 && smooth.1 <= 3 && smooth.2 >= 20);
    }

    #[test]
    fn shadow_ramp_stats_skips_the_card_border_antialiasing() {
        let mut row = vec![100u8; 300];
        row[232..236].fill(233);
        row[236..].fill(255);
        let (plateau, jump, length) = shadow_ramp_stats(&row, 236, 200, 160);
        assert_eq!(jump, 0);
        assert!(plateau > 100 && length > 100);
    }

    #[test]
    fn bmp_request_is_renamed_to_png() {
        assert_eq!(png_name("target/shot/app.bmp"), "target/shot/app.png");
        assert_eq!(png_name("target/shot/APP.BMP"), "target/shot/APP.png");
        // 已经是别的扩展名/无扩展名 → 原样（不猜第三种口径）
        assert_eq!(png_name("a/b.png"), "a/b.png");
        assert_eq!(png_name("a/b"), "a/b");
    }

    /// 编码→解码往返必须逐像素等于打平后的输入：像素闸门与目检看的是同一份数
    #[test]
    fn png_round_trip_preserves_pixels() {
        let dir = std::env::temp_dir().join(format!("crabkit-shot-{}", std::process::id()));
        let px = vec![
            10, 20, 30, 0, // alpha 被丢弃
            200, 100, 50, 255, 0, 0, 0, 128, 255, 255, 255, 255,
        ];
        let saved = write(&dir.join("f.bmp").to_string_lossy(), 2, 2, &px);
        assert!(saved.ends_with(".png"), "落盘名要指向真实格式: {saved}");
        let bytes = std::fs::read(&saved).expect("read back");
        assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n", "PNG 魔数");

        let d = png::Decoder::new(std::io::Cursor::new(&bytes));
        let mut r = d.read_info().expect("png info");
        let size = r.output_buffer_size().expect("png output size");
        let mut buf = vec![0u8; size];
        let out = r.next_frame(&mut buf).expect("decode");
        // 2×2 的 RGB8 = 12 字节（曾按 6 断言，把 alpha 误当成了「已打平后的一半」）
        assert_eq!((buf.len(), out.color_type), (12, png::ColorType::Rgb));
        assert_eq!(buf, vec![10, 20, 30, 200, 100, 50, 0, 0, 0, 255, 255, 255]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn mismatched_buffer_is_named_in_the_panic() {
        // 尺寸/像素数不一致时（曾会 panic 成无信息越界索引）要说清是哪个尺寸错了
        let r = std::panic::catch_unwind(|| {
            write(&std::env::temp_dir().join("never.bmp").to_string_lossy(), 4, 4, &[0; 8])
        });
        assert!(r.is_err());
    }
}
