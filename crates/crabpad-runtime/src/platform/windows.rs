use windows_sys::Win32::System::DataExchange::{OpenClipboard, CloseClipboard, GetClipboardData, SetClipboardData, EmptyClipboard};
use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GlobalSize, GMEM_MOVEABLE};
use windows_sys::Win32::Foundation::GlobalFree;

const CF_UNICODETEXT: u32 = 13;

#[repr(C)]
struct Point { x: i32, y: i32 }

#[repr(C)]
#[cfg_attr(target_arch = "x86", repr(packed(1)))]
struct OpenFileName {
    size: u32,
    owner: *mut core::ffi::c_void,
    instance: *mut core::ffi::c_void,
    filter: *const u16,
    custom_filter: *mut u16,
    max_custom_filter: u32,
    filter_index: u32,
    file: *mut u16,
    max_file: u32,
    file_title: *mut u16,
    max_file_title: u32,
    initial_directory: *const u16,
    title: *const u16,
    flags: u32,
    file_offset: u16,
    extension_offset: u16,
    default_extension: *const u16,
    custom_data: isize,
    hook: Option<unsafe extern "system" fn(*mut core::ffi::c_void, u32, usize, isize) -> usize>,
    template: *const u16,
    reserved: *mut core::ffi::c_void,
    reserved_value: u32,
    extended_flags: u32,
}

#[link(name = "comdlg32")]
unsafe extern "system" {
    fn GetOpenFileNameW(options: *mut OpenFileName) -> i32;
    fn GetSaveFileNameW(options: *mut OpenFileName) -> i32;
    fn CommDlgExtendedError() -> u32;
}

#[repr(C)]
struct BrowseInfoW {
    owner: *mut core::ffi::c_void,
    pidl_root: *const core::ffi::c_void,
    display_name: *mut u16,
    title: *const u16,
    flags: u32,
    callback: Option<unsafe extern "system" fn(*mut core::ffi::c_void, u32, isize, isize) -> i32>,
    lparam: isize,
    image: i32,
}

#[link(name = "shell32")]
unsafe extern "system" {
    fn SHBrowseForFolderW(info: *mut BrowseInfoW) -> *mut core::ffi::c_void;
    fn SHGetPathFromIDListW(pidl: *const core::ffi::c_void, path: *mut u16) -> i32;
    fn ShellExecuteW(
        hwnd: *mut core::ffi::c_void,
        operation: *const u16,
        file: *const u16,
        parameters: *const u16,
        directory: *const u16,
        show_cmd: i32,
    ) -> isize;
}

#[link(name = "ole32")]
unsafe extern "system" {
    fn CoTaskMemFree(ptr: *mut core::ffi::c_void);
}

pub fn file_dialog_owner(window: &winit::window::Window) -> Result<usize, String> {
    use winit::raw_window_handle::{HasWindowHandle, RawWindowHandle};
    let RawWindowHandle::Win32(handle) = window.window_handle().map_err(|error| error.to_string())?.as_raw()
        else { return Err("native file dialog requires a Win32 window".into()); };
    Ok(handle.hwnd.get() as usize)
}

pub fn pick_files(options: &crate::input::file_picker::PickerOptions) -> Result<Option<Vec<std::path::PathBuf>>, String> {
    if options.owner == 0 || options.patterns.is_empty() { return Err("native file dialog has no owner or filter".into()); }
    let filter = format!("Accepted files\0{}\0\0", options.patterns.join(";"));
    let filter: Vec<u16> = filter.encode_utf16().collect();
    let title: Vec<u16> = "Choose files\0".encode_utf16().collect();
    let mut buffer = vec![0u16; 32 * 1024];
    let mut dialog: OpenFileName = unsafe { core::mem::zeroed() };
    dialog.size = core::mem::size_of::<OpenFileName>() as u32;
    dialog.owner = options.owner as *mut core::ffi::c_void;
    dialog.filter = filter.as_ptr();
    dialog.filter_index = 1;
    dialog.file = buffer.as_mut_ptr();
    dialog.max_file = buffer.len() as u32;
    dialog.title = title.as_ptr();
    // Explorer, existing file/path, no cwd change/recent-list writes, no shortcut
    // dereference. Disk admission below still rejects links and oversized files.
    dialog.flags = 0x0008_0000 | 0x0000_1000 | 0x0000_0800 | 0x0000_0008 | 0x0000_0004
        | 0x0200_0000 | 0x0010_0000 | if options.multiple { 0x0000_0200 } else { 0 };
    if unsafe { GetOpenFileNameW(&mut dialog) } == 0 {
        let error = unsafe { CommDlgExtendedError() };
        return if error == 0 { Ok(None) } else { Err(format!("Windows file dialog failed: 0x{error:04x}")) };
    }
    crate::input::file_picker::PickerOptions::decode_selection(&buffer, options.multiple).map(Some)
}

fn to_wide_null(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn save_file(options: &super::SaveFileOptions) -> Result<Option<std::path::PathBuf>, String> {
    let filter_str = if options.extensions.is_empty() {
        "All files (*.*)\0*.*\0\0".to_string()
    } else {
        let patterns: Vec<String> = options
            .extensions
            .iter()
            .map(|ext| format!("*.{}", ext.trim_start_matches('.')))
            .collect();
        let joined = patterns.join(";");
        format!("Supported files ({joined})\0{joined}\0All files (*.*)\0*.*\0\0")
    };
    let filter: Vec<u16> = filter_str.encode_utf16().collect();
    let title = to_wide_null(options.title.as_deref().unwrap_or("Save file"));
    let default_ext = options
        .extensions
        .first()
        .map(|ext| to_wide_null(ext.trim_start_matches('.')));
    let mut buffer = vec![0u16; 4096];
    if let Some(name) = options.default_name.as_deref() {
        let encoded: Vec<u16> = name.encode_utf16().collect();
        let len = encoded.len().min(buffer.len() - 1);
        buffer[..len].copy_from_slice(&encoded[..len]);
    }
    let mut dialog: OpenFileName = unsafe { core::mem::zeroed() };
    dialog.size = core::mem::size_of::<OpenFileName>() as u32;
    dialog.owner = options.owner as *mut core::ffi::c_void;
    dialog.filter = filter.as_ptr();
    dialog.filter_index = 1;
    dialog.file = buffer.as_mut_ptr();
    dialog.max_file = buffer.len() as u32;
    dialog.title = title.as_ptr();
    if let Some(ext) = &default_ext {
        dialog.default_extension = ext.as_ptr();
    }
    // OFN_EXPLORER | OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR | OFN_HIDEREADONLY
    dialog.flags = 0x0008_0000 | 0x0000_0002 | 0x0000_0800 | 0x0000_0008 | 0x0000_0004;
    if unsafe { GetSaveFileNameW(&mut dialog) } == 0 {
        let error = unsafe { CommDlgExtendedError() };
        return if error == 0 {
            Ok(None)
        } else {
            Err(format!("Windows save dialog failed: 0x{error:04x}"))
        };
    }
    let len = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
    if len == 0 {
        return Ok(None);
    }
    Ok(Some(std::path::PathBuf::from(String::from_utf16_lossy(&buffer[..len]))))
}

pub fn open_folder(options: &super::OpenFolderOptions) -> Result<Option<std::path::PathBuf>, String> {
    let title = to_wide_null(options.title.as_deref().unwrap_or("Select folder"));
    let mut display = vec![0u16; 260];
    let mut info = BrowseInfoW {
        owner: options.owner as *mut core::ffi::c_void,
        pidl_root: std::ptr::null(),
        display_name: display.as_mut_ptr(),
        title: title.as_ptr(),
        // BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE
        flags: 0x0000_0001 | 0x0000_0040,
        callback: None,
        lparam: 0,
        image: 0,
    };
    let pidl = unsafe { SHBrowseForFolderW(&mut info) };
    if pidl.is_null() {
        return Ok(None);
    }
    let mut path_buf = vec![0u16; 4096];
    let ok = unsafe { SHGetPathFromIDListW(pidl, path_buf.as_mut_ptr()) };
    unsafe { CoTaskMemFree(pidl) };
    if ok == 0 {
        return Err("Windows folder dialog could not resolve selected path".into());
    }
    let len = path_buf.iter().position(|&c| c == 0).unwrap_or(path_buf.len());
    Ok(Some(std::path::PathBuf::from(String::from_utf16_lossy(&path_buf[..len]))))
}

pub fn message_box(options: &super::MessageBoxOptions) -> Result<super::MessageBoxOutcome, String> {
    let title = to_wide_null(&options.title);
    let message = to_wide_null(&options.message);
    let buttons = match options.buttons {
        super::MessageBoxButtons::Ok => 0x0000_0000u32,
        super::MessageBoxButtons::OkCancel => 0x0000_0001u32,
        super::MessageBoxButtons::YesNo => 0x0000_0004u32,
    };
    let icon = match options.kind {
        super::MessageBoxKind::Info => 0x0000_0040u32,
        super::MessageBoxKind::Warning => 0x0000_0030u32,
        super::MessageBoxKind::Error => 0x0000_0010u32,
    };
    let code = unsafe {
        MessageBoxW(
            options.owner as *mut core::ffi::c_void,
            message.as_ptr(),
            title.as_ptr(),
            buttons | icon,
        )
    };
    match code {
        1 => Ok(super::MessageBoxOutcome::Ok),
        2 => Ok(super::MessageBoxOutcome::Cancel),
        6 => Ok(super::MessageBoxOutcome::Yes),
        7 => Ok(super::MessageBoxOutcome::No),
        0 => Err(format!("Windows MessageBoxW failed: {}", std::io::Error::last_os_error())),
        _ => Ok(super::MessageBoxOutcome::Cancel),
    }
}

pub fn open_external(url: &str) -> Result<(), String> {
    let safe = super::validate_external_url(url)?;
    let verb = to_wide_null("open");
    let target = to_wide_null(safe);
    // SW_SHOWNORMAL = 1; ShellExecuteW returns > 32 on success.
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    if result <= 32 {
        return Err(format!("Windows ShellExecuteW failed with code {result}"));
    }
    Ok(())
}

/// Select a file in Explorer. Explorer selects a directory argument instead of opening it, so
/// files always go through the `/select,` form.
pub fn reveal_in_file_manager(path: &std::path::Path) -> Result<(), String> {
    let exe = to_wide_null("explorer.exe");
    let params = to_wide_null(&format!("/select,{}", path.display()));
    let result = unsafe {
        ShellExecuteW(std::ptr::null_mut(), std::ptr::null(), exe.as_ptr(), params.as_ptr(), std::ptr::null(), 1)
    };
    if result <= 32 {
        return Err(format!("Windows ShellExecuteW failed with code {result}"));
    }
    Ok(())
}

#[cfg(test)]
mod dialog_tests {
    use super::{ensure_single_link, OpenFileName};

    #[test]
    fn shared_file_guard_rejects_hard_linked_targets() {
        let temp = std::path::PathBuf::from(std::env::var_os("CRABPAD_TEST_TMP").expect("selected test temp root"));
        let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let root = temp.join(format!("sdk-hardlinks-{}-{nonce}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("target.txt");
        std::fs::write(&path, b"shared payload").unwrap();
        let file = std::fs::File::open(&path).unwrap();
        ensure_single_link(&file).unwrap();
        drop(file);
        std::fs::hard_link(&path, root.join("alias.txt")).unwrap();
        let file = std::fs::File::open(&path).unwrap();
        assert!(ensure_single_link(&file).unwrap_err().contains("硬链接"));
        drop(file);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn common_dialog_layout_matches_the_windows_abi() {
        #[cfg(target_pointer_width = "64")]
        {
            assert_eq!(core::mem::size_of::<OpenFileName>(), 152);
            assert_eq!(core::mem::offset_of!(OpenFileName, owner), 8);
            assert_eq!(core::mem::offset_of!(OpenFileName, file), 48);
            assert_eq!(core::mem::offset_of!(OpenFileName, flags), 96);
            assert_eq!(core::mem::offset_of!(OpenFileName, hook), 120);
            assert_eq!(core::mem::offset_of!(OpenFileName, extended_flags), 148);
            assert_eq!(core::mem::size_of::<super::BrowseInfoW>(), 64);
            assert_eq!(core::mem::offset_of!(super::BrowseInfoW, flags), 32);
        }
        #[cfg(target_pointer_width = "32")]
        {
            assert_eq!(core::mem::size_of::<OpenFileName>(), 88);
            assert_eq!(core::mem::offset_of!(OpenFileName, flags), 52);
        }
    }
}

#[link(name="user32")]
unsafe extern "system" {
    fn SystemParametersInfoW(action:u32,param:u32,value:*mut core::ffi::c_void,flags:u32) -> i32;
    fn GetCursorPos(point: *mut Point) -> i32;
    fn ScreenToClient(window: windows_sys::Win32::Foundation::HWND, point: *mut Point) -> i32;
    fn MessageBoxW(
        hwnd: *mut core::ffi::c_void,
        text: *const u16,
        caption: *const u16,
        flags: u32,
    ) -> i32;
}

pub fn cursor_in_client(window: &winit::window::Window) -> Result<[f32; 2], String> {
    use winit::raw_window_handle::{HasWindowHandle, RawWindowHandle};
    let RawWindowHandle::Win32(handle) = window.window_handle().map_err(|error| error.to_string())?.as_raw()
        else { return Err("native drag coordinates require a Win32 window".into()); };
    let mut point = Point { x: 0, y: 0 };
    if unsafe { GetCursorPos(&mut point) } == 0 || unsafe { ScreenToClient(handle.hwnd.get() as _, &mut point) } == 0 {
        return Err(format!("cannot read native file drag coordinates: {}", std::io::Error::last_os_error()));
    }
    Ok([point.x as f32, point.y as f32])
}

pub fn ensure_single_link(file: &std::fs::File) -> Result<(), String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle};
    let mut info = unsafe { core::mem::zeroed::<BY_HANDLE_FILE_INFORMATION>() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(format!("无法确认文件硬链接数：{}", std::io::Error::last_os_error()));
    }
    if info.nNumberOfLinks != 1 {
        return Err(format!("文件存在 {} 个硬链接，无法安全替换", info.nNumberOfLinks));
    }
    Ok(())
}

pub fn file_identity(file: &std::fs::File) -> Result<String, String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle};
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { core::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(format!("无法读取日志文件身份：{}", std::io::Error::last_os_error()));
    }
    Ok(format!("{}:{}:{}", info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow))
}

pub fn open_file_dialog(filter: Option<&str>) -> Result<Option<std::path::PathBuf>, String> {
    use std::os::windows::ffi::OsStringExt;
    let mut buffer = vec![0u16; 32 * 1024];
    let filter = filter.map(to_wide_null);
    let mut dialog: OpenFileName = unsafe { core::mem::zeroed() };
    dialog.size = core::mem::size_of::<OpenFileName>() as u32;
    dialog.file = buffer.as_mut_ptr();
    dialog.max_file = buffer.len() as u32;
    dialog.filter = filter.as_ref().map_or(core::ptr::null(), |filter| filter.as_ptr());
    dialog.flags = 0x0000_0800 | 0x0000_0008;
    if unsafe { GetOpenFileNameW(&mut dialog) } == 0 {
        let code = unsafe { CommDlgExtendedError() };
        return if code == 0 { Ok(None) } else { Err(format!("文件对话框失败（0x{code:04x}）")) };
    }
    let len = buffer.iter().position(|value| *value == 0).unwrap_or(0);
    if len == 0 { return Err("文件对话框未返回文件名".into()); }
    Ok(Some(std::path::PathBuf::from(std::ffi::OsString::from_wide(&buffer[..len]))))
}

pub fn open_files_dialog(owner: usize, filter: &str, max_files: usize) -> Result<Option<Vec<std::path::PathBuf>>, String> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::UI::Controls::Dialogs::{OFN_ALLOWMULTISELECT, OFN_EXPLORER, OFN_FILEMUSTEXIST, OFN_NOCHANGEDIR, OFN_PATHMUSTEXIST};
    if max_files == 0 { return Err("文件选择数量上限必须大于零".into()); }
    let mut buffer = vec![0u16; 32 * 1024];
    let filter = to_wide_null(filter);
    let mut dialog: OpenFileName = unsafe { core::mem::zeroed() };
    dialog.size = core::mem::size_of::<OpenFileName>() as u32;
    dialog.owner = owner as *mut core::ffi::c_void;
    dialog.filter = filter.as_ptr();
    dialog.filter_index = 1;
    dialog.file = buffer.as_mut_ptr();
    dialog.max_file = buffer.len() as u32;
    dialog.flags = OFN_ALLOWMULTISELECT | OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_NOCHANGEDIR | OFN_PATHMUSTEXIST;
    if unsafe { GetOpenFileNameW(&mut dialog) } == 0 {
        let code = unsafe { CommDlgExtendedError() };
        return if code == 0 { Ok(None) } else { Err(format!("日志选择失败（0x{code:04x}）")) };
    }
    let fields = buffer.split(|value| *value == 0).take_while(|field| !field.is_empty())
        .map(std::ffi::OsString::from_wide).collect::<Vec<_>>();
    if fields.is_empty() { return Err("日志选择未返回文件名".into()); }
    if fields.len() == 1 { return Ok(Some(vec![fields[0].clone().into()])); }
    if fields.len() - 1 > max_files { return Err(format!("一次最多选择 {max_files} 个日志文件")); }
    let directory = std::path::PathBuf::from(&fields[0]);
    Ok(Some(fields[1..].iter().map(|name| directory.join(name)).collect()))
}

pub fn primary_work_area() -> Option<(i32, i32, i32, i32)> {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{SPI_GETWORKAREA, SystemParametersInfoW};
    let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
    let ok = unsafe { SystemParametersInfoW(SPI_GETWORKAREA, 0, &mut rect as *mut RECT as *mut _, 0) };
    (ok == 1 && rect.right > rect.left && rect.bottom > rect.top)
        .then_some((rect.left, rect.top, rect.right, rect.bottom))
}

pub fn run_command_detached(command_line: &str) -> Result<(), String> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{DETACHED_PROCESS, PROCESS_INFORMATION, STARTUPINFOW};
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateProcessW(application: *const u16, command: *mut u16, process_attributes: *const core::ffi::c_void,
            thread_attributes: *const core::ffi::c_void, inherit_handles: i32, flags: u32,
            environment: *const core::ffi::c_void, directory: *const u16, startup: *const STARTUPINFOW,
            information: *mut PROCESS_INFORMATION) -> i32;
        fn GetLastError() -> u32;
    }
    if command_line.trim().is_empty() { return Err("runCommand command 不能为空".into()); }
    let mut command: Vec<u16> = command_line.encode_utf16().chain(std::iter::once(0)).collect();
    let mut startup: STARTUPINFOW = unsafe { core::mem::zeroed() };
    startup.cb = core::mem::size_of::<STARTUPINFOW>() as u32;
    let mut info: PROCESS_INFORMATION = unsafe { core::mem::zeroed() };
    let ok = unsafe { CreateProcessW(core::ptr::null(), command.as_mut_ptr(), core::ptr::null(), core::ptr::null(),
        0, DETACHED_PROCESS, core::ptr::null(), core::ptr::null(), &startup, &mut info) };
    if ok == 0 { return Err(format!("无法启动命令（错误码 {}）", unsafe { GetLastError() })); }
    unsafe { CloseHandle(info.hProcess); CloseHandle(info.hThread); }
    Ok(())
}

pub fn sample_self() -> Option<crate::platform::ProcMem> {
    use windows_sys::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX};
    use windows_sys::Win32::System::Threading::GetCurrentProcess;
    unsafe {
        let mut counters: PROCESS_MEMORY_COUNTERS_EX = core::mem::zeroed();
        counters.cb = core::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
        let ok = GetProcessMemoryInfo(GetCurrentProcess(), &mut counters as *mut _ as *mut _, counters.cb);
        (ok != 0).then_some(crate::platform::ProcMem { ws: counters.WorkingSetSize as u64, priv_bytes: counters.PrivateUsage as u64 })
    }
}

pub fn release_working_sets() -> (u32, u32) {
    use windows_sys::Win32::System::ProcessStatus::EmptyWorkingSet;
    use windows_sys::Win32::System::Threading::GetCurrentProcess;
    if unsafe { EmptyWorkingSet(GetCurrentProcess()) } != 0 { (1, 0) } else { (0, 1) }
}

pub fn reduced_motion() -> Result<bool,String> {
    let mut enabled=0i32;
    // Read-only system preference; user32 is already required by the winit host.
    if unsafe { SystemParametersInfoW(0x1042,0,(&mut enabled as *mut i32).cast(),0) } == 0 {
        return Err(format!("cannot read Windows client-area animation preference: {}",std::io::Error::last_os_error()));
    }
    Ok(enabled==0)
}

struct Clipboard;
impl Clipboard {
    fn open() -> Result<Self, String> {
        if unsafe { OpenClipboard(std::ptr::null_mut()) } == 0 { Err("clipboard is busy".into()) } else { Ok(Self) }
    }
}
impl Drop for Clipboard { fn drop(&mut self) { unsafe { CloseClipboard(); } } }

pub fn clipboard_get() -> Result<String, String> {
    let _guard = Clipboard::open()?;
    unsafe {
        let handle = GetClipboardData(CF_UNICODETEXT);
        if handle.is_null() { return Err("clipboard contains no Unicode text".into()); }
        let bytes = GlobalSize(handle);
        if bytes > 32 * 1024 * 1024 || bytes % 2 != 0 { return Err("clipboard text exceeds limit or has invalid size".into()); }
        let data = GlobalLock(handle) as *const u16;
        if data.is_null() { return Err("clipboard text cannot be locked".into()); }
        let slice = std::slice::from_raw_parts(data, bytes / 2);
        let result = slice.iter().position(|&c| c == 0).map(|length| String::from_utf16_lossy(&slice[..length]))
            .ok_or_else(|| "clipboard text is not terminated".to_string());
        GlobalUnlock(handle);
        result
    }
}

pub fn clipboard_set(text: &str) -> Result<(), String> {
    let mut wide = text.encode_utf16().collect::<Vec<_>>();
    if wide.len() > 16 * 1024 * 1024 { return Err("clipboard text exceeds 32 MiB".into()); }
    wide.push(0);
    let _guard = Clipboard::open()?;
    unsafe {
        let handle = GlobalAlloc(GMEM_MOVEABLE, wide.len() * 2);
        if handle.is_null() { return Err("clipboard allocation failed".into()); }
        let data = GlobalLock(handle) as *mut u16;
        if data.is_null() { GlobalFree(handle); return Err("clipboard memory lock failed".into()); }
        std::ptr::copy_nonoverlapping(wide.as_ptr(), data, wide.len());
        GlobalUnlock(handle);
        if EmptyClipboard() == 0 || SetClipboardData(CF_UNICODETEXT, handle).is_null() {
            GlobalFree(handle);
            return Err("clipboard ownership transfer failed".into());
        }
    }
    Ok(())
}
