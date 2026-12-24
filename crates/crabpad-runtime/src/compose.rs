//! Shared V-line frame composition and bounded component settling.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use cosmic_text::{FontSystem, Weight};

use crate::render::{LineSpec, QuadInstance, SceneDraw, ShadowInstance};
use crate::scroll::ScrollState;
use crate::vline::layout::{ScrollRange, VLayout};
use crate::vline::paint::{ImageDraw, Painted, PaintOp};
use crate::vline::sheet::ThemeKind;
use crate::vline::{HostAccess, VlineApp};

/// Convert local paint indexes into indexes in an accumulated scene.
pub fn painted_to_scene_order(
    ops: &[PaintOp],
    offsets: (usize, usize, usize, usize),
) -> Vec<SceneDraw> {
    let (quads, shadows, texts, images) = offsets;
    ops.iter()
        .map(|op| match *op {
            PaintOp::Quad(index) => SceneDraw::Quad(quads + index),
            PaintOp::Shadow(index) => SceneDraw::Shadow(shadows + index),
            PaintOp::PushOpacity(alpha) => SceneDraw::PushOpacity(alpha),
            PaintOp::PopOpacity => SceneDraw::PopOpacity,
            PaintOp::PushTransform(matrix) => SceneDraw::PushTransform(matrix),
            PaintOp::PopTransform => SceneDraw::PopTransform,
            PaintOp::PushRoundedClip(clip) => SceneDraw::PushRoundedClip(clip),
            PaintOp::PopRoundedClip => SceneDraw::PopRoundedClip,
            PaintOp::Text(index) => SceneDraw::Text(texts + index),
            PaintOp::Image(index) => SceneDraw::Image(images + index),
            PaintOp::Clip(clip) => SceneDraw::Clip(clip),
        })
        .collect()
}

/// Append one paint result and translate its draw-order indexes into the shared scene.
pub fn merge_painted<'a>(
    bg: &mut Vec<QuadInstance>,
    shadows: &mut Vec<ShadowInstance>,
    specs: &mut Vec<LineSpec<'a>>,
    imgs: &mut Vec<ImageDraw>,
    order: &mut Vec<SceneDraw>,
    painted: &'a Painted,
    stage: &mut (usize, usize, usize),
) {
    let (quads, texts, images) = *stage;
    let offsets = (quads, shadows.len(), texts, images);
    shadows.extend_from_slice(&painted.shadows);
    bg.extend_from_slice(&painted.quads);
    for text in &painted.texts {
        specs.push(LineSpec {
            text: &text.text,
            origin: text.origin,
            color: text.color,
            spans: &[],
            font_size: text.font_size,
            line_height: text.line_height,
            weight: if text.bold { Weight::BOLD } else { Weight::NORMAL },
            family: &text.family,
            shaped: text.shaped.as_ref(),
        });
    }
    imgs.extend(painted.images.iter().cloned());
    order.extend(painted_to_scene_order(&painted.order, offsets));
    *stage = (bg.len(), specs.len(), imgs.len());
}

/// Product-neutral frame cache fingerprint with an optional caller-owned extension.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FrameCacheKey<E = ()> {
    pub tree_revision: u64,
    pub theme: ThemeKind,
    pub viewport: (u32, u32),
    pub dpi_bits: u32,
    pub vars: Vec<(String, String)>,
    pub pointer: crate::vline::tree::PointerState,
    pub scroll_x: Vec<(u32, u32)>,
    pub scroll_y: Vec<(u32, u32)>,
    pub dark: bool,
    pub reduced_motion: bool,
    pub extra: E,
}

/// Per-frame timings used only by the host's opt-in frame diagnostics.
#[derive(Default, Clone, Copy, Debug)]
pub struct SettleTiming {
    pub style_ms: f64,
    pub layout_ms: f64,
    pub feedback_ms: f64,
    pub rounds: u8,
    pub callback_ops: usize,
}

/// Resolve styles, layout, geometry feedback, and callback mutations to one stable frame.
pub fn settle_component_frame<H: HostAccess>(
    app: &mut VlineApp<H>,
    font: &mut FontSystem,
    theme: ThemeKind,
    viewport: (f32, f32),
    dpi: f32,
    vars: &HashMap<String, String>,
    pointer: crate::vline::tree::PointerState,
    now: Option<Instant>,
    scroll_x: &mut HashMap<u32, f32>,
    scroll_y: &mut HashMap<u32, f32>,
    ranges: &mut HashMap<u32, ScrollRange>,
) -> Result<(crate::vline::Tree, VLayout), String> {
    settle_component_frame_timed(
        app, font, theme, viewport, dpi, vars, pointer, now, scroll_x, scroll_y, ranges, None,
    )
}

/// Timed variant of [`settle_component_frame`], generic over the injected host type.
pub fn settle_component_frame_timed<H: HostAccess>(
    app: &mut VlineApp<H>,
    font: &mut FontSystem,
    theme: ThemeKind,
    viewport: (f32, f32),
    dpi: f32,
    vars: &HashMap<String, String>,
    pointer: crate::vline::tree::PointerState,
    now: Option<Instant>,
    scroll_x: &mut HashMap<u32, f32>,
    scroll_y: &mut HashMap<u32, f32>,
    ranges: &mut HashMap<u32, ScrollRange>,
    mut timing: Option<&mut SettleTiming>,
) -> Result<(crate::vline::Tree, VLayout), String> {
    let (width, height) = (viewport.0 * dpi, viewport.1 * dpi);
    for _ in 0..8 {
        if let Some(timing) = timing.as_deref_mut() {
            timing.rounds += 1;
        }
        if app.sync_images() > 0 {
            continue;
        }
        let mut scroll = ScrollState {
            x: std::mem::take(scroll_x),
            y: std::mem::take(scroll_y),
            ..Default::default()
        };
        let requested = scroll.consume_requests(app.tree_mut(), dpi);
        *scroll_x = scroll.x;
        *scroll_y = scroll.y;
        requested?;

        let style_started = timing.as_ref().map(|_| Instant::now());
        let mut tree = app.tree().clone();
        let style_ops = app.resolve_frame_styles(
            &mut tree, theme, viewport.0, viewport.1, dpi, vars, pointer, now,
        );
        if let (Some(timing), Some(started)) = (timing.as_deref_mut(), style_started) {
            timing.style_ms += started.elapsed().as_secs_f64() * 1000.0;
            timing.callback_ops += style_ops;
        }
        if style_ops > 0 {
            continue;
        }

        let layout_started = timing.as_ref().map(|_| Instant::now());
        let mut layout = VLayout::build_with_font(&tree, width, height, Some(font))
            .ok_or_else(|| format!("layout failed frame={width}x{height}"))?;
        *ranges = layout.apply_scroll(&tree, scroll_y);
        layout.apply_scroll_x(&tree, scroll_x);
        if let (Some(timing), Some(started)) = (timing.as_deref_mut(), layout_started) {
            timing.layout_ms += started.elapsed().as_secs_f64() * 1000.0;
        }

        if app.has_set_rects() {
            let feedback_started = timing.as_ref().map(|_| Instant::now());
            let feedback = app.frame_rects_json_at(&tree, &layout, width, height, dpi, now);
            let ops = app.set_rects(&feedback);
            if let (Some(timing), Some(started)) = (timing.as_deref_mut(), feedback_started) {
                timing.feedback_ms += started.elapsed().as_secs_f64() * 1000.0;
                timing.callback_ops += ops;
            }
            if ops > 0 {
                continue;
            }
        }
        return Ok((tree, layout));
    }
    Err(format!("component callbacks did not settle after 8 rounds frame={width}x{height}"))
}

/// Drive one or more shared frozen clocks until a frame settles or the 128-frame budget ends.
pub fn drive_frozen_frames(
    clocks: &[crate::vline::host::FrameClock],
    mut compose: impl FnMut(Option<Instant>) -> bool,
) -> bool {
    let primary = clocks.first().cloned();
    for _ in 0..128 {
        for clock in clocks {
            if !clock.is_frozen() {
                clock.freeze();
            }
        }
        if compose(primary.as_ref().map(|clock| clock.now())) {
            return true;
        }
        for clock in clocks {
            clock.advance(Duration::from_millis(16));
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::render::SceneDraw;
    use crate::vline::{
        paint::PaintOp,
        sheet::ThemeKind,
        transform::{Affine, RoundedClip},
        tree::PointerState,
    };

    #[test]
    fn painted_draw_order_applies_each_layer_index_offset() {
        let ops = [
            PaintOp::Quad(1),
            PaintOp::Shadow(2),
            PaintOp::PushOpacity(0.5),
            PaintOp::PopOpacity,
            PaintOp::PushTransform(Affine::IDENTITY),
            PaintOp::PopTransform,
            PaintOp::PushRoundedClip(RoundedClip::uniform([0.0; 4], 2.0, Affine::IDENTITY)),
            PaintOp::PopRoundedClip,
            PaintOp::Text(3),
            PaintOp::Image(4),
            PaintOp::Clip(None),
        ];
        assert_eq!(
            painted_to_scene_order(&ops, (10, 20, 30, 40)),
            vec![
                SceneDraw::Quad(11),
                SceneDraw::Shadow(22),
                SceneDraw::PushOpacity(0.5),
                SceneDraw::PopOpacity,
                SceneDraw::PushTransform(Affine::IDENTITY),
                SceneDraw::PopTransform,
                SceneDraw::PushRoundedClip(RoundedClip::uniform([0.0; 4], 2.0, Affine::IDENTITY)),
                SceneDraw::PopRoundedClip,
                SceneDraw::Text(33),
                SceneDraw::Image(44),
                SceneDraw::Clip(None),
            ]
        );
    }

    #[test]
    fn frame_cache_key_includes_product_extension_without_product_dependencies() {
        let build = |extra| FrameCacheKey {
            tree_revision: 3,
            theme: ThemeKind::Light,
            viewport: (800, 600),
            dpi_bits: 1.0f32.to_bits(),
            vars: vec![("--surface".into(), "#fff".into())],
            pointer: PointerState::default(),
            scroll_x: vec![(7, 0)],
            scroll_y: vec![(7, 12)],
            dark: false,
            reduced_motion: false,
            extra,
        };
        let first = build(Some((4, 9)));
        let same = build(Some((4, 9)));
        let different = build(Some((4, 10)));
        assert_eq!(first, same);
        assert_ne!(first, different);
    }

    #[test]
    fn frozen_frame_driver_advances_shared_clock_until_settled() {
        use std::time::Duration;
        let clock = crate::vline::host::FrameClock::frozen();
        let start = clock.now();
        let frames = std::cell::Cell::new(0);
        let settled = drive_frozen_frames(std::slice::from_ref(&clock), |now| {
            let frame = frames.get();
            assert_eq!(now, Some(start + Duration::from_millis(frame * 16)));
            frames.set(frame + 1);
            frames.get() >= 3
        });
        assert!(settled);
        assert_eq!(frames.get(), 3);
        assert_eq!(clock.now(), start + Duration::from_millis(32));
    }

    #[test]
    fn frozen_frame_driver_stops_at_128_frames() {
        let clock = crate::vline::host::FrameClock::frozen();
        let mut frames = 0;
        assert!(!drive_frozen_frames(
            std::slice::from_ref(&clock),
            |_| {
                frames += 1;
                false
            },
        ));
        assert_eq!(frames, 128);
    }
}
