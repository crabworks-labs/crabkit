//! Shared frame scheduling primitives for native component hosts.

use std::sync::Arc;
use winit::window::Window;

fn blink_base() -> &'static std::time::Instant {
    static BASE: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    BASE.get_or_init(std::time::Instant::now)
}

pub fn blink_now_ms() -> u64 {
    blink_base().elapsed().as_millis() as u64
}

pub const BLINK_HALF_MS: u64 = 500;

pub fn blink_phase_on(anchor_ms: u64, ms: u64) -> bool {
    (ms.saturating_sub(anchor_ms) / BLINK_HALF_MS) % 2 == 0
}

pub fn blink_gate(
    shot_mode: bool,
    window_focused: bool,
    editor_focus: bool,
    has_tab: bool,
    form_focus: bool,
) -> bool {
    !shot_mode && window_focused && ((editor_focus && has_tab) || form_focus)
}

pub const TIMER_MIN_WAIT_MS: u64 = 16;
pub const TIMER_MAX_WAIT_MS: u64 = 250;

pub fn timer_wait_ms(raw: &str) -> Option<u64> {
    let value: f64 = raw.trim().parse().ok()?;
    if !value.is_finite() || value < 0.0 {
        return None;
    }
    Some((value.ceil().min(2147483647.0) as u64 + 1).max(TIMER_MIN_WAIT_MS))
}

#[derive(Debug, Default)]
pub struct BlinkTicker {
    last_on: bool,
}

impl BlinkTicker {
    pub fn tick(&mut self, anchor_ms: u64, now_ms: u64) -> bool {
        let on = blink_phase_on(anchor_ms, now_ms);
        if on == self.last_on {
            return false;
        }
        self.last_on = on;
        true
    }
}

#[derive(Debug, Default)]
pub struct FrameScheduler {
    pub dirty: bool,
    pub blink_due: bool,
    pub timer_due: bool,
    pub composed: u64,
    pub skipped: u64,
}

impl FrameScheduler {
    pub fn mark_dirty(&mut self) {
        self.dirty = true;
    }

    pub fn mark_blink_due(&mut self) {
        self.blink_due = true;
    }

    pub fn mark_timer_due(&mut self) {
        self.timer_due = true;
    }

    pub fn take_frame(&mut self) -> bool {
        if self.dirty || self.blink_due || self.timer_due {
            self.dirty = false;
            self.blink_due = false;
            self.timer_due = false;
            self.composed += 1;
            true
        } else {
            self.skipped += 1;
            false
        }
    }
}

pub fn blink_loop(
    rx: std::sync::mpsc::Receiver<bool>,
    anchor: Arc<std::sync::atomic::AtomicU64>,
    due: Arc<std::sync::atomic::AtomicBool>,
    window: Arc<Window>,
) {
    use std::sync::atomic::Ordering;
    let mut active = false;
    let mut ticker = BlinkTicker::default();
    loop {
        if !active {
            match rx.recv() {
                Ok(true) => active = true,
                Ok(false) => {}
                Err(_) => return,
            }
            continue;
        }
        match rx.recv_timeout(std::time::Duration::from_millis(100)) {
            Ok(value) => {
                active = value;
                continue;
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
        }
        if ticker.tick(anchor.load(Ordering::Acquire), blink_now_ms()) {
            due.store(true, Ordering::Release);
            window.request_redraw();
        }
    }
}

/// Deadlines are absolute so continued input cannot restart a component delay.
pub fn timer_loop(
    rx: std::sync::mpsc::Receiver<u64>,
    due: Arc<std::sync::atomic::AtomicBool>,
    window: Arc<Window>,
) {
    use std::sync::atomic::Ordering;
    let mut deadline: Option<u64> = None;
    loop {
        let now = blink_now_ms();
        match deadline {
            None => match rx.recv() {
                Ok(value) => deadline = Some(value),
                Err(_) => return,
            },
            Some(current) => {
                if now >= current {
                    due.store(true, Ordering::Release);
                    window.request_redraw();
                    deadline = None;
                    continue;
                }
                let wait = (current - now).min(TIMER_MAX_WAIT_MS);
                match rx.recv_timeout(std::time::Duration::from_millis(wait)) {
                    Ok(value) => deadline = Some(deadline.map_or(value, |previous| previous.min(value))),
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return,
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_scheduler_gates_idle_frames() {
        let mut scheduler = FrameScheduler::default();
        assert!(!scheduler.take_frame());
        scheduler.mark_dirty();
        assert!(scheduler.take_frame());
        assert!(!scheduler.take_frame());
        scheduler.mark_blink_due();
        assert!(scheduler.take_frame());
        assert!(!scheduler.take_frame());
        scheduler.mark_timer_due();
        assert!(scheduler.take_frame());
        assert!(!scheduler.take_frame());
        assert_eq!((scheduler.composed, scheduler.skipped), (3, 4));
    }

    #[test]
    fn timer_wait_ms_normalizes_javascript_deadlines() {
        assert_eq!(timer_wait_ms("-1"), None);
        assert_eq!(timer_wait_ms(""), None);
        assert_eq!(timer_wait_ms("NaN"), None);
        assert_eq!(timer_wait_ms("abc"), None);
        assert_eq!(timer_wait_ms("0"), Some(TIMER_MIN_WAIT_MS));
        assert_eq!(timer_wait_ms("7"), Some(TIMER_MIN_WAIT_MS));
        assert_eq!(timer_wait_ms("300"), Some(301));
        assert_eq!(timer_wait_ms(" 250 "), Some(251));
        assert_eq!(timer_wait_ms("0.5"), Some(TIMER_MIN_WAIT_MS));
        assert_eq!(timer_wait_ms("25.25"), Some(27));
        assert_eq!(timer_wait_ms("Infinity"), None);
        assert_eq!(timer_wait_ms("214748364700"), Some(2147483648));
    }

    #[test]
    fn blink_phase_and_gate_keep_existing_timing() {
        assert!(blink_phase_on(0, 0));
        assert!(blink_phase_on(0, BLINK_HALF_MS - 1));
        assert!(!blink_phase_on(0, BLINK_HALF_MS));
        assert!(blink_phase_on(0, 2 * BLINK_HALF_MS));
        assert!(blink_phase_on(1200, 1200));
        assert!(!blink_phase_on(1200, 1700));
        assert!(blink_phase_on(5000, 4990));

        assert!(blink_gate(false, true, true, true, false));
        assert!(blink_gate(false, true, false, false, true));
        assert!(!blink_gate(true, true, true, true, false));
        assert!(!blink_gate(false, false, true, true, false));
        assert!(!blink_gate(false, true, false, false, false));
    }

    #[test]
    fn blink_ticker_fires_only_when_phase_changes() {
        let mut ticker = BlinkTicker::default();
        let flips = (0..100).filter(|step| ticker.tick(0, step * 100)).count();
        assert_eq!(flips, 20);
        assert!(ticker.tick(9_000, 9_100));
    }
}
