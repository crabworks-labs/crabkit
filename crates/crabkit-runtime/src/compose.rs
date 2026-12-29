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

#[derive(Clone, Debug, PartialEq, Eq)]
struct BaseLayoutKey {
    tree_revision: u64,
    theme: ThemeKind,
    viewport_bits: (u32, u32),
    dpi_bits: u32,
    vars: Vec<(String, String)>,
    pointer: crate::vline::tree::PointerState,
    dark: bool,
    reduced_motion: bool,
    font_epoch: u64,
}

/// Reuses an unscrolled V-line layout snapshot across frames whose layout inputs are stable.
/// Scroll offsets are deliberately not part of the key; each caller receives a fresh clone.
#[derive(Default)]
pub struct FrameLayoutCache {
    key: Option<BaseLayoutKey>,
    base: Option<VLayout>,
    layout_builds: u64,
    cache_hits: u64,
}

impl FrameLayoutCache {
    pub fn clear(&mut self) {
        self.key = None;
        self.base = None;
    }

    pub fn base_layout(
        &mut self,
        tree: &crate::vline::Tree,
        font: &mut FontSystem,
        theme: ThemeKind,
        viewport: (f32, f32),
        dpi: f32,
        vars: &HashMap<String, String>,
        pointer: crate::vline::tree::PointerState,
        font_epoch: u64,
    ) -> Result<(VLayout, bool), String> {
        let mut vars = vars
            .iter()
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect::<Vec<_>>();
        vars.sort_unstable();
        let key = BaseLayoutKey {
            tree_revision: tree.revision(),
            theme,
            viewport_bits: (viewport.0.to_bits(), viewport.1.to_bits()),
            dpi_bits: dpi.to_bits(),
            vars,
            pointer,
            dark: tree.styles.dark,
            reduced_motion: tree.styles.reduced_motion,
            font_epoch,
        };
        if self.key.as_ref() == Some(&key) {
            if let Some(base) = &self.base {
                self.cache_hits = self.cache_hits.saturating_add(1);
                return Ok((base.clone(), true));
            }
        }

        let Some(base) =
            VLayout::build_with_font(tree, viewport.0 * dpi, viewport.1 * dpi, Some(font))
        else {
            self.clear();
            return Err(format!(
                "layout failed frame={}x{}",
                viewport.0 * dpi,
                viewport.1 * dpi
            ));
        };
        self.layout_builds = self.layout_builds.saturating_add(1);
        self.key = Some(key);
        self.base = Some(base.clone());
        Ok((base, false))
    }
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
    pub layout_builds: u64,
    pub layout_cache_hits: u64,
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
    timing: Option<&mut SettleTiming>,
) -> Result<(crate::vline::Tree, VLayout), String> {
    settle_component_frame_internal(
        app, font, theme, viewport, dpi, vars, pointer, now, scroll_x, scroll_y, ranges, 0, None,
        timing,
    )
}

/// Cached counterpart used by persistent hosts. It stores only the unscrolled base layout;
/// every returned layout is a fresh clone with this frame's scroll offsets applied.
pub fn settle_component_frame_cached_timed<H: HostAccess>(
    app: &mut VlineApp<H>,
    cache: &mut FrameLayoutCache,
    font_epoch: u64,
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
    timing: Option<&mut SettleTiming>,
) -> Result<(crate::vline::Tree, VLayout), String> {
    settle_component_frame_internal(
        app,
        font,
        theme,
        viewport,
        dpi,
        vars,
        pointer,
        now,
        scroll_x,
        scroll_y,
        ranges,
        font_epoch,
        Some(cache),
        timing,
    )
}

#[allow(clippy::too_many_arguments)]
fn settle_component_frame_internal<H: HostAccess>(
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
    font_epoch: u64,
    cache: Option<&mut FrameLayoutCache>,
    mut timing: Option<&mut SettleTiming>,
) -> Result<(crate::vline::Tree, VLayout), String> {
    let (width, height) = (viewport.0 * dpi, viewport.1 * dpi);
    let mut cache = cache;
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
        let use_cached_base =
            cache.is_some() && !app.frame_pending() && app.css_deadline().is_none();
        if let Some(cache) = cache.as_deref_mut() {
            if !use_cached_base {
                cache.clear();
            }
        }
        let (mut layout, cache_hit) = match (use_cached_base, cache.as_deref_mut()) {
            (true, Some(cache)) => {
                cache.base_layout(&tree, font, theme, viewport, dpi, vars, pointer, font_epoch)?
            }
            _ => (
                VLayout::build_with_font(&tree, width, height, Some(font))
                    .ok_or_else(|| format!("layout failed frame={width}x{height}"))?,
                false,
            ),
        };
        if let Some(timing) = timing.as_deref_mut() {
            if cache_hit {
                timing.layout_cache_hits = timing.layout_cache_hits.saturating_add(1);
            } else {
                timing.layout_builds = timing.layout_builds.saturating_add(1);
            }
        }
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
        Tree,
        paint::PaintOp,
        sheet::ThemeKind,
        transform::{Affine, RoundedClip},
        tree::PointerState,
    };

    fn frame_layout_cache_tree() -> Tree {
        let mut tree = Tree::new();
        tree.replay(&crate::vline::parse_ops(concat!(
            "c\x1f1\x1fROOT\x1ec\x1f2\x1fdiv\x1ei\x1f2\x1f1\x1f-\x1e",
            "y\x1f2\x1fwidth\x1f120px\x1ey\x1f2\x1fheight\x1f80px\x1ey\x1f2\x1foverflow\x1fauto\x1e",
            "c\x1f3\x1fbutton\x1ei\x1f3\x1f2\x1f-\x1ey\x1f3\x1fwidth\x1f280px\x1ey\x1f3\x1fheight\x1f500px\x1e",
            "y\x1f3\x1fflexShrink\x1f0\x1ep\x1f3\x1fonClick\x1f-",
        )));
        tree
    }

    fn request_base_layout(
        cache: &mut FrameLayoutCache,
        tree: &Tree,
        font: &mut FontSystem,
        theme: ThemeKind,
        viewport: (f32, f32),
        dpi: f32,
        vars: &HashMap<String, String>,
        pointer: PointerState,
        font_epoch: u64,
    ) -> bool {
        cache
            .base_layout(tree, font, theme, viewport, dpi, vars, pointer, font_epoch)
            .unwrap()
            .1
    }

    #[test]
    fn frame_layout_cache_reuses_unscrolled_base_and_matches_fresh_scroll_layout() {
        let mut tree = frame_layout_cache_tree();
        let viewport = (400.0, 300.0);
        let dpi = 1.0;
        let vars = HashMap::new();
        let pointer = PointerState::default();
        tree.resolve_native_styles_scaled_vars_state(
            ThemeKind::Light,
            viewport.0,
            viewport.1,
            dpi,
            &vars,
            pointer,
        );

        let mut font = FontSystem::new();
        let mut cache = FrameLayoutCache::default();
        let (mut first, first_hit) = cache
            .base_layout(
                &tree,
                &mut font,
                ThemeKind::Light,
                viewport,
                dpi,
                &vars,
                pointer,
                0,
            )
            .unwrap();
        assert!(!first_hit);
        let child_unscrolled = first.rects[&3];

        let mut scroll_x = HashMap::from([(2, 30.0)]);
        let mut scroll_y = HashMap::from([(2, 40.0)]);
        let cached_ranges_y = first.apply_scroll(&tree, &mut scroll_y);
        let cached_ranges_x = first.apply_scroll_x(&tree, &mut scroll_x);
        assert_eq!(scroll_x[&2], 30.0);
        assert_eq!(scroll_y[&2], 40.0);
        assert_ne!(first.rects[&3], child_unscrolled);

        let (mut second, second_hit) = cache
            .base_layout(
                &tree,
                &mut font,
                ThemeKind::Light,
                viewport,
                dpi,
                &vars,
                pointer,
                0,
            )
            .unwrap();
        assert!(
            second_hit,
            "a different caller scroll map must not invalidate the unscrolled base"
        );
        assert_eq!(cache.layout_builds, 1);
        assert_eq!(cache.cache_hits, 1);
        assert_eq!(
            second.rects[&3], child_unscrolled,
            "a prior scrolled clone must never be cached"
        );

        let mut expected =
            VLayout::build_with_font(&tree, viewport.0 * dpi, viewport.1 * dpi, Some(&mut font))
                .unwrap();
        let mut expected_scroll_x = HashMap::from([(2, 30.0)]);
        let mut expected_scroll_y = HashMap::from([(2, 40.0)]);
        let expected_ranges_y = expected.apply_scroll(&tree, &mut expected_scroll_y);
        let expected_ranges_x = expected.apply_scroll_x(&tree, &mut expected_scroll_x);
        let cached_ranges_y_second = second.apply_scroll(&tree, &mut scroll_y);
        let cached_ranges_x_second = second.apply_scroll_x(&tree, &mut scroll_x);
        assert_eq!(second.rects, expected.rects);
        assert_eq!(cached_ranges_y, expected_ranges_y);
        assert_eq!(cached_ranges_x, expected_ranges_x);
        assert_eq!(cached_ranges_y_second, expected_ranges_y);
        assert_eq!(cached_ranges_x_second, expected_ranges_x);
        let cached_feedback: serde_json::Value =
            serde_json::from_str(&second.rects_json_at(viewport.0 * dpi, viewport.1 * dpi, dpi))
                .unwrap();
        let expected_feedback: serde_json::Value =
            serde_json::from_str(&expected.rects_json_at(viewport.0 * dpi, viewport.1 * dpi, dpi))
                .unwrap();
        assert_eq!(cached_feedback, expected_feedback);
        assert_eq!(
            second.hit_test(&tree, 20.0, 50.0),
            expected.hit_test(&tree, 20.0, 50.0),
        );
    }

    #[test]
    fn frame_layout_cache_invalidates_every_layout_input() {
        let mut tree = frame_layout_cache_tree();
        let viewport = (400.0, 300.0);
        let dpi = 1.0;
        let mut vars = HashMap::new();
        let mut pointer = PointerState::default();
        tree.resolve_native_styles_scaled_vars_state(
            ThemeKind::Light,
            viewport.0,
            viewport.1,
            dpi,
            &vars,
            pointer,
        );
        let mut font = FontSystem::new();
        let mut cache = FrameLayoutCache::default();
        assert!(!request_base_layout(
            &mut cache,
            &tree,
            &mut font,
            ThemeKind::Light,
            viewport,
            dpi,
            &vars,
            pointer,
            0,
        ));
        assert!(request_base_layout(
            &mut cache,
            &tree,
            &mut font,
            ThemeKind::Light,
            viewport,
            dpi,
            &vars,
            pointer,
            0,
        ));

        tree.bump_revision();
        assert!(
            !request_base_layout(
                &mut cache,
                &tree,
                &mut font,
                ThemeKind::Light,
                viewport,
                dpi,
                &vars,
                pointer,
                0,
            ),
            "tree revision"
        );
        assert!(
            !request_base_layout(
                &mut cache,
                &tree,
                &mut font,
                ThemeKind::Dark,
                viewport,
                dpi,
                &vars,
                pointer,
                0,
            ),
            "theme"
        );
        assert!(
            !request_base_layout(
                &mut cache,
                &tree,
                &mut font,
                ThemeKind::Dark,
                (400.5, 300.0),
                dpi,
                &vars,
                pointer,
                0,
            ),
            "viewport bits"
        );
        assert!(
            !request_base_layout(
                &mut cache,
                &tree,
                &mut font,
                ThemeKind::Dark,
                (400.5, 300.0),
                1.5,
                &vars,
                pointer,
                0,
            ),
            "DPI bits"
        );

        vars.insert("--layout-probe".into(), "1".into());
        assert!(
            !request_base_layout(
                &mut cache,
                &tree,
                &mut font,
                ThemeKind::Dark,
                (400.5, 300.0),
                1.5,
                &vars,
                pointer,
                0,
            ),
            "vars"
        );
        pointer.hover = Some(3);
        assert!(
            !request_base_layout(
                &mut cache,
                &tree,
                &mut font,
                ThemeKind::Dark,
                (400.5, 300.0),
                1.5,
                &vars,
                pointer,
                0,
            ),
            "pointer"
        );
        assert!(
            !request_base_layout(
                &mut cache,
                &tree,
                &mut font,
                ThemeKind::Dark,
                (400.5, 300.0),
                1.5,
                &vars,
                pointer,
                1,
            ),
            "font epoch"
        );

        tree.styles.dark = true;
        assert!(
            !request_base_layout(
                &mut cache,
                &tree,
                &mut font,
                ThemeKind::Dark,
                (400.5, 300.0),
                1.5,
                &vars,
                pointer,
                1,
            ),
            "dark media"
        );
        tree.styles.reduced_motion = true;
        assert!(
            !request_base_layout(
                &mut cache,
                &tree,
                &mut font,
                ThemeKind::Dark,
                (400.5, 300.0),
                1.5,
                &vars,
                pointer,
                1,
            ),
            "reduced motion"
        );
        assert_eq!(cache.layout_builds, 10);
        cache.clear();
        assert!(
            !request_base_layout(
                &mut cache,
                &tree,
                &mut font,
                ThemeKind::Dark,
                (400.5, 300.0),
                1.5,
                &vars,
                pointer,
                1,
            ),
            "explicit clear drops both key and base layout"
        );
        assert_eq!(cache.layout_builds, 11);
    }

    #[test]
    fn cached_settle_reuses_pure_scroll_layout_and_bypasses_pending_motion() {
        let ops = concat!(
            "c\x1f1\x1fROOT\x1ec\x1f2\x1fdiv\x1ei\x1f2\x1f1\x1f-\x1e",
            "y\x1f2\x1fwidth\x1f120px\x1ey\x1f2\x1fheight\x1f80px\x1ey\x1f2\x1foverflow\x1fauto\x1e",
            "c\x1f3\x1fbutton\x1ei\x1f3\x1f2\x1f-\x1ey\x1f3\x1fwidth\x1f280px\x1ey\x1f3\x1fheight\x1f500px\x1e",
            "y\x1f3\x1fflexShrink\x1f0\x1ep\x1f3\x1fonClick\x1f-",
        );
        let source = format!(
            "let pending={ops:?};globalThis.VLINE={{mount(){{return ''; }},take(){{const value=pending;pending='';return value;}},diag(){{return '{{\"error\":\"\",\"warn\":\"\"}}';}},unmount(){{return '';}}}};"
        );
        let mut app = crate::vline::VlineApp::from_source(&source, None, None);
        let mut font = FontSystem::new();
        let mut cache = FrameLayoutCache::default();
        let mut scroll_x = HashMap::new();
        let mut scroll_y = HashMap::new();
        let mut ranges = HashMap::new();
        let vars = HashMap::new();
        let pointer = PointerState::default();

        let mut first_timing = SettleTiming::default();
        let (_, first_layout) = settle_component_frame_cached_timed(
            &mut app,
            &mut cache,
            0,
            &mut font,
            ThemeKind::Light,
            (400.0, 300.0),
            1.0,
            &vars,
            pointer,
            None,
            &mut scroll_x,
            &mut scroll_y,
            &mut ranges,
            Some(&mut first_timing),
        )
        .unwrap();
        assert_eq!(first_timing.layout_builds, 1);
        assert_eq!(first_timing.layout_cache_hits, 0);
        assert!(first_layout.rects.contains_key(&3));

        scroll_x.insert(2, 30.0);
        scroll_y.insert(2, 40.0);
        let mut second_timing = SettleTiming::default();
        let (_, second_layout) = settle_component_frame_cached_timed(
            &mut app,
            &mut cache,
            0,
            &mut font,
            ThemeKind::Light,
            (400.0, 300.0),
            1.0,
            &vars,
            pointer,
            None,
            &mut scroll_x,
            &mut scroll_y,
            &mut ranges,
            Some(&mut second_timing),
        )
        .unwrap();
        assert_eq!(second_timing.layout_builds, 0);
        assert_eq!(second_timing.layout_cache_hits, 1);
        assert_eq!(second_layout.rects[&3].x, first_layout.rects[&3].x - 30.0);
        assert_eq!(second_layout.rects[&3].y, first_layout.rects[&3].y - 40.0);

        app.tree_mut().apply(&crate::vline::tree::Op::PatchProp {
            id: 2,
            key: "__nativeTransitionPhase".into(),
            value: Some("active".into()),
        });
        let mut pending_timing = SettleTiming::default();
        let _ = settle_component_frame_cached_timed(
            &mut app,
            &mut cache,
            0,
            &mut font,
            ThemeKind::Light,
            (400.0, 300.0),
            1.0,
            &vars,
            pointer,
            None,
            &mut scroll_x,
            &mut scroll_y,
            &mut ranges,
            Some(&mut pending_timing),
        )
        .unwrap();
        assert_eq!(pending_timing.layout_builds, 1);
        assert_eq!(pending_timing.layout_cache_hits, 0);
    }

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
