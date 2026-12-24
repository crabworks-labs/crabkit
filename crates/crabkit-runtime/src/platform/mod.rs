//! Cross-platform desktop boundaries for the standalone native runtime.
//!
//! Windows uses Win32 native dialogs/clipboard/shell APIs; macOS and Linux
//! use standard OS desktop utilities (`pbcopy`/`osascript`/`open`,
//! `wl-copy`/`xclip`/`zenity`/`kdialog`/`xdg-open`) without adding extra crate
//! dependencies.

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SaveFileOptions {
    pub owner: usize,
    pub title: Option<String>,
    pub default_name: Option<String>,
    pub extensions: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct OpenFolderOptions {
    pub owner: usize,
    pub title: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MessageBoxKind {
    Info,
    Warning,
    Error,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MessageBoxButtons {
    Ok,
    OkCancel,
    YesNo,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MessageBoxOutcome {
    Ok,
    Cancel,
    Yes,
    No,
}

impl MessageBoxOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Cancel => "cancel",
            Self::Yes => "yes",
            Self::No => "no",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MessageBoxOptions {
    pub owner: usize,
    pub title: String,
    pub message: String,
    pub kind: MessageBoxKind,
    pub buttons: MessageBoxButtons,
}

/// Check whether a path component is a symbolic link, junction, or mount point.
#[cfg(windows)]
pub fn is_link_metadata(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.file_type().is_symlink() || metadata.file_attributes() & 0x400 != 0
}

#[cfg(not(windows))]
pub fn is_link_metadata(metadata: &std::fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

/// Refuse in-place replacement when another directory entry shares the file.
pub fn ensure_single_link(file: &std::fs::File) -> Result<(), String> {
    #[cfg(windows)]
    { windows::ensure_single_link(file) }
    #[cfg(not(windows))]
    { let _ = file; Err("hard-link validation is not implemented on this platform".into()) }
}

/// Stable identity for a currently-open file handle.
pub fn file_identity(file: &std::fs::File) -> Result<String, String> {
    #[cfg(windows)]
    { windows::file_identity(file) }
    #[cfg(not(windows))]
    { let _ = file; Err("file identity is not implemented on this platform".into()) }
}

/// Open a single file using an optional double-NUL terminated Windows filter string.
pub fn open_file_dialog(filter: Option<&str>) -> Result<Option<std::path::PathBuf>, String> {
    #[cfg(windows)]
    { windows::open_file_dialog(filter) }
    #[cfg(not(windows))]
    { let _ = filter; Err("native file dialog is not implemented on this platform".into()) }
}

/// Select multiple files with a bounded result count.
pub fn open_files_dialog(owner: usize, filter: &str, max_files: usize) -> Result<Option<Vec<std::path::PathBuf>>, String> {
    #[cfg(windows)]
    { windows::open_files_dialog(owner, filter, max_files) }
    #[cfg(not(windows))]
    { let _ = (owner, filter, max_files); Err("native file dialog is not implemented on this platform".into()) }
}

/// Launch a detached command line using the native process API.
pub fn run_command_detached(command_line: &str) -> Result<(), String> {
    #[cfg(windows)]
    { windows::run_command_detached(command_line) }
    #[cfg(not(windows))]
    { let _ = command_line; Err("detached commands are not implemented on this platform".into()) }
}

/// Current process memory sample.
pub fn sample_self() -> Option<crate::platform::ProcMem> {
    #[cfg(windows)]
    { windows::sample_self() }
    #[cfg(not(windows))]
    { None }
}

/// Trim this process' working set, returning (released, failed) process counts.
pub fn release_working_sets() -> (u32, u32) {
    #[cfg(windows)]
    { windows::release_working_sets() }
    #[cfg(not(windows))]
    { (0, 1) }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProcMem {
    pub ws: u64,
    pub priv_bytes: u64,
}

/// Read the primary monitor's usable work area in physical pixels.
pub fn primary_work_area() -> Option<(i32, i32, i32, i32)> {
    #[cfg(windows)]
    { windows::primary_work_area() }
    #[cfg(not(windows))]
    { None }
}

/// Validate an external URL before passing it to the OS launcher.
/// Only `https://`, `http://`, and `mailto:` are allowed to prevent local
/// command execution or arbitrary file launches.
pub fn validate_external_url(url: &str) -> Result<&str, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("invalid external URL: length must be 1..=2048".into());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("invalid external URL: control characters are not allowed".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:") {
        Ok(trimmed)
    } else {
        Err("invalid external URL: only http://, https://, and mailto: schemes are allowed".into())
    }
}

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub use windows::{
    clipboard_get, clipboard_set, cursor_in_client, file_dialog_owner, message_box, open_external,
    open_folder, pick_files, reduced_motion, save_file,
};

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::{
    clipboard_get, clipboard_set, cursor_in_client, file_dialog_owner, message_box, open_external,
    open_folder, pick_files, reduced_motion, save_file,
};

#[cfg(all(unix, not(target_os = "macos")))]
mod linux;
#[cfg(all(unix, not(target_os = "macos")))]
pub use linux::{
    clipboard_get, clipboard_set, cursor_in_client, file_dialog_owner, message_box, open_external,
    open_folder, pick_files, reduced_motion, save_file,
};

/// Show a file or directory in the platform's file manager, selected where the manager can.
/// Relative paths are resolved against the current directory before the OS sees them.
pub fn reveal_in_file_manager(path: &std::path::Path) -> Result<(), String> {
    if path.as_os_str().is_empty() {
        return Err("cannot reveal an empty path".into());
    }
    let absolute = std::path::absolute(path).map_err(|error| format!("{}: {error}", path.display()))?;
    platform_reveal(&absolute)
}

#[cfg(target_os = "windows")]
use windows::reveal_in_file_manager as platform_reveal;
#[cfg(target_os = "macos")]
use macos::reveal_in_file_manager as platform_reveal;
#[cfg(all(unix, not(target_os = "macos")))]
use linux::reveal_in_file_manager as platform_reveal;
#[cfg(not(any(windows, unix)))]
fn platform_reveal(_: &std::path::Path) -> Result<(), String> {
    Err("the file manager is not implemented on this platform".into())
}

#[cfg(not(any(target_os = "windows", unix)))]
pub fn clipboard_get() -> Result<String, String> {
    Err("clipboard is not implemented on this platform".into())
}
#[cfg(not(any(target_os = "windows", unix)))]
pub fn clipboard_set(_: &str) -> Result<(), String> {
    Err("clipboard is not implemented on this platform".into())
}
#[cfg(not(any(target_os = "windows", unix)))]
pub fn cursor_in_client(_: &winit::window::Window) -> Result<[f32; 2], String> {
    Err("native drag coordinates are not implemented on this platform".into())
}
#[cfg(not(any(target_os = "windows", unix)))]
pub fn reduced_motion() -> Result<bool, String> {
    Err("system motion preference is not implemented on this platform".into())
}
#[cfg(not(any(target_os = "windows", unix)))]
pub fn file_dialog_owner(_: &winit::window::Window) -> Result<usize, String> {
    Err("native file picking is not implemented on this platform".into())
}
#[cfg(not(any(target_os = "windows", unix)))]
pub fn pick_files(_: &crate::input::file_picker::PickerOptions) -> Result<Option<Vec<std::path::PathBuf>>, String> {
    Err("native file picking is not implemented on this platform".into())
}
#[cfg(not(any(target_os = "windows", unix)))]
pub fn save_file(_: &SaveFileOptions) -> Result<Option<std::path::PathBuf>, String> {
    Err("native save dialog is not implemented on this platform".into())
}
#[cfg(not(any(target_os = "windows", unix)))]
pub fn open_folder(_: &OpenFolderOptions) -> Result<Option<std::path::PathBuf>, String> {
    Err("native folder dialog is not implemented on this platform".into())
}
#[cfg(not(any(target_os = "windows", unix)))]
pub fn message_box(_: &MessageBoxOptions) -> Result<MessageBoxOutcome, String> {
    Err("native message box is not implemented on this platform".into())
}
#[cfg(not(any(target_os = "windows", unix)))]
pub fn open_external(_: &str) -> Result<(), String> {
    Err("opening external URLs is not implemented on this platform".into())
}

#[cfg(test)]
mod reveal_tests {
    use super::reveal_in_file_manager;

    #[test]
    fn reveal_refuses_an_empty_path_before_touching_the_file_manager() {
        assert_eq!(reveal_in_file_manager(std::path::Path::new("")), Err("cannot reveal an empty path".into()));
    }
}

#[cfg(test)]
mod url_tests {
    use super::validate_external_url;

    #[test]
    fn external_url_validation_allows_safe_schemes_and_rejects_others() {
        assert_eq!(validate_external_url("https://example.com/docs").unwrap(), "https://example.com/docs");
        assert_eq!(validate_external_url("http://localhost:8080").unwrap(), "http://localhost:8080");
        assert_eq!(validate_external_url("mailto:support@example.com").unwrap(), "mailto:support@example.com");

        for bad in [
            "",
            "file:///C:/Windows/System32/calc.exe",
            "javascript:alert(1)",
            "cmd.exe /c dir",
            "https://example.com/\nheader",
            "https://example.com/\x00",
        ] {
            assert!(validate_external_url(bad).is_err(), "must reject unsafe URL: {bad:?}");
        }
    }
}
