//! System-level PCM audio primitives.
//!
//! `crabkit-audio` wraps the platform's shared-mode audio endpoints (WASAPI on Windows) as a
//! small set of synchronous, sample-level primitives: open the default capture or render
//! endpoint for a role, start/stop/reset the stream, dequeue captured PCM packets and write
//! PCM frames into the render buffer. It deliberately knows nothing about recordings, WAV
//! files, speech recognition or any product-level session state; those stay in the
//! application that builds on these primitives.
//!
//! Every stream belongs to the thread that opened it. Call [`ComApartment::initialize`] once
//! on that thread and keep the guard alive for as long as the streams do.

mod error;

pub use error::{AudioError, Result};

/// Interleaved signed 16-bit little-endian PCM layout spoken by the audio primitives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PcmFormat {
    /// Frames per second per channel.
    pub sample_rate: u32,
    /// Number of interleaved channels.
    pub channels: u16,
}

impl PcmFormat {
    /// Bytes in one PCM16 sample.
    pub const BYTES_PER_SAMPLE: u16 = 2;

    /// Describe an interleaved 16-bit PCM stream.
    pub const fn pcm16(sample_rate: u32, channels: u16) -> Self {
        Self { sample_rate, channels }
    }

    /// Bytes in one frame (one sample for every channel).
    pub const fn block_align(&self) -> u16 {
        self.channels * Self::BYTES_PER_SAMPLE
    }

    /// Average bytes per second, as `WAVEFORMATEX::nAvgBytesPerSec` expects it.
    pub const fn average_bytes_per_second(&self) -> u32 {
        self.sample_rate * self.block_align() as u32
    }

    pub(crate) fn validate(&self) -> Result<()> {
        let channels = u32::from(self.channels);
        if self.sample_rate == 0
            || channels == 0
            || self.sample_rate > u32::MAX / (channels * u32::from(Self::BYTES_PER_SAMPLE))
        {
            return Err(AudioError::message(
                "无效的 PCM 格式：采样率与声道数必须为正，字节率不得溢出",
            ));
        }
        Ok(())
    }
}

/// Which default endpoint role a stream asks the system for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AudioRole {
    /// Default console endpoint (ordinary recording / playback device).
    Console,
    /// Default communications endpoint (the headset or microphone the system uses for calls).
    Communications,
}

#[cfg(windows)]
mod wasapi;
#[cfg(windows)]
pub use wasapi::{CapturePacket, CaptureStream, ComApartment, RenderStream};

#[cfg(not(windows))]
mod unsupported;
#[cfg(not(windows))]
pub use unsupported::{CapturePacket, CaptureStream, ComApartment, RenderStream};
