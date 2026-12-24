//! Cross-platform window configuration, runtime commands, and state snapshots
//! for the standalone native runtime (`crabpad-native`).
//!
//! All window primitives are built strictly on `winit`'s cross-platform
//! `Window` / `WindowAttributes` APIs so Windows, macOS, and Linux share a
//! single contract without OS-specific leaks into the rendering layer.

use serde::{Deserialize, Serialize};
use winit::dpi::{LogicalSize, PhysicalPosition};
use winit::event_loop::ActiveEventLoop;
use winit::window::{Icon, Window, WindowAttributes, WindowLevel};

pub const DEFAULT_TITLE: &str = "Native Vue";
pub const DEFAULT_WIDTH: u32 = 960;
pub const DEFAULT_HEIGHT: u32 = 640;
pub const MIN_DIMENSION: u32 = 200;
pub const MAX_DIMENSION: u32 = 4096;
pub const MAX_TITLE_LEN: usize = 512;
pub const MAX_ICON_DIMENSION: u32 = 512;
pub const MAX_ICON_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_COMMANDS_PER_FLUSH: usize = 32;

const ICON_LADDER: [u32; 6] = [16, 32, 48, 64, 128, 256];

/// Choose the best available large and small native icon sizes for a window DPI.
pub fn icon_sizes(scale: f64) -> (u32, u32) {
    fn pick(base: f64, scale: f64) -> u32 {
        let scale = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
        let required = (base * scale).ceil() as u32;
        ICON_LADDER.into_iter().find(|size| *size >= required).unwrap_or(256)
    }
    (pick(32.0, scale), pick(16.0, scale))
}

/// Attach an executable resource icon at sizes selected for the current DPI.
#[cfg(windows)]
pub fn attach_resource_icon(window: &Window, resource_id: u16, scale: f64) -> (u32, u32) {
    use winit::dpi::PhysicalSize;
    use winit::platform::windows::{IconExtWindows, WindowExtWindows};
    let sizes = icon_sizes(scale);
    if let Ok(icon) = Icon::from_resource(resource_id, Some(PhysicalSize::new(sizes.0, sizes.0))) {
        window.set_taskbar_icon(Some(icon));
    }
    if let Ok(icon) = Icon::from_resource(resource_id, Some(PhysicalSize::new(sizes.1, sizes.1))) {
        window.set_window_icon(Some(icon));
    }
    sizes
}

/// Center and clamp a physical-pixel window rectangle to a usable monitor area.
pub fn place_in_work_area(work: (i32, i32, i32, i32), width: u32, height: u32) -> (i32, i32, u32, u32) {
    let (left, top, right, bottom) = work;
    let area_width = (right - left).max(1) as u32;
    let area_height = (bottom - top).max(1) as u32;
    let width = width.min(area_width);
    let height = height.min(area_height);
    (left + ((area_width - width) / 2) as i32, top + ((area_height - height) / 2) as i32, width, height)
}

/// Resolved cross-platform window configuration parsed from `native.config.json`.
///
/// Supports both the structured `window: { ... }` section and legacy flat
/// top-level keys (`title`, `width`, `height`) for full backwards compatibility.
/// When both are present, keys inside `window` take precedence.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowConfig {
    pub title: String,
    pub width: u32,
    pub height: u32,
    pub min_width: Option<u32>,
    pub min_height: Option<u32>,
    pub max_width: Option<u32>,
    pub max_height: Option<u32>,
    pub resizable: bool,
    pub decorations: bool,
    pub maximized: bool,
    pub always_on_top: bool,
    pub visible: bool,
    pub center: bool,
    pub icon: Option<String>,
}

impl Default for WindowConfig {
    fn default() -> Self {
        Self {
            title: DEFAULT_TITLE.to_string(),
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            min_width: None,
            min_height: None,
            max_width: None,
            max_height: None,
            resizable: true,
            decorations: true,
            maximized: false,
            always_on_top: false,
            visible: true,
            center: false,
            icon: None,
        }
    }
}

fn parse_optional_dimension(
    object: &serde_json::Map<String, serde_json::Value>,
    key: &str,
) -> Result<Option<u32>, String> {
    let Some(value) = object.get(key) else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let raw = value
        .as_u64()
        .ok_or_else(|| format!("invalid window.{key}: expected positive integer"))?;
    if raw < MIN_DIMENSION as u64 || raw > MAX_DIMENSION as u64 {
        return Err(format!(
            "invalid window.{key}: {raw} out of range ({MIN_DIMENSION}..={MAX_DIMENSION})"
        ));
    }
    Ok(Some(raw as u32))
}

fn parse_optional_bool(
    object: &serde_json::Map<String, serde_json::Value>,
    key: &str,
) -> Result<Option<bool>, String> {
    let Some(value) = object.get(key) else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    value
        .as_bool()
        .map(Some)
        .ok_or_else(|| format!("invalid window.{key}: expected boolean"))
}

fn validate_title(title: &str) -> Result<String, String> {
    if title.len() > MAX_TITLE_LEN {
        return Err(format!(
            "invalid window.title: exceeds {MAX_TITLE_LEN} bytes"
        ));
    }
    if title.chars().any(|c| c == '\0' || (c.is_control() && c != '\t')) {
        return Err("invalid window.title: control characters are not allowed".into());
    }
    Ok(title.to_string())
}

impl WindowConfig {
    /// Parse `WindowConfig` from a decoded `native.config.json` value.
    pub fn from_json_value(root: &serde_json::Value) -> Result<Self, String> {
        let mut cfg = Self::default();
        if root.is_null() {
            return Ok(cfg);
        }
        let Some(root_obj) = root.as_object() else {
            return Err("invalid native.config.json: expected JSON object".into());
        };

        // 1. Legacy flat top-level fields (kept clamped for compatibility with existing tests).
        if let Some(title) = root_obj.get("title").and_then(|v| v.as_str()) {
            cfg.title = validate_title(title)?;
        }
        if let Some(width) = root_obj.get("width").and_then(|v| v.as_u64()) {
            cfg.width = width.clamp(MIN_DIMENSION as u64, MAX_DIMENSION as u64) as u32;
        }
        if let Some(height) = root_obj.get("height").and_then(|v| v.as_u64()) {
            cfg.height = height.clamp(MIN_DIMENSION as u64, MAX_DIMENSION as u64) as u32;
        }

        // 2. Structured `window` object overrides legacy top-level fields.
        if let Some(window_val) = root_obj.get("window") {
            if !window_val.is_null() {
                let win = window_val
                    .as_object()
                    .ok_or_else(|| "invalid window config: expected object".to_string())?;
                if let Some(title_val) = win.get("title") {
                    if !title_val.is_null() {
                        let title = title_val
                            .as_str()
                            .ok_or_else(|| "invalid window.title: expected string".to_string())?;
                        cfg.title = validate_title(title)?;
                    }
                }
                if let Some(width) = parse_optional_dimension(win, "width")? {
                    cfg.width = width;
                }
                if let Some(height) = parse_optional_dimension(win, "height")? {
                    cfg.height = height;
                }
                if let Some(min_w) = parse_optional_dimension(win, "minWidth")? {
                    cfg.min_width = Some(min_w);
                }
                if let Some(min_h) = parse_optional_dimension(win, "minHeight")? {
                    cfg.min_height = Some(min_h);
                }
                if let Some(max_w) = parse_optional_dimension(win, "maxWidth")? {
                    cfg.max_width = Some(max_w);
                }
                if let Some(max_h) = parse_optional_dimension(win, "maxHeight")? {
                    cfg.max_height = Some(max_h);
                }
                if let Some(resizable) = parse_optional_bool(win, "resizable")? {
                    cfg.resizable = resizable;
                }
                if let Some(decorations) = parse_optional_bool(win, "decorations")? {
                    cfg.decorations = decorations;
                }
                if let Some(maximized) = parse_optional_bool(win, "maximized")? {
                    cfg.maximized = maximized;
                }
                if let Some(always_on_top) = parse_optional_bool(win, "alwaysOnTop")? {
                    cfg.always_on_top = always_on_top;
                }
                if let Some(visible) = parse_optional_bool(win, "visible")? {
                    cfg.visible = visible;
                }
                if let Some(center) = parse_optional_bool(win, "center")? {
                    cfg.center = center;
                }
                if let Some(icon_val) = win.get("icon") {
                    if !icon_val.is_null() {
                        let icon = icon_val
                            .as_str()
                            .ok_or_else(|| "invalid window.icon: expected string".to_string())?;
                        if icon.is_empty()
                            || icon.contains('\\')
                            || icon.starts_with('/')
                            || icon.split('/').any(|p| p.is_empty() || p == "." || p == "..")
                            || !icon.to_ascii_lowercase().ends_with(".png")
                        {
                            return Err("invalid window.icon: expected safe relative .png asset path".into());
                        }
                        cfg.icon = Some(icon.to_string());
                    }
                }
            }
        }

        cfg.validate_constraints()?;
        Ok(cfg)
    }

    pub fn validate_constraints(&self) -> Result<(), String> {
        if let (Some(min_w), Some(max_w)) = (self.min_width, self.max_width) {
            if min_w > max_w {
                return Err(format!(
                    "invalid window size constraints: minWidth ({min_w}) > maxWidth ({max_w})"
                ));
            }
        }
        if let (Some(min_h), Some(max_h)) = (self.min_height, self.max_height) {
            if min_h > max_h {
                return Err(format!(
                    "invalid window size constraints: minHeight ({min_h}) > maxHeight ({max_h})"
                ));
            }
        }
        Ok(())
    }

    pub fn size(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    /// Build cross-platform `winit::window::WindowAttributes` from this config.
    pub fn to_window_attributes(&self, icon: Option<Icon>) -> WindowAttributes {
        let mut attrs = Window::default_attributes()
            .with_title(&self.title)
            .with_inner_size(LogicalSize::new(self.width, self.height))
            .with_resizable(self.resizable)
            .with_decorations(self.decorations)
            .with_maximized(self.maximized)
            .with_visible(self.visible)
            .with_window_icon(icon)
            .with_window_level(if self.always_on_top {
                WindowLevel::AlwaysOnTop
            } else {
                WindowLevel::Normal
            });
        if self.min_width.is_some() || self.min_height.is_some() {
            attrs = attrs.with_min_inner_size(LogicalSize::new(
                self.min_width.unwrap_or(MIN_DIMENSION),
                self.min_height.unwrap_or(MIN_DIMENSION),
            ));
        }
        if self.max_width.is_some() || self.max_height.is_some() {
            attrs = attrs.with_max_inner_size(LogicalSize::new(
                self.max_width.unwrap_or(MAX_DIMENSION),
                self.max_height.unwrap_or(MAX_DIMENSION),
            ));
        }
        attrs
    }

    /// Apply initial centering on the primary/current monitor when `center` is true.
    pub fn apply_post_create(&self, window: &Window) {
        if self.center && !self.maximized {
            center_window(window);
        }
    }

    /// Diff-apply updated config fields to a live window during dev hot-reload.
    pub fn apply_live_update(&self, previous: &Self, window: &Window, icon: Option<Icon>) {
        if self.title != previous.title {
            window.set_title(&self.title);
        }
        if self.icon != previous.icon || icon.is_some() {
            window.set_window_icon(icon);
        }
        if self.size() != previous.size() {
            let _ = window.request_inner_size(LogicalSize::new(self.width, self.height));
        }
        if self.min_width != previous.min_width || self.min_height != previous.min_height {
            let min = (self.min_width.is_some() || self.min_height.is_some()).then(|| {
                LogicalSize::new(
                    self.min_width.unwrap_or(MIN_DIMENSION),
                    self.min_height.unwrap_or(MIN_DIMENSION),
                )
            });
            window.set_min_inner_size(min);
        }
        if self.max_width != previous.max_width || self.max_height != previous.max_height {
            let max = (self.max_width.is_some() || self.max_height.is_some()).then(|| {
                LogicalSize::new(
                    self.max_width.unwrap_or(MAX_DIMENSION),
                    self.max_height.unwrap_or(MAX_DIMENSION),
                )
            });
            window.set_max_inner_size(max);
        }
        if self.resizable != previous.resizable {
            window.set_resizable(self.resizable);
        }
        if self.decorations != previous.decorations {
            window.set_decorations(self.decorations);
        }
        if self.always_on_top != previous.always_on_top {
            window.set_window_level(if self.always_on_top {
                WindowLevel::AlwaysOnTop
            } else {
                WindowLevel::Normal
            });
        }
        if self.maximized != previous.maximized {
            window.set_maximized(self.maximized);
        }
        if self.visible != previous.visible {
            window.set_visible(self.visible);
        }
    }
}

/// Center a window on its current (or primary) monitor using winit's monitor geometry.
pub fn center_window(window: &Window) {
    let monitor = window
        .current_monitor()
        .or_else(|| window.primary_monitor());
    let Some(monitor) = monitor else { return };
    let mon_pos = monitor.position();
    let mon_size = monitor.size();
    let win_size = window.outer_size();
    let x = mon_pos.x + ((mon_size.width as i32 - win_size.width as i32) / 2).max(0);
    let y = mon_pos.y + ((mon_size.height as i32 - win_size.height as i32) / 2).max(0);
    window.set_outer_position(PhysicalPosition::new(x, y));
}

/// Authoritative snapshot of window state pushed from Rust to JS.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowStateSnapshot {
    pub title: String,
    pub width: f64,
    pub height: f64,
    pub scale_factor: f64,
    pub maximized: bool,
    pub minimized: bool,
    pub focused: bool,
    pub decorations: bool,
    pub resizable: bool,
    pub always_on_top: bool,
    pub visible: bool,
}

impl WindowStateSnapshot {
    pub fn capture(
        window: &Window,
        title: &str,
        always_on_top: bool,
        visible: bool,
        focused: bool,
    ) -> Self {
        let scale = window.scale_factor();
        let logical = window.inner_size().to_logical::<f64>(scale);
        Self {
            title: title.to_string(),
            width: logical.width,
            height: logical.height,
            scale_factor: scale,
            maximized: window.is_maximized(),
            minimized: window.is_minimized().unwrap_or(false),
            focused,
            decorations: window.is_decorated(),
            resizable: window.is_resizable(),
            always_on_top,
            visible,
        }
    }
}

/// Runtime window command sent from JS (`crabpad.window.*`) to the native host.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum WindowCommand {
    SetTitle { title: String },
    SetSize { width: u32, height: u32 },
    SetMinSize { width: Option<u32>, height: Option<u32> },
    SetMaxSize { width: Option<u32>, height: Option<u32> },
    SetResizable { resizable: bool },
    SetDecorations { decorations: bool },
    SetAlwaysOnTop {
        #[serde(rename = "alwaysOnTop")]
        always_on_top: bool,
    },
    Minimize,
    Maximize,
    Unmaximize,
    ToggleMaximize,
    Center,
    Show,
    Hide,
    Focus,
    StartDragging,
    Close,
    Destroy,
    CloseResponse {
        #[serde(rename = "requestId")]
        request_id: u64,
        allow: bool,
    },
}

/// Outcome returned by executing a validated `WindowCommand`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowCommandOutcome {
    None,
    StateChanged,
    RequestClose,
    ForceExit,
    CloseResponse { request_id: u64, allow: bool },
}

/// Parse and strictly validate a JSON array of window commands emitted by JS.
pub fn parse_window_commands(raw: &str) -> Result<Vec<WindowCommand>, String> {
    let commands: Vec<WindowCommand> =
        serde_json::from_str(raw).map_err(|e| format!("invalid window commands: {e}"))?;
    if commands.len() > MAX_COMMANDS_PER_FLUSH {
        return Err(format!(
            "too many window commands in one flush: {} (max {MAX_COMMANDS_PER_FLUSH})",
            commands.len()
        ));
    }
    for cmd in &commands {
        validate_command(cmd)?;
    }
    Ok(commands)
}

fn validate_dim(name: &str, value: u32) -> Result<(), String> {
    if !(MIN_DIMENSION..=MAX_DIMENSION).contains(&value) {
        return Err(format!(
            "invalid {name}: {value} out of range ({MIN_DIMENSION}..={MAX_DIMENSION})"
        ));
    }
    Ok(())
}

fn validate_command(cmd: &WindowCommand) -> Result<(), String> {
    match cmd {
        WindowCommand::SetTitle { title } => {
            validate_title(title)?;
        }
        WindowCommand::SetSize { width, height } => {
            validate_dim("width", *width)?;
            validate_dim("height", *height)?;
        }
        WindowCommand::SetMinSize { width, height } => {
            if let Some(w) = width {
                validate_dim("minWidth", *w)?;
            }
            if let Some(h) = height {
                validate_dim("minHeight", *h)?;
            }
        }
        WindowCommand::SetMaxSize { width, height } => {
            if let Some(w) = width {
                validate_dim("maxWidth", *w)?;
            }
            if let Some(h) = height {
                validate_dim("maxHeight", *h)?;
            }
        }
        WindowCommand::CloseResponse { request_id, .. } => {
            if *request_id == 0 {
                return Err("invalid closeResponse: requestId must be > 0".into());
            }
        }
        _ => {}
    }
    Ok(())
}

/// Execute a validated `WindowCommand` against a live `winit::window::Window`.
///
/// Updates tracked host-side state fields (`title`, `always_on_top`, `visible`)
/// that winit cannot always query back synchronously across all platforms.
pub fn execute_window_command(
    window: &Window,
    cmd: &WindowCommand,
    title: &mut String,
    always_on_top: &mut bool,
    visible: &mut bool,
) -> WindowCommandOutcome {
    match cmd {
        WindowCommand::SetTitle { title: next } => {
            if title != next {
                *title = next.clone();
                window.set_title(next);
                return WindowCommandOutcome::StateChanged;
            }
            WindowCommandOutcome::None
        }
        WindowCommand::SetSize { width, height } => {
            let _ = window.request_inner_size(LogicalSize::new(*width, *height));
            WindowCommandOutcome::StateChanged
        }
        WindowCommand::SetMinSize { width, height } => {
            let min = (width.is_some() || height.is_some()).then(|| {
                LogicalSize::new(
                    width.unwrap_or(MIN_DIMENSION),
                    height.unwrap_or(MIN_DIMENSION),
                )
            });
            window.set_min_inner_size(min);
            WindowCommandOutcome::None
        }
        WindowCommand::SetMaxSize { width, height } => {
            let max = (width.is_some() || height.is_some()).then(|| {
                LogicalSize::new(
                    width.unwrap_or(MAX_DIMENSION),
                    height.unwrap_or(MAX_DIMENSION),
                )
            });
            window.set_max_inner_size(max);
            WindowCommandOutcome::None
        }
        WindowCommand::SetResizable { resizable } => {
            window.set_resizable(*resizable);
            WindowCommandOutcome::StateChanged
        }
        WindowCommand::SetDecorations { decorations } => {
            window.set_decorations(*decorations);
            WindowCommandOutcome::StateChanged
        }
        WindowCommand::SetAlwaysOnTop { always_on_top: top } => {
            *always_on_top = *top;
            window.set_window_level(if *top {
                WindowLevel::AlwaysOnTop
            } else {
                WindowLevel::Normal
            });
            WindowCommandOutcome::StateChanged
        }
        WindowCommand::Minimize => {
            window.set_minimized(true);
            WindowCommandOutcome::StateChanged
        }
        WindowCommand::Maximize => {
            window.set_maximized(true);
            WindowCommandOutcome::StateChanged
        }
        WindowCommand::Unmaximize => {
            window.set_maximized(false);
            WindowCommandOutcome::StateChanged
        }
        WindowCommand::ToggleMaximize => {
            window.set_maximized(!window.is_maximized());
            WindowCommandOutcome::StateChanged
        }
        WindowCommand::Center => {
            center_window(window);
            WindowCommandOutcome::None
        }
        WindowCommand::Show => {
            *visible = true;
            window.set_visible(true);
            WindowCommandOutcome::StateChanged
        }
        WindowCommand::Hide => {
            *visible = false;
            window.set_visible(false);
            WindowCommandOutcome::StateChanged
        }
        WindowCommand::Focus => {
            window.focus_window();
            WindowCommandOutcome::None
        }
        WindowCommand::StartDragging => {
            let _ = window.drag_window();
            WindowCommandOutcome::None
        }
        WindowCommand::Close => WindowCommandOutcome::RequestClose,
        WindowCommand::Destroy => WindowCommandOutcome::ForceExit,
        WindowCommand::CloseResponse { request_id, allow } => {
            WindowCommandOutcome::CloseResponse {
                request_id: *request_id,
                allow: *allow,
            }
        }
    }
}

/// Decode a PNG icon asset into a cross-platform `winit::window::Icon`.
pub fn decode_window_icon_png(bytes: &[u8]) -> Result<Icon, String> {
    if bytes.is_empty() || bytes.len() > MAX_ICON_BYTES {
        return Err(format!(
            "invalid window icon: size must be 1..={MAX_ICON_BYTES} bytes"
        ));
    }
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(
        png::Transformations::EXPAND
            | png::Transformations::STRIP_16
            | png::Transformations::ALPHA,
    );
    let mut reader = decoder
        .read_info()
        .map_err(|e| format!("invalid window icon PNG: {e}"))?;
    let info = reader.info();
    if info.width == 0
        || info.height == 0
        || info.width > MAX_ICON_DIMENSION
        || info.height > MAX_ICON_DIMENSION
    {
        return Err(format!(
            "invalid window icon dimensions: {}x{} (max {MAX_ICON_DIMENSION}x{MAX_ICON_DIMENSION})",
            info.width, info.height
        ));
    }
    let out_len = reader
        .output_buffer_size()
        .ok_or_else(|| "window icon buffer size overflow".to_string())?;
    let mut buf = vec![0u8; out_len];
    let frame = reader
        .next_frame(&mut buf)
        .map_err(|e| format!("failed to decode window icon PNG: {e}"))?;
    let raw = &buf[..frame.buffer_size()];
    let rgba = match frame.color_type {
        png::ColorType::Rgba => raw.to_vec(),
        png::ColorType::Rgb => {
            let mut out = Vec::with_capacity((frame.width * frame.height * 4) as usize);
            for chunk in raw.chunks_exact(3) {
                out.extend_from_slice(&[chunk[0], chunk[1], chunk[2], 255]);
            }
            out
        }
        png::ColorType::GrayscaleAlpha => {
            let mut out = Vec::with_capacity((frame.width * frame.height * 4) as usize);
            for chunk in raw.chunks_exact(2) {
                out.extend_from_slice(&[chunk[0], chunk[0], chunk[0], chunk[1]]);
            }
            out
        }
        png::ColorType::Grayscale => {
            let mut out = Vec::with_capacity((frame.width * frame.height * 4) as usize);
            for &g in raw {
                out.extend_from_slice(&[g, g, g, 255]);
            }
            out
        }
        other => return Err(format!("unsupported window icon color type: {other:?}")),
    };
    Icon::from_rgba(rgba, frame.width, frame.height)
        .map_err(|e| format!("failed to construct window icon: {e}"))
}

/// Convenience helper for creating a window from `WindowConfig` on an `ActiveEventLoop`.
pub fn create_configured_window(
    event_loop: &ActiveEventLoop,
    config: &WindowConfig,
    icon: Option<Icon>,
) -> Result<Window, String> {
    let window = event_loop
        .create_window(config.to_window_attributes(icon))
        .map_err(|e| format!("failed to create native window: {e}"))?;
    config.apply_post_create(&window);
    Ok(window)
}

/// Mix a separator colour toward the text colour. A frameless window's border must read as a
/// window edge drawn over every layer, not as a divider line laid on its own surface colour.
pub fn frame_rgb(border: [u8; 3], text: [u8; 3]) -> [u8; 3] {
    const K: f32 = 0.45;
    let mix = |b: u8, t: u8| -> u8 { (b as f32 * (1.0 - K) + t as f32 * K).round().clamp(0.0, 255.0) as u8 };
    [mix(border[0], text[0]), mix(border[1], text[1]), mix(border[2], text[2])]
}

/// The border colour for a focus state: an unfocused window recedes toward the surface colour.
pub fn frame_rgb_state(border: [u8; 3], text: [u8; 3], surface: [u8; 3], focused: bool) -> [u8; 3] {
    let frame = frame_rgb(border, text);
    if focused {
        return frame;
    }
    const K: f32 = 0.45;
    let mix = |f: u8, s: u8| -> u8 { (f as f32 * (1.0 - K) + s as f32 * K).round().clamp(0.0, 255.0) as u8 };
    [mix(frame[0], surface[0]), mix(frame[1], surface[1]), mix(frame[2], surface[2])]
}

/// The four border strips of a frameless window, `t` physical pixels wide, in draw order
/// (top, bottom, left, right). A window too small for the border gets none.
pub fn window_frame_quads(w: f32, h: f32, t: f32, color: [f32; 4]) -> Vec<crate::render::QuadInstance> {
    if !(w > t * 2.0 && h > t * 2.0) {
        return Vec::new();
    }
    vec![
        crate::render::QuadInstance::solid(0.0, 0.0, w, t, color),
        crate::render::QuadInstance::solid(0.0, h - t, w, t, color),
        crate::render::QuadInstance::solid(0.0, 0.0, t, h, color),
        crate::render::QuadInstance::solid(w - t, 0.0, t, h, color),
    ]
}

static LAST_ATTACHED_ICON_SIZES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Returns `(large_px, small_px)` of the most recently attached executable resource icon.
pub fn last_attached_resource_icon_sizes() -> (u32, u32) {
    let packed = LAST_ATTACHED_ICON_SIZES.load(std::sync::atomic::Ordering::Acquire);
    ((packed >> 32) as u32, packed as u32)
}

fn record_attached_icon_sizes(sizes: (u32, u32)) {
    let packed = ((sizes.0 as u64) << 32) | (sizes.1 as u64);
    LAST_ATTACHED_ICON_SIZES.store(packed, std::sync::atomic::Ordering::Release);
}

/// Platform-neutral desktop window handle managed by `crabpad-runtime`.
///
/// Encapsulates `winit::window::Window` so upper-layer applications never depend on `winit`
/// directly, while automatically applying frameless rounded corners, DPI-aware resource icons,
/// work-area placement, IME cursor geometry, cursor icons, and background wake threads.
#[derive(Clone)]
pub struct DesktopWindow {
    inner: std::sync::Arc<Window>,
    resource_icon_id: Option<u16>,
}

impl DesktopWindow {
    pub(crate) fn create(
        event_loop: &ActiveEventLoop,
        config: &WindowConfig,
        resource_icon_id: Option<u16>,
    ) -> Result<Self, String> {
        let window = std::sync::Arc::new(create_configured_window(event_loop, config, None)?);
        window.set_ime_allowed(true);
        #[cfg(target_os = "windows")]
        {
            use winit::platform::windows::{CornerPreference, WindowExtWindows};
            if let Some(id) = resource_icon_id {
                let sizes = attach_resource_icon(&window, id, window.scale_factor());
                record_attached_icon_sizes(sizes);
            }
            if !config.decorations {
                window.set_corner_preference(CornerPreference::Round);
            }
            if let Some(work) = crate::platform::primary_work_area() {
                let s = window.scale_factor();
                let (x, y, w, h) = place_in_work_area(
                    work,
                    (config.width as f64 * s) as u32,
                    (config.height as f64 * s) as u32,
                );
                let cur = window.inner_size();
                if (w, h) != (cur.width, cur.height) {
                    let _ = window.request_inner_size(winit::dpi::PhysicalSize::new(w, h));
                }
                window.set_outer_position(PhysicalPosition::new(x, y));
            }
        }
        #[cfg(not(target_os = "windows"))]
        if resource_icon_id.is_some() {
            record_attached_icon_sizes(icon_sizes(window.scale_factor()));
        }
        Ok(Self {
            inner: window,
            resource_icon_id,
        })
    }

    pub(crate) fn matches_id(&self, id: winit::window::WindowId) -> bool {
        self.inner.id() == id
    }

    pub fn request_redraw(&self) {
        self.inner.request_redraw();
    }

    pub fn scale_factor(&self) -> f64 {
        self.inner.scale_factor()
    }

    pub fn set_title(&self, title: &str) {
        self.inner.set_title(title);
    }

    pub fn focus_window(&self) {
        self.inner.focus_window();
    }

    pub fn inner_size(&self) -> (u32, u32) {
        let s = self.inner.inner_size();
        (s.width, s.height)
    }

    pub fn is_maximized(&self) -> bool {
        self.inner.is_maximized()
    }

    pub fn set_visible(&self, visible: bool) {
        self.inner.set_visible(visible);
    }

    pub fn set_ime_allowed(&self, allowed: bool) {
        self.inner.set_ime_allowed(allowed);
    }

    pub fn set_ime_cursor_area(&self, x: i32, y: i32, width: u32, height: u32) {
        self.inner.set_ime_cursor_area(
            PhysicalPosition::new(x, y),
            winit::dpi::PhysicalSize::new(width.max(1), height.max(1)),
        );
    }

    pub fn on_scale_factor_changed(&self, scale: f64) {
        #[cfg(target_os = "windows")]
        if let Some(id) = self.resource_icon_id {
            let sizes = attach_resource_icon(&self.inner, id, scale);
            record_attached_icon_sizes(sizes);
        }
        #[cfg(not(target_os = "windows"))]
        if self.resource_icon_id.is_some() {
            record_attached_icon_sizes(icon_sizes(scale));
        }
    }

    pub fn update_cursor(
        &self,
        want: Option<crate::vline::style::CursorKind>,
        cached: &mut Option<crate::vline::style::CursorKind>,
    ) {
        use crate::vline::style::CursorKind;
        use winit::window::{Cursor, CursorIcon};
        let resolved = Some(want.unwrap_or(CursorKind::Default));
        if *cached != resolved {
            *cached = resolved;
            let icon = match want.unwrap_or(CursorKind::Default) {
                CursorKind::Pointer => CursorIcon::Pointer,
                CursorKind::Text => CursorIcon::Text,
                CursorKind::Default => CursorIcon::Default,
            };
            self.inner.set_cursor(Cursor::Icon(icon));
        }
    }

    pub fn dialog_owner(&self) -> Result<usize, String> {
        crate::platform::file_dialog_owner(&self.inner)
    }

    pub fn capture_state(
        &self,
        title: &str,
        always_on_top: bool,
        visible: bool,
        focused: bool,
    ) -> WindowStateSnapshot {
        WindowStateSnapshot::capture(&self.inner, title, always_on_top, visible, focused)
    }

    pub fn execute_command(
        &self,
        cmd: &WindowCommand,
        title: &mut String,
        always_on_top: &mut bool,
        visible: &mut bool,
    ) -> WindowCommandOutcome {
        execute_window_command(&self.inner, cmd, title, always_on_top, visible)
    }

    pub fn new_renderer(&self) -> crate::render::Renderer {
        crate::render::Renderer::new_windowed(self.inner.clone())
    }

    pub fn spawn_blink_loop(
        &self,
        rx: std::sync::mpsc::Receiver<bool>,
        anchor: std::sync::Arc<std::sync::atomic::AtomicU64>,
        due: std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) {
        let win = self.inner.clone();
        std::thread::spawn(move || crate::scheduler::blink_loop(rx, anchor, due, win));
    }

    pub fn spawn_timer_loop(
        &self,
        rx: std::sync::mpsc::Receiver<u64>,
        due: std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) {
        let win = self.inner.clone();
        std::thread::spawn(move || crate::scheduler::timer_loop(rx, due, win));
    }

    pub fn spawn_image_loader(
        &self,
        due: std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) -> crate::render::ImageLoader {
        crate::render::ImageLoader::spawn_with(self.inner.clone(), due)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn window_frame_color_and_quads() {
        let f = frame_rgb([0xe8, 0xe8, 0xed], [0x1d, 0x1d, 0x1f]);
        assert!((f[0] as i32 - 140).abs() <= 3 && (f[1] as i32 - 140).abs() <= 3);
        assert!(245 - f[0] as i32 >= 50 && 255 - f[2] as i32 >= 50);
        let fd = frame_rgb([0x3a, 0x3a, 0x3d], [0xe8, 0xe8, 0xea]);
        assert!(fd[0] as i32 - 0x1e >= 50);
        let light_surface = [0xff, 0xff, 0xff];
        let unfocused = frame_rgb_state([0xe8, 0xe8, 0xed], [0x1d, 0x1d, 0x1f], light_surface, false);
        assert_ne!(unfocused, f);
        assert!(255 - unfocused[0] as i32 >= 30);
        assert_eq!(frame_rgb_state([0xe8, 0xe8, 0xed], [0x1d, 0x1d, 0x1f], light_surface, true), f);
        let dark_unfocused = frame_rgb_state([0x3a, 0x3a, 0x3d], [0xe8, 0xe8, 0xea], [0x1e, 0x1e, 0x20], false);
        assert!(dark_unfocused[0] < fd[0] && dark_unfocused[0] as i32 - 0x1e >= 20);
        let q = window_frame_quads(2160.0, 1440.0, 2.0, [0.5; 4]);
        assert_eq!(q.len(), 4);
        assert_eq!(q[0].rect, [0.0, 0.0, 2160.0, 2.0]);
        assert_eq!(q[1].rect, [0.0, 1438.0, 2160.0, 2.0]);
        assert_eq!(q[2].rect, [0.0, 0.0, 2.0, 1440.0]);
        assert_eq!(q[3].rect, [2158.0, 0.0, 2.0, 1440.0]);
        assert!(window_frame_quads(3.0, 1440.0, 2.0, [0.5; 4]).is_empty());
    }

    #[test]
    fn work_area_placement_centers_and_clamps_physical_sizes() {
        let work = (0, 0, 1920, 1032);
        assert_eq!(place_in_work_area(work, 800, 600), (560, 216, 800, 600));
        assert_eq!(place_in_work_area(work, 1920, 1440), (0, 0, 1920, 1032));
        assert_eq!(place_in_work_area((-1920, 0, -100, 1000), 800, 600), (-1410, 200, 800, 600));
    }

    #[test]
    fn icon_size_selection_tracks_dpi_and_clamps_to_the_resource_ladder() {
        assert_eq!(icon_sizes(1.0), (32, 16));
        assert_eq!(icon_sizes(1.25), (48, 32));
        assert_eq!(icon_sizes(1.5), (48, 32));
        assert_eq!(icon_sizes(2.0), (64, 32));
        assert_eq!(icon_sizes(3.0), (128, 48));
        assert_eq!(icon_sizes(0.0), (32, 16));
        assert_eq!(icon_sizes(f64::NAN), (32, 16));
        assert_eq!(icon_sizes(20.0), (256, 256));
    }

    #[test]
    fn parses_legacy_flat_window_config_with_defaults() {
        let cfg = WindowConfig::from_json_value(&json!({
            "title": "Legacy App",
            "width": 1200,
            "height": 800
        }))
        .expect("legacy flat config");
        assert_eq!(cfg.title, "Legacy App");
        assert_eq!(cfg.width, 1200);
        assert_eq!(cfg.height, 800);
        assert!(cfg.resizable);
        assert!(cfg.decorations);
        assert!(!cfg.maximized);
        assert!(!cfg.always_on_top);
        assert!(cfg.visible);
        assert!(!cfg.center);
        assert_eq!(cfg.min_width, None);
    }

    #[test]
    fn structured_window_config_overrides_legacy_keys() {
        let cfg = WindowConfig::from_json_value(&json!({
            "title": "Old",
            "width": 600,
            "height": 400,
            "window": {
                "title": "New Shell",
                "width": 1280,
                "height": 720,
                "minWidth": 640,
                "minHeight": 480,
                "maxWidth": 1920,
                "maxHeight": 1080,
                "resizable": true,
                "decorations": false,
                "maximized": false,
                "alwaysOnTop": true,
                "visible": false,
                "center": true
            }
        }))
        .expect("structured config");
        assert_eq!(cfg.title, "New Shell");
        assert_eq!(cfg.width, 1280);
        assert_eq!(cfg.height, 720);
        assert_eq!(cfg.min_width, Some(640));
        assert_eq!(cfg.min_height, Some(480));
        assert_eq!(cfg.max_width, Some(1920));
        assert_eq!(cfg.max_height, Some(1080));
        assert!(!cfg.decorations);
        assert!(cfg.always_on_top);
        assert!(!cfg.visible);
        assert!(cfg.center);
    }

    #[test]
    fn rejects_invalid_constraints_and_types() {
        assert!(WindowConfig::from_json_value(&json!({
            "window": { "minWidth": 900, "maxWidth": 600 }
        }))
        .is_err());
        assert!(WindowConfig::from_json_value(&json!({
            "window": { "width": 50 }
        }))
        .is_err());
        assert!(WindowConfig::from_json_value(&json!({
            "window": { "decorations": "yes" }
        }))
        .is_err());
        assert!(WindowConfig::from_json_value(&json!({
            "window": { "title": "bad\x00title" }
        }))
        .is_err());
    }

    #[test]
    fn parses_and_validates_window_commands() {
        let cmds = parse_window_commands(
            r#"[
                {"op":"setTitle","title":"Demo"},
                {"op":"setSize","width":1024,"height":768},
                {"op":"setDecorations","decorations":false},
                {"op":"setAlwaysOnTop","alwaysOnTop":true},
                {"op":"toggleMaximize"},
                {"op":"startDragging"},
                {"op":"closeResponse","requestId":1,"allow":false}
            ]"#,
        )
        .expect("valid commands");
        assert_eq!(cmds.len(), 7);
        assert_eq!(
            cmds[0],
            WindowCommand::SetTitle {
                title: "Demo".into()
            }
        );
        assert_eq!(
            cmds[3],
            WindowCommand::SetAlwaysOnTop {
                always_on_top: true
            }
        );
        assert_eq!(
            cmds[6],
            WindowCommand::CloseResponse {
                request_id: 1,
                allow: false
            }
        );
    }

    #[test]
    fn rejects_malformed_or_out_of_range_window_commands() {
        assert!(parse_window_commands(r#"[{"op":"setSize","width":10,"height":500}]"#).is_err());
        assert!(parse_window_commands(r#"[{"op":"closeResponse","requestId":0,"allow":true}]"#).is_err());
        assert!(parse_window_commands(r#"[{"op":"unknownOp"}]"#).is_err());
        let too_many = format!(
            "[{}]",
            vec![r#"{"op":"minimize"}"#; MAX_COMMANDS_PER_FLUSH + 1].join(",")
        );
        assert!(parse_window_commands(&too_many).is_err());
    }

    #[test]
    fn decodes_valid_png_window_icon_and_rejects_corrupt_data() {
        let mut png_bytes = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut png_bytes, 2, 2);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().expect("png header");
            writer
                .write_image_data(&[
                    255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
                ])
                .expect("png data");
        }
        decode_window_icon_png(&png_bytes).expect("valid 2x2 RGBA PNG icon");
        assert!(decode_window_icon_png(b"not a png").is_err());
        assert!(decode_window_icon_png(&[]).is_err());
        assert!(WindowConfig::from_json_value(&json!({
            "window": { "icon": "window-icon.png" }
        }))
        .unwrap()
        .icon
        .as_deref() == Some("window-icon.png"));
        assert!(WindowConfig::from_json_value(&json!({
            "window": { "icon": "../escape.png" }
        }))
        .is_err());
        assert!(WindowConfig::from_json_value(&json!({
            "window": { "icon": "icon.ico" }
        }))
        .is_err());
    }
}
