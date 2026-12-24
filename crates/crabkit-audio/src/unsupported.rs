//! Stand-in for platforms without a supported audio backend: every entry point reports that
//! the platform has no implementation, so the SDK still compiles everywhere.

use std::marker::PhantomData;

use crate::error::{AudioError, Result};
use crate::{AudioRole, PcmFormat};

fn unsupported() -> AudioError {
    AudioError::message("当前平台不支持 PCM 音频采集与播放（仅 Windows WASAPI）")
}

/// Placeholder COM apartment guard; initialization always fails on this platform.
pub struct ComApartment;

impl ComApartment {
    pub fn initialize() -> Result<Self> {
        Err(unsupported())
    }
}

/// Placeholder capture stream; `open` always fails on this platform.
pub struct CaptureStream;

/// Placeholder capture packet borrowed from a capture stream.
pub struct CapturePacket<'a> {
    _stream: PhantomData<&'a CaptureStream>,
}

impl CapturePacket<'_> {
    /// Frames in this packet (always zero: no packet can be read on this platform).
    pub fn frames(&self) -> u32 {
        0
    }

    /// Always false: no packet can be read on this platform.
    pub fn silent(&self) -> bool {
        false
    }

    /// No-op: there are no samples to append.
    pub fn extend_samples(&self, _out: &mut Vec<i16>) {}
}

impl CaptureStream {
    pub fn open(
        _role: AudioRole,
        _format: PcmFormat,
        _buffer_ms: u32,
    ) -> Result<Self> {
        Err(unsupported())
    }

    pub fn start(&self) -> Result<()> {
        Err(unsupported())
    }

    pub fn stop(&self) -> Result<()> {
        Err(unsupported())
    }

    pub fn read_packet(&self) -> Result<Option<CapturePacket<'_>>> {
        Err(unsupported())
    }
}

/// Placeholder render stream; `open` always fails on this platform.
pub struct RenderStream;

impl RenderStream {
    pub fn open(
        _role: AudioRole,
        _format: PcmFormat,
        _buffer_ms: u32,
    ) -> Result<Self> {
        Err(unsupported())
    }

    pub fn start(&self) -> Result<()> {
        Err(unsupported())
    }

    pub fn stop(&self) -> Result<()> {
        Err(unsupported())
    }

    pub fn reset(&self) -> Result<()> {
        Err(unsupported())
    }

    pub fn buffer_frames(&self) -> u32 {
        0
    }

    pub fn padding(&self) -> Result<u32> {
        Err(unsupported())
    }

    pub fn write(&self, _samples: &[i16]) -> Result<u32> {
        Err(unsupported())
    }
}
