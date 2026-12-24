use std::fmt;

/// Failure reported by a PCM audio primitive.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioError {
    operation: &'static str,
    hresult: Option<i32>,
}

impl AudioError {
    /// A platform call failed with an HRESULT.
    pub(crate) fn from_hresult(operation: &'static str, hresult: i32) -> Self {
        Self { operation, hresult: Some(hresult) }
    }

    /// A failure that has no HRESULT (invalid argument, unsupported platform).
    pub(crate) fn message(operation: &'static str) -> Self {
        Self { operation, hresult: None }
    }

    /// Short label of the step that failed.
    pub fn operation(&self) -> &'static str {
        self.operation
    }

    /// HRESULT returned by the system, when the failure came from a platform call.
    pub fn hresult(&self) -> Option<i32> {
        self.hresult
    }
}

impl fmt::Display for AudioError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.hresult {
            Some(hr) => write!(f, "{}（0x{:08X}）", self.operation, hr as u32),
            None => f.write_str(self.operation),
        }
    }
}

impl std::error::Error for AudioError {}

/// Result alias used by the audio primitives.
pub type Result<T> = std::result::Result<T, AudioError>;
