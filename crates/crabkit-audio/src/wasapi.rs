//! Windows WASAPI shared-mode implementation.
//!
//! `windows-sys` does not project the WASAPI COM interfaces, so the few vtables used here are
//! declared with the slot order of the Windows SDK headers `mmdeviceapi.h` / `audioclient.h`
//! (IUnknown occupies slots 0-2). Every interface pointer lives in [`ComPtr`], which calls
//! `Release` when dropped, so error paths cannot leak an endpoint or a client.
#![allow(unsafe_op_in_unsafe_fn)]

use std::ffi::c_void;
use std::marker::PhantomData;
use std::ptr;

use windows_sys::Win32::Media::Audio::WAVEFORMATEX;
use windows_sys::Win32::System::Com::{
    CLSCTX_ALL, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
};

use crate::error::{AudioError, Result};
use crate::{AudioRole, PcmFormat};

type HRESULT = i32;

/* ---------- COM constants (Windows ABI: mmdeviceapi.h / audioclient.h) ---------- */

const fn guid(d1: u32, d2: u16, d3: u16, d4: [u8; 8]) -> windows_sys::core::GUID {
    windows_sys::core::GUID { data1: d1, data2: d2, data3: d3, data4: d4 }
}

const CLSID_MMDEVICE_ENUMERATOR: windows_sys::core::GUID =
    guid(0xBCDE0395, 0xE52F, 0x467C, [0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E]);
const IID_IMMDEVICE_ENUMERATOR: windows_sys::core::GUID =
    guid(0xA95664D2, 0x9614, 0x4F35, [0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6]);
const IID_IAUDIO_CLIENT: windows_sys::core::GUID =
    guid(0x1CB9AD4C, 0xDBFA, 0x4C32, [0xB1, 0x78, 0xC2, 0xF5, 0x68, 0xA7, 0x03, 0xB2]);
const IID_IAUDIO_CAPTURE_CLIENT: windows_sys::core::GUID =
    guid(0xC8ADBD64, 0xE71E, 0x48A0, [0xA4, 0xDE, 0x18, 0x5C, 0x39, 0x5C, 0xD3, 0x17]);
const IID_IAUDIO_RENDER_CLIENT: windows_sys::core::GUID =
    guid(0xF294ACFC, 0x3146, 0x4483, [0xA7, 0xBF, 0xAD, 0xDC, 0xA7, 0xC2, 0x60, 0xE2]);

/// `AUDCLNT_SHAREMODE_SHARED`
const SHARE_MODE_SHARED: u32 = 0;
/// `AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM`: shared mode accepts any format, the engine converts.
const STREAM_FLAG_AUTO_CONVERT: u32 = 0x8000_0000;
/// `AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY`
const STREAM_FLAG_SRC_DEFAULT: u32 = 0x0800_0000;
/// `AUDCLNT_BUFFERFLAGS_SILENT`: the packet is silent; its bytes are undefined and count as zero.
const BUFFER_FLAG_SILENT: u32 = 0x2;
const DATA_FLOW_RENDER: u32 = 0;
const DATA_FLOW_CAPTURE: u32 = 1;
const ROLE_CONSOLE: u32 = 0;
const ROLE_COMMUNICATIONS: u32 = 2;
/// `WAVE_FORMAT_PCM`
const WAVE_FORMAT_PCM: u16 = 1;

/* ---------- vtable declarations (slot order = header method order; IUnknown is 0-2) ---------- */

/// `IMMDeviceEnumerator`: [3] EnumAudioEndpoints [4] GetDefaultAudioEndpoint
#[repr(C)]
struct ImmDeviceEnumeratorVtbl {
    _query_interface: usize,
    _add_ref: usize,
    _release: usize,
    _enum_audio_endpoints: usize,
    get_default_audio_endpoint:
        unsafe extern "system" fn(*mut c_void, u32, u32, *mut *mut c_void) -> HRESULT,
}

/// `IMMDevice`: [3] Activate
#[repr(C)]
struct ImmDeviceVtbl {
    _query_interface: usize,
    _add_ref: usize,
    _release: usize,
    activate: unsafe extern "system" fn(
        *mut c_void,
        *const windows_sys::core::GUID,
        u32,
        *mut c_void,
        *mut *mut c_void,
    ) -> HRESULT,
}

/// `IAudioClient`: [3] Initialize [4] GetBufferSize [5] GetStreamLatency [6] GetCurrentPadding
/// [7] IsFormatSupported [8] GetMixFormat [9] GetDevicePeriod [10] Start [11] Stop
/// [12] Reset [13] SetEventHandle [14] GetService
#[repr(C)]
struct AudioClientVtbl {
    _query_interface: usize,
    _add_ref: usize,
    _release: usize,
    initialize: unsafe extern "system" fn(
        *mut c_void,
        u32,
        u32,
        i64,
        i64,
        *const WAVEFORMATEX,
        *const windows_sys::core::GUID,
    ) -> HRESULT,
    get_buffer_size: unsafe extern "system" fn(*mut c_void, *mut u32) -> HRESULT,
    _get_stream_latency: usize,
    get_current_padding: unsafe extern "system" fn(*mut c_void, *mut u32) -> HRESULT,
    _is_format_supported: usize,
    _get_mix_format: usize,
    _get_device_period: usize,
    start: unsafe extern "system" fn(*mut c_void) -> HRESULT,
    stop: unsafe extern "system" fn(*mut c_void) -> HRESULT,
    reset: unsafe extern "system" fn(*mut c_void) -> HRESULT,
    _set_event_handle: usize,
    get_service: unsafe extern "system" fn(
        *mut c_void,
        *const windows_sys::core::GUID,
        *mut *mut c_void,
    ) -> HRESULT,
}

/// `IAudioCaptureClient`: [3] GetBuffer [4] ReleaseBuffer [5] GetNextPacketSize
#[repr(C)]
struct AudioCaptureClientVtbl {
    _query_interface: usize,
    _add_ref: usize,
    _release: usize,
    get_buffer: unsafe extern "system" fn(
        *mut c_void,
        *mut *mut u8,
        *mut u32,
        *mut u32,
        *mut i64,
        *mut i64,
    ) -> HRESULT,
    release_buffer: unsafe extern "system" fn(*mut c_void, u32) -> HRESULT,
    get_next_packet_size: unsafe extern "system" fn(*mut c_void, *mut u32) -> HRESULT,
}

/// `IAudioRenderClient`: [3] GetBuffer [4] ReleaseBuffer
#[repr(C)]
struct AudioRenderClientVtbl {
    _query_interface: usize,
    _add_ref: usize,
    _release: usize,
    get_buffer: unsafe extern "system" fn(*mut c_void, u32, *mut *mut u8) -> HRESULT,
    release_buffer: unsafe extern "system" fn(*mut c_void, u32, u32) -> HRESULT,
}

/// COM objects start with their vtable pointer.
#[inline]
unsafe fn vtbl<T>(obj: *mut c_void) -> *const T {
    *(obj as *const *const T)
}

fn hresult(hr: HRESULT, operation: &'static str) -> Result<()> {
    if hr < 0 { Err(AudioError::from_hresult(operation, hr)) } else { Ok(()) }
}

/* ---------- COM ownership ---------- */

/// An owned COM interface pointer; dropping it calls `IUnknown::Release` (slot 2).
struct ComPtr(*mut c_void);

impl ComPtr {
    const fn null() -> Self {
        Self(ptr::null_mut())
    }

    fn as_ptr(&self) -> *mut c_void {
        self.0
    }

    /// Out-parameter for a COM creation call. The pointer must still be empty.
    fn out(&mut self) -> *mut *mut c_void {
        debug_assert!(self.0.is_null());
        &mut self.0
    }
}

impl Drop for ComPtr {
    fn drop(&mut self) {
        if self.0.is_null() {
            return;
        }
        unsafe {
            type ReleaseFn = unsafe extern "system" fn(*mut c_void) -> u32;
            let table = *(self.0 as *const *const usize);
            let release: ReleaseFn = std::mem::transmute(*table.add(2));
            release(self.0);
        }
    }
}

/* ---------- COM apartment ---------- */

/// An initialized single-threaded COM apartment owned by the calling thread.
///
/// Drop calls `CoUninitialize`. Open and drive every stream on the same thread.
pub struct ComApartment {
    _thread_affine: PhantomData<*mut c_void>,
}

impl ComApartment {
    /// Initialize the calling thread's COM apartment (`COINIT_APARTMENTTHREADED`).
    pub fn initialize() -> Result<Self> {
        let hr = unsafe { CoInitializeEx(ptr::null(), COINIT_APARTMENTTHREADED as u32) };
        hresult(hr, "初始化 COM 失败")?;
        Ok(Self { _thread_affine: PhantomData })
    }
}

impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

/* ---------- shared stream core ---------- */

fn role_value(role: AudioRole) -> u32 {
    match role {
        AudioRole::Console => ROLE_CONSOLE,
        AudioRole::Communications => ROLE_COMMUNICATIONS,
    }
}

/// Fields are dropped in declaration order, so the service interface is released before the
/// audio client that handed it out.
struct StreamCore {
    service: ComPtr,
    client: ComPtr,
    format: PcmFormat,
}

impl StreamCore {
    /// Open the default endpoint for `flow` and activate a shared-mode audio client in
    /// `format`, requesting `buffer_ms` of engine buffering and the `service_iid` interface.
    unsafe fn open(
        flow: u32,
        role: AudioRole,
        format: PcmFormat,
        buffer_ms: u32,
        service_iid: &windows_sys::core::GUID,
    ) -> Result<Self> {
        format.validate()?;
        if buffer_ms == 0 {
            return Err(AudioError::message("音频缓冲时长必须大于 0"));
        }
        let mut enumerator = ComPtr::null();
        hresult(
            CoCreateInstance(
                &CLSID_MMDEVICE_ENUMERATOR,
                ptr::null_mut(),
                CLSCTX_ALL,
                &IID_IMMDEVICE_ENUMERATOR,
                enumerator.out(),
            ),
            "创建设备枚举器失败",
        )?;
        let vt_enum = vtbl::<ImmDeviceEnumeratorVtbl>(enumerator.as_ptr());
        let mut device = ComPtr::null();
        hresult(
            ((*vt_enum).get_default_audio_endpoint)(
                enumerator.as_ptr(),
                flow,
                role_value(role),
                device.out(),
            ),
            if flow == DATA_FLOW_CAPTURE { "未找到默认录音设备" } else { "未找到默认播放设备" },
        )?;
        let vt_dev = vtbl::<ImmDeviceVtbl>(device.as_ptr());
        let mut client = ComPtr::null();
        hresult(
            ((*vt_dev).activate)(
                device.as_ptr(),
                &IID_IAUDIO_CLIENT,
                CLSCTX_ALL,
                ptr::null_mut(),
                client.out(),
            ),
            "激活音频客户端失败",
        )?;
        let vt_client = vtbl::<AudioClientVtbl>(client.as_ptr());
        let wave = WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_PCM,
            nChannels: format.channels,
            nSamplesPerSec: format.sample_rate,
            nAvgBytesPerSec: format.average_bytes_per_second(),
            nBlockAlign: format.block_align(),
            wBitsPerSample: PcmFormat::BYTES_PER_SAMPLE * 8,
            cbSize: 0,
        };
        hresult(
            ((*vt_client).initialize)(
                client.as_ptr(),
                SHARE_MODE_SHARED,
                STREAM_FLAG_AUTO_CONVERT | STREAM_FLAG_SRC_DEFAULT,
                i64::from(buffer_ms) * 10_000,
                0,
                &wave,
                ptr::null(),
            ),
            "音频格式初始化失败",
        )?;
        let mut service = ComPtr::null();
        hresult(
            ((*vt_client).get_service)(client.as_ptr(), service_iid, service.out()),
            "获取音频服务失败",
        )?;
        Ok(Self { service, client, format })
    }

    unsafe fn start(&self) -> Result<()> {
        let vt_client = vtbl::<AudioClientVtbl>(self.client.as_ptr());
        hresult(((*vt_client).start)(self.client.as_ptr()), "启动音频流失败")
    }

    unsafe fn stop(&self) -> Result<()> {
        let vt_client = vtbl::<AudioClientVtbl>(self.client.as_ptr());
        hresult(((*vt_client).stop)(self.client.as_ptr()), "停止音频流失败")
    }

    unsafe fn reset(&self) -> Result<()> {
        let vt_client = vtbl::<AudioClientVtbl>(self.client.as_ptr());
        hresult(((*vt_client).reset)(self.client.as_ptr()), "复位音频流失败")
    }

    unsafe fn padding(&self) -> Result<u32> {
        let vt_client = vtbl::<AudioClientVtbl>(self.client.as_ptr());
        let mut padding: u32 = 0;
        hresult(
            ((*vt_client).get_current_padding)(self.client.as_ptr(), &mut padding),
            "查询音频缓冲余量失败",
        )?;
        Ok(padding)
    }
}

/* ---------- capture ---------- */

/// A shared-mode capture stream opened on the default recording endpoint.
pub struct CaptureStream {
    core: StreamCore,
}

impl CaptureStream {
    /// Open the default capture endpoint for `role` in `format`. `buffer_ms` is the engine
    /// buffer length requested from the system (the engine converts to `format` as needed).
    pub fn open(role: AudioRole, format: PcmFormat, buffer_ms: u32) -> Result<Self> {
        let core = unsafe {
            StreamCore::open(DATA_FLOW_CAPTURE, role, format, buffer_ms, &IID_IAUDIO_CAPTURE_CLIENT)
        }?;
        Ok(Self { core })
    }

    /// Start delivering captured packets.
    pub fn start(&self) -> Result<()> {
        unsafe { self.core.start() }
    }

    /// Stop capturing. Packets already queued stay readable until the stream starts again.
    pub fn stop(&self) -> Result<()> {
        unsafe { self.core.stop() }
    }

    /// Dequeue the next packet, or `Ok(None)` when no packet is queued yet. The packet
    /// releases its device buffer when dropped.
    pub fn read_packet(&self) -> Result<Option<CapturePacket<'_>>> {
        unsafe {
            let service = self.core.service.as_ptr();
            let vt_capture = vtbl::<AudioCaptureClientVtbl>(service);
            let mut queued: u32 = 0;
            hresult(
                ((*vt_capture).get_next_packet_size)(service, &mut queued),
                "读取采集包大小失败",
            )?;
            if queued == 0 {
                return Ok(None);
            }
            let mut data: *mut u8 = ptr::null_mut();
            let mut frames: u32 = 0;
            let mut flags: u32 = 0;
            hresult(
                ((*vt_capture).get_buffer)(
                    service,
                    &mut data,
                    &mut frames,
                    &mut flags,
                    ptr::null_mut(),
                    ptr::null_mut(),
                ),
                "获取音频缓冲失败",
            )?;
            Ok(Some(CapturePacket { stream: self, data, frames, flags }))
        }
    }
}

/// One dequeued capture packet. Dropping it returns the buffer to the device.
pub struct CapturePacket<'a> {
    stream: &'a CaptureStream,
    data: *const u8,
    frames: u32,
    flags: u32,
}

impl CapturePacket<'_> {
    /// Frames in this packet (one frame carries a sample for every channel).
    pub fn frames(&self) -> u32 {
        self.frames
    }

    /// True when the device marked the whole packet as silence; its bytes are undefined.
    pub fn silent(&self) -> bool {
        self.flags & BUFFER_FLAG_SILENT != 0
    }

    /// Append the packet's interleaved PCM16 samples to `out`. Silent packets append
    /// `frames() * channels` zeros; an empty packet appends nothing.
    pub fn extend_samples(&self, out: &mut Vec<i16>) {
        let count = self.frames as usize * self.stream.core.format.channels as usize;
        if count == 0 {
            return;
        }
        if self.silent() || self.data.is_null() {
            out.extend(std::iter::repeat_n(0i16, count));
            return;
        }
        let bytes = unsafe {
            std::slice::from_raw_parts(self.data, count * usize::from(PcmFormat::BYTES_PER_SAMPLE))
        };
        out.extend(bytes.chunks_exact(2).map(|pair| i16::from_le_bytes([pair[0], pair[1]])));
    }
}

impl Drop for CapturePacket<'_> {
    fn drop(&mut self) {
        if self.frames == 0 {
            return;
        }
        unsafe {
            let service = self.stream.core.service.as_ptr();
            let vt_capture = vtbl::<AudioCaptureClientVtbl>(service);
            let _ = ((*vt_capture).release_buffer)(service, self.frames);
        }
    }
}

/* ---------- render ---------- */

/// A shared-mode render stream opened on the default playback endpoint.
pub struct RenderStream {
    core: StreamCore,
    buffer_frames: u32,
}

impl RenderStream {
    /// Open the default playback endpoint for `role` in `format`. `buffer_ms` is the engine
    /// buffer length requested from the system (the engine converts from `format` as needed).
    pub fn open(role: AudioRole, format: PcmFormat, buffer_ms: u32) -> Result<Self> {
        let core = unsafe {
            StreamCore::open(DATA_FLOW_RENDER, role, format, buffer_ms, &IID_IAUDIO_RENDER_CLIENT)
        }?;
        let vt_client = unsafe { vtbl::<AudioClientVtbl>(core.client.as_ptr()) };
        let mut buffer_frames: u32 = 0;
        hresult(
            unsafe { ((*vt_client).get_buffer_size)(core.client.as_ptr(), &mut buffer_frames) },
            "查询渲染缓冲长度失败",
        )?;
        Ok(Self { core, buffer_frames })
    }

    /// Start playing the buffered frames and accepting new ones.
    pub fn start(&self) -> Result<()> {
        unsafe { self.core.start() }
    }

    /// Stop playing. Frames already queued stay in the buffer until the stream starts again
    /// or is reset.
    pub fn stop(&self) -> Result<()> {
        unsafe { self.core.stop() }
    }

    /// Discard every frame still queued in the device buffer.
    pub fn reset(&self) -> Result<()> {
        unsafe { self.core.reset() }
    }

    /// Length of the device buffer in frames, fixed when the stream was opened.
    pub fn buffer_frames(&self) -> u32 {
        self.buffer_frames
    }

    /// Frames currently queued in the device buffer (not yet played).
    pub fn padding(&self) -> Result<u32> {
        unsafe { self.core.padding() }
    }

    /// Write as many whole interleaved PCM16 frames from `samples` as the device buffer can
    /// take right now. Returns the number of frames accepted (0 when the buffer is full); a
    /// trailing partial frame is ignored.
    pub fn write(&self, samples: &[i16]) -> Result<u32> {
        let channels = usize::from(self.core.format.channels);
        let available = self.buffer_frames.saturating_sub(self.padding()?) as usize;
        let frames = (samples.len() / channels).min(available);
        if frames == 0 {
            return Ok(0);
        }
        let service = self.core.service.as_ptr();
        let mut data: *mut u8 = ptr::null_mut();
        unsafe {
            let vt_render = vtbl::<AudioRenderClientVtbl>(service);
            hresult(
                ((*vt_render).get_buffer)(service, frames as u32, &mut data),
                "获取渲染缓冲失败",
            )?;
            if data.is_null() {
                return Err(AudioError::message("获取渲染缓冲失败：返回空缓冲"));
            }
            let byte_count = frames * channels * usize::from(PcmFormat::BYTES_PER_SAMPLE);
            std::ptr::copy_nonoverlapping(samples.as_ptr() as *const u8, data, byte_count);
            hresult(
                ((*vt_render).release_buffer)(service, frames as u32, 0),
                "提交渲染缓冲失败",
            )?;
        }
        Ok(frames as u32)
    }
}
