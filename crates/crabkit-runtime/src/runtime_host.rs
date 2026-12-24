//! Generic desktop application runner (`RuntimeHost` + `AppHost`) owned by `crabkit-runtime`.
//!
//! Upper-layer applications implement `AppHost` using purely platform-neutral SDK types
//! (`DesktopWindow`, `HostControl`, `HostWindowEvent`, `HostKey`, `HostEventSender`) without
//! depending on `winit` or `windows-sys`.

use winit::application::ApplicationHandler;
use winit::event::{ElementState, Ime, MouseButton, MouseScrollDelta, StartCause, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy};
use winit::keyboard::{Key, KeyCode, ModifiersState, NamedKey, PhysicalKey};
use winit::window::WindowId;

#[cfg(target_os = "windows")]
use winit::platform::windows::EventLoopBuilderExtWindows;

use crate::window::{DesktopWindow, WindowConfig};

/// Low-level runner hook used internally inside `crabkit-runtime` (e.g. `crabkit-native`).
pub trait RuntimeHost {
    type UserEvent: 'static;

    fn on_event_loop_ready(&mut self, _proxy: EventLoopProxy<Self::UserEvent>) {}
    fn on_resumed(&mut self, el: &ActiveEventLoop);
    fn on_window_event(&mut self, el: &ActiveEventLoop, id: WindowId, event: WindowEvent) -> bool;
    fn on_user_event(&mut self, _el: &ActiveEventLoop, _event: Self::UserEvent) {}
    fn on_new_events(&mut self, _el: &ActiveEventLoop, _cause: StartCause) {}
    fn on_about_to_wait(&mut self, _el: &ActiveEventLoop) {}
    fn on_exiting(&mut self, _el: &ActiveEventLoop) {}
}

struct RuntimeRunner<'a, H: RuntimeHost> {
    host: &'a mut H,
}

impl<H: RuntimeHost> ApplicationHandler<H::UserEvent> for RuntimeRunner<'_, H> {
    fn new_events(&mut self, el: &ActiveEventLoop, cause: StartCause) {
        self.host.on_new_events(el, cause);
    }
    fn resumed(&mut self, el: &ActiveEventLoop) {
        self.host.on_resumed(el);
    }
    fn user_event(&mut self, el: &ActiveEventLoop, event: H::UserEvent) {
        self.host.on_user_event(el, event);
    }
    fn window_event(&mut self, el: &ActiveEventLoop, id: WindowId, event: WindowEvent) {
        if self.host.on_window_event(el, id, event) {
            el.exit();
        }
    }
    fn about_to_wait(&mut self, el: &ActiveEventLoop) {
        self.host.on_about_to_wait(el);
    }
    fn exiting(&mut self, el: &ActiveEventLoop) {
        self.host.on_exiting(el);
    }
}

pub fn run_host<H: RuntimeHost>(host: &mut H) -> Result<(), String> {
    let mut builder = EventLoop::<H::UserEvent>::with_user_event();
    #[cfg(target_os = "windows")]
    builder.with_any_thread(true);
    let event_loop = builder
        .build()
        .map_err(|e| format!("failed to create SDK event loop: {e}"))?;
    host.on_event_loop_ready(event_loop.create_proxy());
    let mut runner = RuntimeRunner { host };
    event_loop
        .run_app(&mut runner)
        .map_err(|e| format!("SDK event loop exited with error: {e}"))
}

// ============================================================================
// High-level platform-neutral AppHost API (zero `winit` exposure to apps)
// ============================================================================

pub struct HostEventSender<E: 'static> {
    proxy: EventLoopProxy<E>,
}

impl<E: 'static> Clone for HostEventSender<E> {
    fn clone(&self) -> Self {
        Self {
            proxy: self.proxy.clone(),
        }
    }
}

impl<E: 'static> HostEventSender<E> {
    pub fn send(&self, event: E) -> bool {
        self.proxy.send_event(event).is_ok()
    }
}

pub struct HostControl<'a> {
    el: &'a ActiveEventLoop,
}

impl HostControl<'_> {
    pub fn create_window(
        &self,
        config: &WindowConfig,
        resource_icon_id: Option<u16>,
    ) -> Result<DesktopWindow, String> {
        DesktopWindow::create(self.el, config, resource_icon_id)
    }

    pub fn set_wait(&self) {
        self.el.set_control_flow(ControlFlow::Wait);
    }

    pub fn exit(&self) {
        self.el.exit();
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct HostModifiers {
    pub ctrl: bool,
    pub shift: bool,
    pub alt: bool,
    pub meta: bool,
}

impl HostModifiers {
    pub const CTRL: Self = Self { ctrl: true, shift: false, alt: false, meta: false };
    pub const SHIFT: Self = Self { ctrl: false, shift: true, alt: false, meta: false };
    pub const ALT: Self = Self { ctrl: false, shift: false, alt: true, meta: false };

    pub fn is_ctrl_only(&self) -> bool {
        self.ctrl && !self.shift && !self.alt && !self.meta
    }

    pub fn ctrl_or_meta(&self) -> bool {
        self.ctrl || self.meta
    }
}

impl From<ModifiersState> for HostModifiers {
    fn from(m: ModifiersState) -> Self {
        Self {
            ctrl: m.control_key(),
            shift: m.shift_key(),
            alt: m.alt_key(),
            meta: m.super_key(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostMouseButton {
    Left,
    Right,
    Middle,
    Other(u16),
}

impl From<MouseButton> for HostMouseButton {
    fn from(btn: MouseButton) -> Self {
        match btn {
            MouseButton::Left => Self::Left,
            MouseButton::Right => Self::Right,
            MouseButton::Middle => Self::Middle,
            MouseButton::Back => Self::Other(4),
            MouseButton::Forward => Self::Other(5),
            MouseButton::Other(n) => Self::Other(n),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum HostScrollDelta {
    Lines(f32, f32),
    Pixels(f32, f32),
}

impl From<MouseScrollDelta> for HostScrollDelta {
    fn from(delta: MouseScrollDelta) -> Self {
        match delta {
            MouseScrollDelta::LineDelta(x, y) => Self::Lines(x, y),
            MouseScrollDelta::PixelDelta(pos) => Self::Pixels(pos.x as f32, pos.y as f32),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostNamedKey {
    Escape,
    Backspace,
    Delete,
    Enter,
    Tab,
    Space,
    ArrowLeft,
    ArrowRight,
    ArrowUp,
    ArrowDown,
    Home,
    End,
    PageUp,
    PageDown,
    F12,
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostKey {
    pub key: String,
    pub code: String,
    pub character: Option<String>,
    pub named: Option<HostNamedKey>,
    pub text: Option<String>,
    pub pressed: bool,
    pub repeat: bool,
}

impl HostKey {
    pub fn char_key(ch: &str, code: &str) -> Self {
        Self {
            key: ch.to_string(),
            code: code.to_string(),
            character: Some(ch.to_string()),
            named: None,
            text: Some(ch.to_string()),
            pressed: true,
            repeat: false,
        }
    }

    pub fn named_key(named: HostNamedKey, key_name: &str, code: &str) -> Self {
        Self {
            key: key_name.to_string(),
            code: code.to_string(),
            character: None,
            named: Some(named),
            text: (named == HostNamedKey::Space).then(|| " ".to_string()),
            pressed: true,
            repeat: false,
        }
    }

    pub fn released(mut self) -> Self {
        self.pressed = false;
        self
    }
}

impl From<&winit::event::KeyEvent> for HostKey {
    fn from(event: &winit::event::KeyEvent) -> Self {
        let key = crate::input::key_name(&event.logical_key);
        let code = match &event.physical_key {
            PhysicalKey::Code(KeyCode::SuperLeft) => "MetaLeft".into(),
            PhysicalKey::Code(KeyCode::SuperRight) => "MetaRight".into(),
            PhysicalKey::Code(c) => format!("{c:?}"),
            PhysicalKey::Unidentified(_) => String::new(),
        };
        let (character, named) = match &event.logical_key {
            Key::Character(s) => (Some(s.to_string()), None),
            Key::Named(n) => {
                let mapped = match n {
                    NamedKey::Escape => HostNamedKey::Escape,
                    NamedKey::Backspace => HostNamedKey::Backspace,
                    NamedKey::Delete => HostNamedKey::Delete,
                    NamedKey::Enter => HostNamedKey::Enter,
                    NamedKey::Tab => HostNamedKey::Tab,
                    NamedKey::Space => HostNamedKey::Space,
                    NamedKey::ArrowLeft => HostNamedKey::ArrowLeft,
                    NamedKey::ArrowRight => HostNamedKey::ArrowRight,
                    NamedKey::ArrowUp => HostNamedKey::ArrowUp,
                    NamedKey::ArrowDown => HostNamedKey::ArrowDown,
                    NamedKey::Home => HostNamedKey::Home,
                    NamedKey::End => HostNamedKey::End,
                    NamedKey::PageUp => HostNamedKey::PageUp,
                    NamedKey::PageDown => HostNamedKey::PageDown,
                    NamedKey::F12 => HostNamedKey::F12,
                    _ => HostNamedKey::Other,
                };
                (None, Some(mapped))
            }
            _ => (None, None),
        };
        Self {
            key,
            code,
            character,
            named,
            text: event.text.as_ref().map(|t| t.to_string()),
            pressed: event.state == ElementState::Pressed,
            repeat: event.repeat,
        }
    }
}

pub enum HostWindowEvent {
    CloseRequested,
    RedrawRequested,
    Resized(u32, u32),
    ScaleFactorChanged(f64),
    Focused(bool),
    Occluded(bool),
    CursorEntered,
    CursorLeft,
    CursorMoved(f32, f32),
    MouseInput {
        pressed: bool,
        button: HostMouseButton,
    },
    MouseWheel(HostScrollDelta),
    ModifiersChanged(HostModifiers),
    ImeEnabled,
    ImePreedit(String, Option<usize>),
    ImeCommit(String),
    ImeDisabled,
    KeyboardInput(HostKey),
    Other,
}

pub trait AppHost {
    type UserEvent: 'static;

    fn window(&self) -> Option<&DesktopWindow>;
    fn on_ready(&mut self, _sender: HostEventSender<Self::UserEvent>) {}
    fn on_resumed(&mut self, el: &HostControl<'_>);
    fn on_user_event(&mut self, _el: &HostControl<'_>, _event: Self::UserEvent) {}
    fn on_window_event(&mut self, el: &HostControl<'_>, event: HostWindowEvent) -> bool;
    fn on_exiting(&mut self) {}
}

struct AppHostAdapter<'a, A: AppHost> {
    app: &'a mut A,
}

impl<A: AppHost> RuntimeHost for AppHostAdapter<'_, A> {
    type UserEvent = A::UserEvent;

    fn on_event_loop_ready(&mut self, proxy: EventLoopProxy<Self::UserEvent>) {
        self.app.on_ready(HostEventSender { proxy });
    }

    fn on_resumed(&mut self, el: &ActiveEventLoop) {
        self.app.on_resumed(&HostControl { el });
    }

    fn on_user_event(&mut self, el: &ActiveEventLoop, event: Self::UserEvent) {
        self.app.on_user_event(&HostControl { el }, event);
    }

    fn on_window_event(&mut self, el: &ActiveEventLoop, id: WindowId, event: WindowEvent) -> bool {
        if self.app.window().is_none_or(|win| !win.matches_id(id)) {
            return false;
        }
        let mapped = match event {
            WindowEvent::CloseRequested => HostWindowEvent::CloseRequested,
            WindowEvent::RedrawRequested => HostWindowEvent::RedrawRequested,
            WindowEvent::Resized(s) => HostWindowEvent::Resized(s.width, s.height),
            WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                HostWindowEvent::ScaleFactorChanged(scale_factor)
            }
            WindowEvent::Focused(f) => HostWindowEvent::Focused(f),
            WindowEvent::Occluded(h) => HostWindowEvent::Occluded(h),
            WindowEvent::CursorEntered { .. } => HostWindowEvent::CursorEntered,
            WindowEvent::CursorLeft { .. } => HostWindowEvent::CursorLeft,
            WindowEvent::CursorMoved { position, .. } => {
                HostWindowEvent::CursorMoved(position.x as f32, position.y as f32)
            }
            WindowEvent::MouseInput { state, button, .. } => HostWindowEvent::MouseInput {
                pressed: state == ElementState::Pressed,
                button: button.into(),
            },
            WindowEvent::MouseWheel { delta, .. } => HostWindowEvent::MouseWheel(delta.into()),
            WindowEvent::ModifiersChanged(m) => HostWindowEvent::ModifiersChanged(m.state().into()),
            WindowEvent::Ime(Ime::Enabled) => HostWindowEvent::ImeEnabled,
            WindowEvent::Ime(Ime::Preedit(text, cursor)) => {
                HostWindowEvent::ImePreedit(text, cursor.map(|(s, _)| s))
            }
            WindowEvent::Ime(Ime::Commit(text)) => HostWindowEvent::ImeCommit(text),
            WindowEvent::Ime(Ime::Disabled) => HostWindowEvent::ImeDisabled,
            WindowEvent::KeyboardInput { event, .. } => {
                HostWindowEvent::KeyboardInput((&event).into())
            }
            _ => HostWindowEvent::Other,
        };
        self.app.on_window_event(&HostControl { el }, mapped)
    }

    fn on_exiting(&mut self, _el: &ActiveEventLoop) {
        self.app.on_exiting();
    }
}

pub fn run_app_host<A: AppHost>(app: &mut A) -> Result<(), String> {
    let mut adapter = AppHostAdapter { app };
    run_host(&mut adapter)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct DummyHost {
        ready_called: bool,
    }

    impl RuntimeHost for DummyHost {
        type UserEvent = ();
        fn on_event_loop_ready(&mut self, _proxy: EventLoopProxy<()>) {
            self.ready_called = true;
        }
        fn on_resumed(&mut self, _el: &ActiveEventLoop) {}
        fn on_window_event(&mut self, _el: &ActiveEventLoop, _id: WindowId, _event: WindowEvent) -> bool {
            false
        }
    }

    #[test]
    fn runtime_host_trait_is_object_compatible_with_runner() {
        let mut host = DummyHost { ready_called: false };
        let runner = RuntimeRunner { host: &mut host };
        assert!(!runner.host.ready_called);
    }
}
