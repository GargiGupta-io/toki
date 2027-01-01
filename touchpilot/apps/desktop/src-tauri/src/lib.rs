use base64::{engine::general_purpose, Engine as _};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{
    menu::MenuBuilder, tray::TrayIconBuilder, Emitter, LogicalSize, Manager, PhysicalPosition,
    PhysicalSize, Position, Size, State,
};
use toki_capture::{
    capture_primary_display, capture_primary_display_metadata, ActiveWindowContext,
    CaptureMetadata, ScreenshotCapture,
};

mod macos_overlay;

static VOICE_SHORTCUT_HELD: AtomicBool = AtomicBool::new(false);
static OVERLAY_GUIDANCE_SURFACE: AtomicBool = AtomicBool::new(false);
/// How often the talk key is looked at.
///
/// This reads the current state of a modifier rather than watching for events,
/// so a press that begins and ends between two looks is invisible. That was
/// harmless while the only question was "is it being held"; it stopped being
/// harmless once a tap had to be noticed, because an ordinary tap is 60 to
/// 100 ms and 35 ms of blindness is a large fraction of it.
///
/// The call itself is a single cheap query, so looking more often costs
/// essentially nothing and makes the hold respond sooner too.
const NATIVE_VOICE_KEY_POLL_MS: u64 = 20;
const NATIVE_CURSOR_POLL_MS: u64 = 50;
const NATIVE_CLICK_POLL_MS: u64 = 25;

#[derive(Default)]
struct NativeClickMonitorState {
    armed: AtomicBool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TokiDebugExportCapture {
    format: String,
    image_base64: String,
    byte_length: usize,
    captured_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TokiDebugExportRequest {
    snapshot: serde_json::Value,
    history_entries: Vec<serde_json::Value>,
    capture: Option<TokiDebugExportCapture>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TokiDebugExportStatus {
    directory: String,
    snapshot_path: String,
    history_path: String,
    capture_path: Option<String>,
    snapshot_exists: bool,
    history_exists: bool,
    last_snapshot_modified_ms: Option<u128>,
}

#[derive(Default)]
struct VoiceCaptureStore {
    active_session: Option<VoiceCaptureSession>,
}

struct VoiceCaptureSession {
    id: String,
    started_at_ms: u128,
    sample_rate: u32,
    channels: u16,
    device_name: Option<String>,
    samples: Arc<Mutex<Vec<i16>>>,
    stop_sender: mpsc::Sender<()>,
    worker: Option<JoinHandle<()>>,
}

struct VoiceCaptureStreamInfo {
    sample_rate: u32,
    channels: u16,
    device_name: Option<String>,
}

fn stop_voice_capture_session(session: VoiceCaptureSession) {
    let VoiceCaptureSession {
        stop_sender,
        mut worker,
        ..
    } = session;

    let _ = stop_sender.send(());
    if let Some(worker) = worker.take() {
        let _ = worker.join();
    }
}

#[derive(Clone, Serialize)]
#[serde(tag = "type")]
enum OverlayCommandPayload {
    #[serde(rename = "open-permission-notch")]
    OpenPermissionNotch,
    #[serde(rename = "introduce-creature")]
    IntroduceCreature,
    #[serde(rename = "start-voice-listening")]
    StartVoiceListening { source: &'static str },
    #[serde(rename = "submit-voice-listening")]
    SubmitVoiceListening,
    #[serde(rename = "stop-voice-listening")]
    StopVoiceListening,
    #[serde(rename = "start-circle-select")]
    StartCircleSelect,
    #[serde(rename = "end-circle-select")]
    EndCircleSelect,
}

/// Told to the notch panel, which is the only window that can take a keystroke.
///
/// The overlay is transparent and click-through by design, so it cannot hold a
/// text field: focusing it would put a keyboard trap over the whole screen. The
/// panel under the notch is an ordinary window and already takes focus, so the
/// typing box lives there.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenTextCommandPayload {
    source: &'static str,
}

/// What holding the keys currently means.
///
/// Two things, on two chords, decided here so that neither can start the other.
///
/// They used to share one: holding the talk key began listening *and* armed a
/// circle at the same time. Both then wanted the same movement to mean
/// different things, and which one you got depended on whether the camera
/// happened to be running -- so on a machine with a working camera the trackpad
/// circle never armed at all. Holding the key, drawing a loop, and watching
/// nothing happen is exactly what that produced.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ShortcutMode {
    Idle,
    /// Right Option alone. Speak while it is held.
    Voice,
    /// Command with Right Option. Draw a loop around something.
    Circle,
}

/// The longest a press of the talk key can be and still be a tap.
///
/// Nothing anybody says fits in a quarter of a second, so a hold this short was
/// never speech -- it used to start a recording and submit it, and the empty
/// result was refused a moment later. That makes a tap free to mean something
/// else.
const TALK_TAP_MAX_MS: u128 = 250;

/// How long the second tap of a pair has to arrive, measured release to release.
///
/// Long enough to be comfortable, short enough that two deliberate separate
/// taps are not read as one gesture.
const TALK_DOUBLE_TAP_WINDOW_MS: u128 = 500;

/// What letting go of the talk key meant.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TalkRelease {
    /// Held long enough to be speech. Send what was said.
    Submit,
    /// Too short to be speech. Throw the recording away and remember the tap.
    Tap,
    /// The second tap of a pair. Throw this recording away too, and open the
    /// typing box.
    DoubleTap,
}

/// Whether a release was speech, a tap, or the second half of a double tap.
///
/// `since_previous_tap_ms` is the gap from the previous tap's release to this
/// one's, and is absent when there was no previous tap.
fn classify_talk_release(held_ms: u128, since_previous_tap_ms: Option<u128>) -> TalkRelease {
    if held_ms >= TALK_TAP_MAX_MS {
        return TalkRelease::Submit;
    }

    match since_previous_tap_ms {
        Some(gap) if gap <= TALK_DOUBLE_TAP_WINDOW_MS => TalkRelease::DoubleTap,
        _ => TalkRelease::Tap,
    }
}

/// The mode a moment from now, given the keys and the mode now.
///
/// Circling latches until Option comes up. Somebody halfway round a loop may
/// lift Command without meaning to end anything, and dropping them into voice
/// mid-gesture would abandon the loop and start recording instead.
///
/// Voice does not latch the other way: adding Command turns a hold into a
/// circle. The caller cancels the recording rather than submitting it, because
/// pressing more keys is not somebody finishing a sentence.
fn next_shortcut_mode(current: ShortcutMode, option_down: bool, command_down: bool) -> ShortcutMode {
    if !option_down {
        return ShortcutMode::Idle;
    }

    if command_down || current == ShortcutMode::Circle {
        return ShortcutMode::Circle;
    }

    ShortcutMode::Voice
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeCursorPosition {
    x: f64,
    y: f64,
    source: &'static str,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeWindowBounds {
    app_name: Option<String>,
    title: Option<String>,
    bundle_identifier: Option<String>,
    owner_process_id: Option<i64>,
    window_number: Option<i64>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ActiveWindowCaptureSnapshot {
    snapshot_id: String,
    started_at_ms: u128,
    window_observed_at_ms: u128,
    capture_started_at_ms: u128,
    completed_at_ms: u128,
    window_to_capture_delay_ms: u128,
    window: NativeWindowBounds,
    metadata: CaptureMetadata,
    screenshot: ScreenshotCapture,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OverlaySurfaceModeRequest {
    mode: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TopUtilityModeRequest {
    mode: String,
    focus: Option<bool>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TopUtilityModePayload {
    mode: String,
    focused: bool,
}

const TOP_UTILITY_PEEK_WIDTH: f64 = 380.0;
const TOP_UTILITY_PEEK_HEIGHT: f64 = 58.0;
const TOP_UTILITY_EXPANDED_WIDTH: f64 = 420.0;

/// Height before the panel has measured itself.
///
/// Only ever seen for the instant between the window appearing and the first
/// measurement, so it is sized for the smallest tab. Guessing high instead
/// makes the panel flash tall and then shrink, which is more noticeable than
/// growing.
const TOP_UTILITY_EXPANDED_HEIGHT: f64 = 210.0;

/// The tallest the panel may become, beyond which its content is unreachable:
/// nothing inside it scrolls, so anything past this is drawn outside the
/// window where it cannot be clicked, and moving towards it leaves the panel.
///
/// Raised from 520 when the panel gained a list of controls to choose the
/// right answer from. A settings panel reaching the bottom of the display has
/// stopped being a panel hanging from the notch, which is why there is a
/// limit at all -- but 520 cut the list off, and a list nobody can reach is
/// worse than a tall panel.
const TOP_UTILITY_MAX_HEIGHT: f64 = 640.0;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeClickMonitorRequest {
    armed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeClickMonitorStatus {
    armed: bool,
    supported: bool,
    source: &'static str,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeClickEvent {
    x: f64,
    y: f64,
    button: &'static str,
    timestamp_ms: u128,
    source: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VoiceCaptureStatus {
    status: &'static str,
    session_id: Option<String>,
    started_at_ms: Option<u128>,
    sample_rate: Option<u32>,
    channels: Option<u16>,
    device_name: Option<String>,
    message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VoiceCaptureStartResult {
    session_id: String,
    started_at_ms: u128,
    sample_rate: u32,
    channels: u16,
    device_name: Option<String>,
    status: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VoiceCaptureStopResult {
    session_id: String,
    started_at_ms: u128,
    stopped_at_ms: u128,
    duration_ms: u128,
    byte_length: usize,
    sample_rate: u32,
    channels: u16,
    device_name: Option<String>,
    audio_base64: String,
    format: &'static str,
    status: &'static str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceTranscriptionRequest {
    audio_base64: String,
    format: String,
    sample_rate: u32,
    channels: u16,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VoiceTranscriptionResponse {
    text: String,
    provider: &'static str,
    model: String,
    byte_length: usize,
    sample_rate: u32,
    channels: u16,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VisionResponse {
    raw_answer: String,
    provider_name: String,
    duration_ms: u128,
}

#[derive(Deserialize)]
struct OpenAiTranscriptionResponse {
    text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScreenCandidateRequest {
    image_base64: String,
    image_width: f64,
    image_height: f64,
    display_width: f64,
    display_height: f64,
    scale_factor: f64,
    app_name: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ScreenCandidate {
    id: String,
    label: String,
    role: String,
    source: &'static str,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    metadata: Option<serde_json::Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ScreenCandidateResult {
    candidates: Vec<ScreenCandidate>,
    candidate_source: &'static str,
    candidate_error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VisionOcrPayload {
    image_width: f64,
    image_height: f64,
    items: Vec<VisionOcrItem>,
}

#[derive(Deserialize)]
struct VisionOcrItem {
    text: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccessibilityPayload {
    candidates: Vec<AccessibilityItem>,
    errors: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct AccessibilityItem {
    label: Option<String>,
    name: Option<String>,
    description: Option<String>,
    help: Option<String>,
    role: Option<String>,
    value: Option<String>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::from_millis(0))
        .as_millis()
}

#[cfg(target_os = "macos")]
fn macos_accessibility_is_trusted() -> bool {
    use std::os::raw::c_uchar;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> c_uchar;
    }

    unsafe { AXIsProcessTrusted() != 0 }
}

/// Reports whether macOS is currently applying Centre Stage to the default
/// video camera.
///
/// Centre Stage digitally pans, crops, and zooms the camera frame to keep a
/// person centred. That is actively hostile to hand tracking: a raised hand can
/// fall outside the crop entirely, the frame re-frames itself so a still hand
/// appears to move, and the fixed field of view that camera-to-screen mapping
/// assumes stops being fixed. Toki cannot turn it off — the control mode is
/// owned by the user through Control Centre — but it must not stay silent about
/// it, because the failure looks exactly like Toki being broken.
///
/// Returns `None` when the state cannot be determined, which is treated as
/// "nothing to warn about" rather than as a fault.
#[cfg(target_os = "macos")]
fn macos_center_stage_active() -> Option<bool> {
    use std::ffi::c_void;
    use std::os::raw::{c_char, c_uchar};

    #[link(name = "objc", kind = "dylib")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend();
    }

    #[link(name = "AVFoundation", kind = "framework")]
    extern "C" {
        static AVMediaTypeVideo: *const c_void;
    }

    type SendObj =
        unsafe extern "C" fn(*mut c_void, *mut c_void, *const c_void) -> *mut c_void;
    type SendBool = unsafe extern "C" fn(*mut c_void, *mut c_void) -> c_uchar;
    type SendRespondsTo =
        unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void) -> c_uchar;

    unsafe {
        let class = objc_getClass(c"AVCaptureDevice".as_ptr());
        if class.is_null() {
            return None;
        }

        let send_obj: SendObj = std::mem::transmute(objc_msgSend as *const c_void);
        let device = send_obj(
            class,
            sel_registerName(c"defaultDeviceWithMediaType:".as_ptr()),
            AVMediaTypeVideo,
        );
        if device.is_null() {
            return None;
        }

        // isCenterStageActive arrived in macOS 12.3. Probing the selector first
        // keeps an older system reporting "unknown" instead of trapping.
        let selector = sel_registerName(c"isCenterStageActive".as_ptr());
        let responds: SendRespondsTo = std::mem::transmute(objc_msgSend as *const c_void);
        if responds(
            device,
            sel_registerName(c"respondsToSelector:".as_ptr()),
            selector,
        ) == 0
        {
            return None;
        }

        let send_bool: SendBool = std::mem::transmute(objc_msgSend as *const c_void);
        Some(send_bool(device, selector) != 0)
    }
}

#[cfg(target_os = "macos")]
fn macos_screen_capture_is_trusted() -> bool {
    use std::os::raw::c_uchar;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> c_uchar;
    }

    unsafe { CGPreflightScreenCaptureAccess() != 0 }
}

#[cfg(target_os = "macos")]
fn macos_request_screen_capture_access() -> bool {
    use std::os::raw::c_uchar;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGRequestScreenCaptureAccess() -> c_uchar;
    }

    unsafe { CGRequestScreenCaptureAccess() != 0 }
}

#[cfg(target_os = "macos")]
fn macos_listen_event_is_trusted() -> bool {
    use std::os::raw::c_uchar;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightListenEventAccess() -> c_uchar;
    }

    unsafe { CGPreflightListenEventAccess() != 0 }
}

#[cfg(target_os = "macos")]
fn macos_request_listen_event_access() -> bool {
    use std::os::raw::c_uchar;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGRequestListenEventAccess() -> c_uchar;
    }

    unsafe { CGRequestListenEventAccess() != 0 }
}

/// Whether the camera or microphone has been allowed, without asking.
///
/// `authorizationStatusForMediaType:` answers one of four things, and the
/// difference between two of them is the whole reason this exists: *not yet
/// asked* can still be fixed by asking, while *denied* cannot -- macOS will not
/// prompt a second time, and the only way through is System Settings. A flow
/// that treats them alike either asks for something that will never appear, or
/// sends somebody to Settings when a prompt would have done.
#[cfg(target_os = "macos")]
fn macos_media_authorization(video: bool) -> &'static str {
    use std::ffi::c_void;
    use std::os::raw::c_char;

    #[link(name = "objc", kind = "dylib")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend();
    }

    #[link(name = "AVFoundation", kind = "framework")]
    extern "C" {
        static AVMediaTypeVideo: *const c_void;
        static AVMediaTypeAudio: *const c_void;
    }

    type SendStatus =
        unsafe extern "C" fn(*mut c_void, *mut c_void, *const c_void) -> isize;

    unsafe {
        let class = objc_getClass(c"AVCaptureDevice".as_ptr());
        if class.is_null() {
            return "unknown";
        }

        let media_type = if video { AVMediaTypeVideo } else { AVMediaTypeAudio };
        let send: SendStatus = std::mem::transmute(objc_msgSend as *const c_void);
        let status = send(
            class,
            sel_registerName(c"authorizationStatusForMediaType:".as_ptr()),
            media_type,
        );

        match status {
            0 => "not_determined",
            // Restricted means a policy forbids it -- parental controls, MDM.
            // Nothing the person can do here, so it is reported as denied
            // rather than offered as something to grant.
            1 | 2 => "denied",
            3 => "granted",
            _ => "unknown",
        }
    }
}

/// Ask macOS to add Toki to the Accessibility list, with its prompt.
///
/// Without this an application never appears in that list at all, so telling
/// somebody to "enable Toki under Accessibility" shows them a list Toki is not
/// in. The call is what puts it there; the prompt is what explains why.
#[cfg(target_os = "macos")]
fn macos_request_accessibility_access() -> bool {
    use std::ffi::c_void;
    use std::os::raw::c_uchar;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFAllocatorDefault: *const c_void;
        static kCFBooleanTrue: *const c_void;
        static kCFTypeDictionaryKeyCallBacks: c_void;
        static kCFTypeDictionaryValueCallBacks: c_void;
        fn CFDictionaryCreate(
            allocator: *const c_void,
            keys: *const *const c_void,
            values: *const *const c_void,
            num_values: isize,
            key_callbacks: *const c_void,
            value_callbacks: *const c_void,
        ) -> *const c_void;
        fn CFRelease(cf: *const c_void);
    }

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        static kAXTrustedCheckOptionPrompt: *const c_void;
        fn AXIsProcessTrustedWithOptions(options: *const c_void) -> c_uchar;
    }

    unsafe {
        let keys = [kAXTrustedCheckOptionPrompt];
        let values = [kCFBooleanTrue];
        let options = CFDictionaryCreate(
            kCFAllocatorDefault,
            keys.as_ptr(),
            values.as_ptr(),
            1,
            &kCFTypeDictionaryKeyCallBacks as *const c_void,
            &kCFTypeDictionaryValueCallBacks as *const c_void,
        );

        if options.is_null() {
            return macos_accessibility_is_trusted();
        }

        let trusted = AXIsProcessTrustedWithOptions(options) != 0;
        CFRelease(options);
        trusted
    }
}

/// Every permission Toki needs, in one answer.
///
/// One call rather than five, because the first-run flow shows them as a list
/// and a list assembled from five round trips flickers as each one lands.
#[derive(serde::Serialize, serde::Deserialize)]
struct PermissionSnapshot {
    camera: String,
    microphone: String,
    screen_recording: String,
    accessibility: String,
    input_monitoring: String,
}

#[tauri::command]
fn permission_snapshot() -> PermissionSnapshot {
    #[cfg(target_os = "macos")]
    {
        // Screen recording, accessibility and input monitoring have no
        // "not yet asked" state to read: the system only answers yes or no.
        // Reported as not_determined when false so the flow offers to ask
        // rather than sending somebody straight to Settings.
        let granted = |ok: bool| {
            if ok { "granted".to_string() } else { "not_determined".to_string() }
        };

        PermissionSnapshot {
            camera: macos_media_authorization(true).to_string(),
            microphone: macos_media_authorization(false).to_string(),
            screen_recording: granted(macos_screen_capture_is_trusted()),
            accessibility: granted(macos_accessibility_is_trusted()),
            input_monitoring: granted(macos_listen_event_is_trusted()),
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        let unknown = || "unknown".to_string();
        PermissionSnapshot {
            camera: unknown(),
            microphone: unknown(),
            screen_recording: unknown(),
            accessibility: unknown(),
            input_monitoring: unknown(),
        }
    }
}

/// Trigger the system prompt for one permission.
///
/// Camera and microphone are absent on purpose. Their prompt is raised by
/// actually opening the device, which the window already does through
/// getUserMedia -- asking here as well would show two dialogs for one thing.
#[tauri::command]
fn request_permission(kind: String) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        match kind.as_str() {
            "screen_recording" => Ok(if macos_screen_capture_is_trusted() {
                true
            } else {
                macos_request_screen_capture_access()
            }),
            "input_monitoring" => Ok(if macos_listen_event_is_trusted() {
                true
            } else {
                macos_request_listen_event_access()
            }),
            "accessibility" => Ok(macos_request_accessibility_access()),
            other => Err(format!("{other} cannot be requested directly.")),
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = kind;
        Ok(false)
    }
}

fn is_right_option_pressed(flags: u64, right_key_state: bool) -> bool {
    // IOLLEvent.h exposes independent device bits for the left and right Alt/Option keys.
    // Keep the key-state check as a second signal for keyboards that omit device flags.
    const NX_DEVICE_RIGHT_ALT_KEY_MASK: u64 = 0x0000_0040;

    right_key_state || flags & NX_DEVICE_RIGHT_ALT_KEY_MASK != 0
}

#[cfg(target_os = "macos")]
mod native_cursor {
    use std::ffi::c_void;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn CGEventCreate(source: *const c_void) -> *mut c_void;
        fn CGEventGetLocation(event: *mut c_void) -> CGPoint;
        fn CGEventSourceButtonState(state_id: i32, button: u32) -> bool;
        fn CGEventSourceFlagsState(state_id: i32) -> u64;
        fn CGEventSourceKeyState(state_id: i32, key: u16) -> bool;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const c_void);
    }

    pub fn cursor_position() -> Result<(f64, f64), String> {
        let event = unsafe { CGEventCreate(std::ptr::null()) };

        if event.is_null() {
            return Err("could not create native cursor event".to_string());
        }

        let location = unsafe { CGEventGetLocation(event) };
        unsafe {
            CFRelease(event.cast());
        }

        Ok((location.x, location.y))
    }

    pub fn left_mouse_button_down() -> bool {
        const K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE: i32 = 0;
        const K_CG_MOUSE_BUTTON_LEFT: u32 = 0;

        unsafe {
            CGEventSourceButtonState(
                K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE,
                K_CG_MOUSE_BUTTON_LEFT,
            )
        }
    }

    pub fn right_option_down() -> bool {
        const K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE: i32 = 0;
        const K_VK_RIGHT_OPTION: u16 = 0x3D;

        let flags =
            unsafe { CGEventSourceFlagsState(K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE) };
        let right_key_state = unsafe {
            CGEventSourceKeyState(
                K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE,
                K_VK_RIGHT_OPTION,
            )
        };

        super::is_right_option_pressed(flags, right_key_state)
    }

    /// Whether Command is held, either side.
    ///
    /// Unlike Option, there is no reason to insist on the right-hand key. Right
    /// Option is specific because the left one types characters -- ø, ∆, and
    /// the rest -- so claiming it would break somebody's keyboard. Command
    /// modifies rather than types, and the chord is already anchored to the
    /// right-hand Option.
    pub fn command_down() -> bool {
        const K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE: i32 = 0;
        const NX_COMMAND_MASK: u64 = 0x0010_0000;

        let flags =
            unsafe { CGEventSourceFlagsState(K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE) };

        flags & NX_COMMAND_MASK != 0
    }
}

fn auto_smoke_logs_enabled() -> bool {
    std::env::var("TOKI_AUTO_REAL_SMOKE").ok().as_deref() == Some("true")
}

fn normalize_candidate_text(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn slug_candidate_id(label: &str, index: usize) -> String {
    let slug = label
        .to_ascii_lowercase()
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() {
                character
            } else {
                '-'
            }
        })
        .collect::<String>()
        .split('-')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");

    if slug.is_empty() {
        format!("ocr-candidate-{}", index + 1)
    } else {
        format!(
            "ocr-{}-{}",
            slug.chars().take(48).collect::<String>(),
            index + 1
        )
    }
}

fn vision_ocr_swift_source() -> &'static str {
    r#"
import AppKit
import Foundation
import Vision

struct OcrItem: Encodable {
  let text: String
  let x: Double
  let y: Double
  let width: Double
  let height: Double
}

struct OcrPayload: Encodable {
  let imageWidth: Int
  let imageHeight: Int
  let items: [OcrItem]
}

let arguments = CommandLine.arguments

guard arguments.count >= 2 else {
  fputs("image path is required\n", stderr)
  exit(2)
}

let imageUrl = URL(fileURLWithPath: arguments[1])

guard let image = NSImage(contentsOf: imageUrl) else {
  fputs("could not open image\n", stderr)
  exit(2)
}

guard let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
  fputs("could not decode image\n", stderr)
  exit(2)
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true

let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
try handler.perform([request])

let observations = request.results ?? []
let items = observations.compactMap { observation -> OcrItem? in
  guard let candidate = observation.topCandidates(1).first else {
    return nil
  }

  let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)

  if text.isEmpty {
    return nil
  }

  let box = observation.boundingBox

  return OcrItem(
    text: text,
    x: box.origin.x,
    y: box.origin.y,
    width: box.size.width,
    height: box.size.height
  )
}

let payload = OcrPayload(imageWidth: cgImage.width, imageHeight: cgImage.height, items: items)
let data = try JSONEncoder().encode(payload)
print(String(data: data, encoding: .utf8)!)
"#
}

fn normalize_vision_ocr_candidate(
    item: &VisionOcrItem,
    index: usize,
    payload: &VisionOcrPayload,
    request: &ScreenCandidateRequest,
) -> Option<ScreenCandidate> {
    const MIN_CANDIDATE_SIZE: f64 = 4.0;

    let label = normalize_candidate_text(&item.text);

    let image_width = if request.image_width.is_finite() && request.image_width > 0.0 {
        request.image_width
    } else {
        payload.image_width
    };
    let image_height = if request.image_height.is_finite() && request.image_height > 0.0 {
        request.image_height
    } else {
        payload.image_height
    };

    if label.is_empty()
        || !item.x.is_finite()
        || !item.y.is_finite()
        || !item.width.is_finite()
        || !item.height.is_finite()
        || item.width <= 0.0
        || item.height <= 0.0
        || !image_width.is_finite()
        || !image_height.is_finite()
        || image_width <= 0.0
        || image_height <= 0.0
        || !request.scale_factor.is_finite()
        || request.scale_factor <= 0.0
    {
        return None;
    }

    let x = (item.x * image_width) / request.scale_factor;
    let y = ((1.0 - item.y - item.height) * image_height) / request.scale_factor;
    let width = (item.width * image_width) / request.scale_factor;
    let height = (item.height * image_height) / request.scale_factor;

    if !x.is_finite()
        || !y.is_finite()
        || !width.is_finite()
        || !height.is_finite()
        || width < MIN_CANDIDATE_SIZE
        || height < MIN_CANDIDATE_SIZE
        || x < 0.0
        || y < 0.0
        || x + width > request.display_width
        || y + height > request.display_height
    {
        return None;
    }

    Some(ScreenCandidate {
        id: slug_candidate_id(&label, index),
        label,
        role: "ocr_text".to_string(),
        source: "ocr",
        x: x.round() as i32,
        y: y.round() as i32,
        width: width.round() as i32,
        height: height.round() as i32,
        metadata: None,
    })
}

#[cfg(target_os = "macos")]
fn normalize_accessibility_candidate(
    item: &AccessibilityItem,
    index: usize,
    request: &ScreenCandidateRequest,
) -> Option<ScreenCandidate> {
    const MIN_CANDIDATE_SIZE: f64 = 4.0;

    let label = [
        item.label.as_deref(),
        item.name.as_deref(),
        item.description.as_deref(),
        item.help.as_deref(),
        item.value.as_deref(),
    ]
    .into_iter()
    .flatten()
    .map(normalize_candidate_text)
    .find(|value| !value.is_empty())?;

    if !item.x.is_finite()
        || !item.y.is_finite()
        || !item.width.is_finite()
        || !item.height.is_finite()
        || item.width < MIN_CANDIDATE_SIZE
        || item.height < MIN_CANDIDATE_SIZE
        || item.x < 0.0
        || item.y < 0.0
        || item.x + item.width > request.display_width
        || item.y + item.height > request.display_height
    {
        return None;
    }

    Some(ScreenCandidate {
        id: slug_candidate_id(&label, index).replacen("ocr-", "ax-", 1),
        label,
        role: item
            .role
            .as_deref()
            .map(normalize_candidate_text)
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "accessibility_element".to_string()),
        source: "accessibility",
        x: item.x.round() as i32,
        y: item.y.round() as i32,
        width: item.width.round() as i32,
        height: item.height.round() as i32,
        metadata: Some(serde_json::json!({
            "nativeRole": item.role,
            "nativeName": item.name,
            "nativeDescription": item.description,
            "nativeHelp": item.help,
            "nativeValue": item.value,
        })),
    })
}

#[cfg(target_os = "macos")]
fn accessibility_swift_source() -> &'static str {
    r#"
import AppKit
import ApplicationServices
import Foundation

struct AccessibilityCandidate: Encodable {
  let label: String?
  let name: String?
  let description: String?
  let help: String?
  let role: String?
  let value: String?
  let x: Double
  let y: Double
  let width: Double
  let height: Double
}

struct AccessibilityPayload: Encodable {
  let candidates: [AccessibilityCandidate]
  let errors: [String]
}

let preferredAppName: String
if CommandLine.arguments.count > 1 {
  preferredAppName = CommandLine.arguments[1].trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
} else {
  preferredAppName = ""
}

var errors: [String] = []
var candidates: [AccessibilityCandidate] = []
var visitedCount = 0

/*
 * How far down the tree the screen actually is.
 *
 * The depth limit used to be 8, which is a guess about the shape of a native
 * window and wrong about every web page. Measured on Firefox showing a course
 * page: the browser's own controls -- tabs, toolbar, close buttons -- sit at
 * depth 3 to 7, and the first control belonging to the page is at depth 10.
 * The quiz answers the person was looking at were at depth 28. Of 213 labelled
 * on-screen elements, 58 were reachable within depth 8, and all 58 were
 * browser chrome.
 *
 * So the probe reported "Webex", "Close tab" and a list of tab titles as the
 * entire screen, for a question about the page. That is not a ranking problem
 * or a prompt problem. The controls were never collected, so nothing later in
 * the pipeline could have chosen them.
 *
 * The visit budget is the honest limiter -- it bounds the work -- and the walk
 * is breadth-first so that budget spreads across the window rather than diving
 * one branch. Depth is kept only as a guard against a tree that cycles.
 *
 * Walking a whole tree costs little: measured across eight running apps, an
 * uncapped walk took 5 ms (Wispr Flow, 8 elements) to 164 ms (Word, 113), and
 * Firefox's full 1,523-element tree took 23 ms. The old budget was not buying
 * speed. It was buying blindness.
 */
let maxCandidates = 240
let maxVisited = 4000
let maxDepth = 40

/*
 * A clock, because a count is not a budget.
 *
 * The cost of reading one element varies by fifteen times between
 * applications: measured, Firefox answers about 65 elements per millisecond
 * and Microsoft Word about 0.7. A limit of four thousand elements is 60 ms of
 * one and six seconds of the other, and six seconds in front of somebody
 * waiting is not a budget, it is a hang.
 *
 * So the walk stops when it runs out of time, whatever it has managed to
 * collect. Every measured application finished far inside this -- 5 ms to
 * 164 ms for a whole tree -- which is the point: this should never fire, and
 * when it does the answer is partial rather than late.
 */
let walkDeadline = Date().addingTimeInterval(1.2)

/*
 * Where the window is, so the budget is not spent off the edge of it.
 *
 * A carousel keeps the slides either side of the visible one in the tree at
 * coordinates like x = -19161. They are real elements with real labels, and
 * they are not on the screen: nobody can be told to click one. Collecting them
 * filled the candidate budget with answers that could never be right.
 *
 * Null until the windows are known, and a null bounds filters nothing -- a
 * window that will not report its own frame must not silently discard the
 * whole screen.
 */
var screenBounds = CGRect.null

/*
 * Menus are never the screen.
 *
 * When this probe could not see a window it used to walk the application
 * root, whose first child is the menu bar -- so its whole budget went on
 * File, Edit and View, and a model asked "where is the button" was handed
 * twelve menu titles as the entire screen. Nothing that reads as a menu is
 * collected or descended into, whatever else goes wrong.
 */
let menuRoles: Set<String> = ["AXMenuBar", "AXMenuBarItem", "AXMenu", "AXMenuItem"]

func emit() {
  let payload = AccessibilityPayload(candidates: candidates, errors: errors)
  let encoder = JSONEncoder()
  let data = try! encoder.encode(payload)
  print(String(data: data, encoding: .utf8)!)
}

guard AXIsProcessTrusted() else {
  errors.append("macOS Accessibility is not trusted")
  emit()
  exit(0)
}

func normalized(_ value: String?) -> String? {
  guard let value else { return nil }
  let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
  return trimmed.isEmpty ? nil : trimmed
}

func copyAttribute(_ element: AXUIElement, _ attribute: CFString) -> AnyObject? {
  var value: CFTypeRef?
  let error = AXUIElementCopyAttributeValue(element, attribute, &value)
  if error != .success {
    return nil
  }
  return value as AnyObject?
}

func stringAttribute(_ element: AXUIElement, _ attribute: CFString) -> String? {
  guard let value = copyAttribute(element, attribute) else {
    return nil
  }

  if let string = value as? String {
    return normalized(string)
  }

  if let number = value as? NSNumber {
    return normalized(number.stringValue)
  }

  return nil
}

func pointAttribute(_ element: AXUIElement, _ attribute: CFString) -> CGPoint? {
  guard let value = copyAttribute(element, attribute) else {
    return nil
  }

  let axValue = value as! AXValue
  guard AXValueGetType(axValue) == .cgPoint else {
    return nil
  }

  var point = CGPoint.zero
  guard AXValueGetValue(axValue, .cgPoint, &point) else {
    return nil
  }
  return point
}

func sizeAttribute(_ element: AXUIElement, _ attribute: CFString) -> CGSize? {
  guard let value = copyAttribute(element, attribute) else {
    return nil
  }

  let axValue = value as! AXValue
  guard AXValueGetType(axValue) == .cgSize else {
    return nil
  }

  var size = CGSize.zero
  guard AXValueGetValue(axValue, .cgSize, &size) else {
    return nil
  }
  return size
}

/// Whether an element is anywhere the person can actually see it.
///
/// Kept deliberately loose: intersecting the window is enough. Deciding what is
/// scrolled out of view or covered by something else is a judgement this probe
/// cannot make, and guessing at it would drop real controls. This only rejects
/// what is nowhere near the window at all.
func isOnScreen(_ position: CGPoint, _ size: CGSize) -> Bool {
  if screenBounds.isNull || screenBounds.isEmpty {
    return true
  }
  return screenBounds.intersects(CGRect(origin: position, size: size))
}

func elementArrayAttribute(_ element: AXUIElement, _ attribute: CFString) -> [AXUIElement] {
  guard let values = copyAttribute(element, attribute) as? [AXUIElement] else {
    return []
  }
  return values
}

func selectApplication() -> NSRunningApplication? {
  if !preferredAppName.isEmpty {
    let matches = NSWorkspace.shared.runningApplications.filter { app in
      let name = (app.localizedName ?? "").lowercased()
      let bundle = (app.bundleIdentifier ?? "").lowercased()
      return name == preferredAppName ||
        name.contains(preferredAppName) ||
        bundle.contains(preferredAppName)
    }

    if let active = matches.first(where: { $0.isActive }) {
      return active
    }

    if let first = matches.first {
      return first
    }
  }

  return NSWorkspace.shared.frontmostApplication
}

func candidateLabel(
  name: String?,
  description: String?,
  help: String?,
  value: String?
) -> String? {
  for item in [name, description, help, value] {
    if let normalized = normalized(item) {
      return normalized
    }
  }
  return nil
}

/*
 * Breadth-first, because the budget is shared.
 *
 * Depth-first spent the 800-element budget running down whichever branch
 * happened to come first -- on a long document that was the document, and the
 * sidebar and toolbar were never reached. Visiting level by level spreads the
 * same budget across the window, which is the shape the question has: "what
 * controls are on this screen", not "what is at the bottom of the first list".
 */
func walk(fromWindows windows: [AXUIElement]) {
  var queue: [(AXUIElement, Int)] = windows.map { ($0, 0) }
  var head = 0

  while head < queue.count {
    let (element, depth) = queue[head]
    head += 1

    if candidates.count >= maxCandidates || visitedCount >= maxVisited || depth > maxDepth {
      return
    }

    // Checked in batches so asking the time does not become the cost being
    // measured.
    if visitedCount % 16 == 0 && Date() > walkDeadline {
      errors.append("native Accessibility ran out of time after \(visitedCount) elements")
      return
    }

    visitedCount += 1

    let role = stringAttribute(element, kAXRoleAttribute as CFString)

    if let role, menuRoles.contains(role) {
      continue
    }

    let subrole = stringAttribute(element, kAXSubroleAttribute as CFString)
    let name = stringAttribute(element, kAXTitleAttribute as CFString)
    let description = stringAttribute(element, kAXDescriptionAttribute as CFString)
    let help = stringAttribute(element, kAXHelpAttribute as CFString)
    let value = stringAttribute(element, kAXValueAttribute as CFString)
    let position = pointAttribute(element, kAXPositionAttribute as CFString)
    let size = sizeAttribute(element, kAXSizeAttribute as CFString)
    let label = candidateLabel(name: name, description: description, help: help, value: value)

    if
      let position,
      let size,
      let label,
      size.width >= 4,
      size.height >= 4,
      position.x.isFinite,
      position.y.isFinite,
      size.width.isFinite,
      size.height.isFinite,
      isOnScreen(position, size)
    {
      candidates.append(
        AccessibilityCandidate(
          label: label,
          name: name,
          description: description,
          help: help,
          role: [role, subrole].compactMap { normalized($0) }.joined(separator: " "),
          value: value,
          x: Double(position.x),
          y: Double(position.y),
          width: Double(size.width),
          height: Double(size.height)
        )
      )
    }

    for child in elementArrayAttribute(element, kAXChildrenAttribute as CFString) {
      queue.append((child, depth + 1))
    }
  }
}

func singleWindowAttribute(_ element: AXUIElement, _ attribute: CFString) -> AXUIElement? {
  guard let value = copyAttribute(element, attribute) else {
    return nil
  }
  guard CFGetTypeID(value) == AXUIElementGetTypeID() else {
    return nil
  }
  return (value as! AXUIElement)
}

guard let app = selectApplication() else {
  errors.append("no frontmost application was available for native Accessibility")
  emit()
  exit(0)
}

let root = AXUIElementCreateApplication(app.processIdentifier)

/*
 * The window list, then the focused window, then the main one.
 *
 * kAXWindowsAttribute only lists windows on the current Space. An application
 * parked on another Space answers with an empty list while its focused and
 * main window attributes still resolve -- measured on this machine: Notes and
 * Claude reported zero windows and a perfectly reachable focused window. The
 * old code took the empty list at its word and walked the application root
 * instead, which is where the menu-bar-as-screen answers came from.
 */
var windows = elementArrayAttribute(root, kAXWindowsAttribute as CFString)

if windows.isEmpty {
  for attribute in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
    if let window = singleWindowAttribute(root, attribute as CFString) {
      if !windows.contains(where: { CFEqual($0, window) }) {
        windows.append(window)
      }
    }
  }
}

if windows.isEmpty {
  // Said plainly, and nothing walked. "No window" with zero candidates is an
  // answer the caller can act on; a list of menu titles is a lie shaped like
  // evidence.
  errors.append("no window is visible for \(app.localizedName ?? "the app"); it may be minimized or showing nothing")
  emit()
  exit(0)
}

for window in windows {
  if
    let position = pointAttribute(window, kAXPositionAttribute as CFString),
    let size = sizeAttribute(window, kAXSizeAttribute as CFString),
    size.width > 0,
    size.height > 0
  {
    screenBounds = screenBounds.union(CGRect(origin: position, size: size))
  }
}

walk(fromWindows: windows)

if candidates.isEmpty {
  errors.append("native Accessibility returned no labelled candidates for \(app.localizedName ?? "frontmost app")")
}

emit()
"#
}

#[cfg(target_os = "macos")]
fn frontmost_window_bounds_swift_source() -> &'static str {
    r#"
import AppKit
import CoreGraphics
import Foundation

struct WindowBoundsPayload: Encodable {
  let appName: String?
  let title: String?
  let bundleIdentifier: String?
  let ownerProcessId: Int
  let windowNumber: Int
  let x: Double
  let y: Double
  let width: Double
  let height: Double
}

let preferredAppName: String
if CommandLine.arguments.count > 1 {
  preferredAppName = CommandLine.arguments[1].trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
} else {
  preferredAppName = ""
}

func optionalDoubleArgument(_ index: Int) -> Double? {
  guard CommandLine.arguments.count > index else {
    return nil
  }

  let value = CommandLine.arguments[index].trimmingCharacters(in: .whitespacesAndNewlines)
  return value.isEmpty ? nil : Double(value)
}

let targetPoint: CGPoint?
if let x = optionalDoubleArgument(2), let y = optionalDoubleArgument(3) {
  targetPoint = CGPoint(x: x, y: y)
} else {
  targetPoint = nil
}

func normalized(_ value: String?) -> String? {
  guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else {
    return nil
  }
  return value
}

func doubleValue(_ value: Any?) -> Double? {
  if let number = value as? NSNumber {
    return number.doubleValue
  }
  if let double = value as? Double {
    return double
  }
  if let int = value as? Int {
    return Double(int)
  }
  return nil
}

func intValue(_ value: Any?) -> Int? {
  if let number = value as? NSNumber {
    return number.intValue
  }
  if let int = value as? Int {
    return int
  }
  if let int32 = value as? Int32 {
    return Int(int32)
  }
  return nil
}

func isIgnoredOwnerName(_ value: String?) -> Bool {
  let normalized = (value ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

  return normalized == "toki" ||
    normalized == "touchpilot" ||
    normalized == "control center" ||
    normalized == "notification center" ||
    normalized == "dock" ||
    normalized == "window server"
}

func selectApplication() -> NSRunningApplication? {
  if !preferredAppName.isEmpty {
    let matches = NSWorkspace.shared.runningApplications.filter { app in
      let name = (app.localizedName ?? "").lowercased()
      let bundle = (app.bundleIdentifier ?? "").lowercased()
      return name == preferredAppName ||
        name.contains(preferredAppName) ||
        bundle.contains(preferredAppName)
    }

    if let active = matches.first(where: { $0.isActive }) {
      return active
    }

    if let first = matches.first {
      return first
    }
  }

  if let frontmost = NSWorkspace.shared.frontmostApplication,
     !isIgnoredOwnerName(frontmost.localizedName),
     !isIgnoredOwnerName(frontmost.bundleIdentifier) {
    return frontmost
  }

  return nil
}

let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
guard let windowInfo = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
  fputs("native macOS window list was unavailable\n", stderr)
  exit(4)
}

let selectedApp = selectApplication()
let targetPid = selectedApp.map { Int($0.processIdentifier) }
let targetApp = targetPid.flatMap { pid in
  NSWorkspace.shared.runningApplications.first { Int($0.processIdentifier) == pid }
}

func makeWindowPayload(_ info: [String: Any]) -> WindowBoundsPayload? {
  guard
    let ownerPid = intValue(info[kCGWindowOwnerPID as String]),
    let windowNumber = intValue(info[kCGWindowNumber as String]),
    let ownerName = normalized(info[kCGWindowOwnerName as String] as? String),
    !isIgnoredOwnerName(ownerName),
    let layer = intValue(info[kCGWindowLayer as String]),
    layer == 0,
    let bounds = info[kCGWindowBounds as String] as? [String: Any],
    let x = doubleValue(bounds["X"]),
    let y = doubleValue(bounds["Y"]),
    let width = doubleValue(bounds["Width"]),
    let height = doubleValue(bounds["Height"]),
    width >= 80,
    height >= 80
  else {
    return nil
  }

  let title = normalized(info[kCGWindowName as String] as? String)

  // Ignore tiny helper panels and non-content utility windows when a main window exists.
  guard
    title != "Item-0",
    title != "StatusItem",
    title != "Menubar"
  else {
    return nil
  }

  let app = NSWorkspace.shared.runningApplications.first { Int($0.processIdentifier) == ownerPid }

  return WindowBoundsPayload(
    appName: app?.localizedName ?? ownerName,
    title: title,
    bundleIdentifier: app?.bundleIdentifier,
    ownerProcessId: ownerPid,
    windowNumber: windowNumber,
    x: x,
    y: y,
    width: width,
    height: height
  )
}

func contains(_ window: WindowBoundsPayload, point: CGPoint) -> Bool {
  return point.x >= window.x &&
    point.x <= window.x + window.width &&
    point.y >= window.y &&
    point.y <= window.y + window.height
}

// CGWindowListCopyWindowInfo preserves front-to-back z-order. Keep that order:
// choosing the largest window can silently replace the visible app under a Toki overlay.
let allWindows = windowInfo.compactMap { info -> WindowBoundsPayload? in
  makeWindowPayload(info)
}
let selectedAppWindows = allWindows.filter { window in
  guard let targetPid else {
    return false
  }
  return window.ownerProcessId == targetPid
}
let pointMatches = targetPoint.map { point in
  allWindows.filter { contains($0, point: point) }
} ?? []

let window: WindowBoundsPayload?
if !preferredAppName.isEmpty {
  window = selectedAppWindows.first ?? allWindows.first
} else if targetPoint != nil {
  window = pointMatches.first ?? selectedAppWindows.first ?? allWindows.first
} else {
  window = selectedAppWindows.first ?? allWindows.first
}

guard let window else {
    let appName = targetApp?.localizedName ?? "unknown app"
    fputs("no usable content window was available; selected application was \(appName)\n", stderr)
    exit(4)
  }

let data = try! JSONEncoder().encode(window)
print(String(data: data, encoding: .utf8)!)
"#
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn frontmost_window_bounds(
    app_name: Option<String>,
    point_x: Option<f64>,
    point_y: Option<f64>,
) -> Result<NativeWindowBounds, String> {
    let temp_root = std::env::temp_dir();
    let stamp = now_ms();
    let script_path = temp_root.join(format!("toki-window-bounds-{stamp}.swift"));

    let output = fs::write(&script_path, frontmost_window_bounds_swift_source())
        .map_err(|error| error.to_string())
        .and_then(|_| {
            Command::new("/usr/bin/swift")
                .arg(&script_path)
                .arg(app_name.as_deref().unwrap_or(""))
                .arg(point_x.map(|value| value.to_string()).unwrap_or_default())
                .arg(point_y.map(|value| value.to_string()).unwrap_or_default())
                .output()
                .map_err(|error| error.to_string())
        });

    let _ = fs::remove_file(&script_path);

    let output = output.map_err(|_| "could not run native macOS window probe".to_string())?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("native macOS window probe exited with {}", output.status)
        } else {
            stderr
        });
    }

    serde_json::from_slice::<NativeWindowBounds>(&output.stdout).map_err(|error| error.to_string())
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn screen_capture_access_status() -> Result<bool, String> {
    Ok(macos_screen_capture_is_trusted())
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn camera_reframing_status() -> Result<Option<bool>, String> {
    Ok(macos_center_stage_active())
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn request_screen_capture_access() -> Result<bool, String> {
    if macos_screen_capture_is_trusted() {
        return Ok(true);
    }

    Ok(macos_request_screen_capture_access())
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn frontmost_window_bounds(
    _app_name: Option<String>,
    _point_x: Option<f64>,
    _point_y: Option<f64>,
) -> Result<NativeWindowBounds, String> {
    Err("active window crop is only implemented on macOS right now".to_string())
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn screen_capture_access_status() -> Result<bool, String> {
    Ok(true)
}

/// Centre Stage is a macOS camera feature. Other platforms report "unknown",
/// which the caller treats as nothing to warn about.
#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn camera_reframing_status() -> Result<Option<bool>, String> {
    Ok(None)
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn request_screen_capture_access() -> Result<bool, String> {
    Ok(true)
}

#[cfg(target_os = "macos")]
fn collect_macos_accessibility_candidates(
    request: &ScreenCandidateRequest,
) -> ScreenCandidateResult {
    if !macos_accessibility_is_trusted() {
        return ScreenCandidateResult {
            candidates: Vec::new(),
            candidate_source: "macos-accessibility",
            candidate_error: Some(
                "macOS Accessibility is not trusted; skipped native UI candidates without opening System Settings."
                    .to_string(),
            ),
        };
    }

    let temp_root = std::env::temp_dir();
    let stamp = now_ms();
    let script_path = temp_root.join(format!("toki-native-ax-{stamp}.swift"));

    let output = fs::write(&script_path, accessibility_swift_source())
        .map_err(|error| error.to_string())
        .and_then(|_| {
            Command::new("/usr/bin/swift")
                .arg(&script_path)
                .arg(request.app_name.as_deref().unwrap_or(""))
                .output()
                .map_err(|error| error.to_string())
        });

    let _ = fs::remove_file(&script_path);

    let Ok(output) = output else {
        return ScreenCandidateResult {
            candidates: Vec::new(),
            candidate_source: "macos-accessibility",
            candidate_error: Some("could not run native macOS Accessibility probe".to_string()),
        };
    };

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();

        return ScreenCandidateResult {
            candidates: Vec::new(),
            candidate_source: "macos-accessibility",
            candidate_error: Some(if stderr.is_empty() {
                format!(
                    "native macOS Accessibility probe exited with {}",
                    output.status
                )
            } else {
                stderr
            }),
        };
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let payload = match serde_json::from_str::<AccessibilityPayload>(&stdout) {
        Ok(payload) => payload,
        Err(error) => {
            return ScreenCandidateResult {
                candidates: Vec::new(),
                candidate_source: "macos-accessibility",
                candidate_error: Some(error.to_string()),
            };
        }
    };
    let candidates = payload
        .candidates
        .iter()
        .enumerate()
        .filter_map(|(index, item)| normalize_accessibility_candidate(item, index, request))
        .collect::<Vec<_>>();
    let error = payload
        .errors
        .unwrap_or_default()
        .into_iter()
        .filter(|error| !normalize_candidate_text(error).is_empty())
        .collect::<Vec<_>>()
        .join("; ");

    ScreenCandidateResult {
        candidate_error: if candidates.is_empty() && !error.is_empty() {
            Some(error)
        } else if candidates.is_empty() {
            Some("macOS Accessibility returned no candidates".to_string())
        } else {
            None
        },
        candidates,
        candidate_source: "macos-accessibility",
    }
}

#[cfg(target_os = "macos")]
fn collect_macos_vision_candidates(request: ScreenCandidateRequest) -> ScreenCandidateResult {
    const MAX_CANDIDATES: usize = 40;

    let Ok(image_bytes) = general_purpose::STANDARD.decode(&request.image_base64) else {
        return ScreenCandidateResult {
            candidates: Vec::new(),
            candidate_source: "macos-vision-ocr",
            candidate_error: Some("screenshot payload is not valid base64".to_string()),
        };
    };

    let temp_root = std::env::temp_dir();
    let stamp = now_ms();
    let image_path = temp_root.join(format!("toki-live-ocr-{stamp}.png"));
    let script_path = temp_root.join(format!("toki-live-ocr-{stamp}.swift"));

    let result = (|| {
        fs::write(&image_path, image_bytes).map_err(|error| error.to_string())?;
        fs::write(&script_path, vision_ocr_swift_source()).map_err(|error| error.to_string())?;

        let output = Command::new("/usr/bin/swift")
            .arg(&script_path)
            .arg(&image_path)
            .output()
            .map_err(|error| error.to_string())?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if stderr.is_empty() {
                format!("macOS Vision OCR exited with {}", output.status)
            } else {
                stderr
            });
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        let payload: VisionOcrPayload =
            serde_json::from_str(&stdout).map_err(|error| error.to_string())?;
        let candidates = payload
            .items
            .iter()
            .enumerate()
            .filter_map(|(index, item)| {
                normalize_vision_ocr_candidate(item, index, &payload, &request)
            })
            .take(MAX_CANDIDATES)
            .collect::<Vec<_>>();

        Ok(candidates)
    })();

    let _ = fs::remove_file(&image_path);
    let _ = fs::remove_file(&script_path);

    match result {
        Ok(candidates) => ScreenCandidateResult {
            candidate_error: if candidates.is_empty() {
                Some("macOS Vision OCR returned no candidates".to_string())
            } else {
                None
            },
            candidates,
            candidate_source: "macos-vision-ocr",
        },
        Err(error) => ScreenCandidateResult {
            candidates: Vec::new(),
            candidate_source: "macos-vision-ocr",
            candidate_error: Some(error),
        },
    }
}

fn log_voice_capture_stream_error(error: cpal::StreamError) {
    eprintln!("native voice capture stream error: {error}");
}

fn encode_wav_i16(samples: &[i16], sample_rate: u32, channels: u16) -> Vec<u8> {
    let bytes_per_sample = 2u16;
    let data_size = (samples.len() * bytes_per_sample as usize) as u32;
    let byte_rate = sample_rate * channels as u32 * bytes_per_sample as u32;
    let block_align = channels * bytes_per_sample;

    let mut output = Vec::with_capacity(44 + data_size as usize);
    output.extend_from_slice(b"RIFF");
    output.extend_from_slice(&(36 + data_size).to_le_bytes());
    output.extend_from_slice(b"WAVE");
    output.extend_from_slice(b"fmt ");
    output.extend_from_slice(&16u32.to_le_bytes());
    output.extend_from_slice(&1u16.to_le_bytes());
    output.extend_from_slice(&channels.to_le_bytes());
    output.extend_from_slice(&sample_rate.to_le_bytes());
    output.extend_from_slice(&byte_rate.to_le_bytes());
    output.extend_from_slice(&block_align.to_le_bytes());
    output.extend_from_slice(&(bytes_per_sample * 8).to_le_bytes());
    output.extend_from_slice(b"data");
    output.extend_from_slice(&data_size.to_le_bytes());

    for sample in samples {
        output.extend_from_slice(&sample.to_le_bytes());
    }

    output
}

fn prepare_native_voice_stream(
    samples: Arc<Mutex<Vec<i16>>>,
) -> Result<(cpal::Stream, VoiceCaptureStreamInfo), String> {
    let host = cpal::default_host();
    let device = host
        .default_input_device()
        .ok_or_else(|| "no default input microphone found".to_string())?;
    let device_name = device.name().ok();
    let supported_config = device
        .default_input_config()
        .map_err(|error| format!("failed to read default microphone config: {error}"))?;
    let sample_rate = supported_config.sample_rate().0;
    let channels = supported_config.channels();
    let stream_config: cpal::StreamConfig = supported_config.clone().into();

    let stream = match supported_config.sample_format() {
        cpal::SampleFormat::F32 => {
            let sink = Arc::clone(&samples);
            device.build_input_stream(
                &stream_config,
                move |data: &[f32], _| {
                    if let Ok(mut output) = sink.lock() {
                        output.extend(data.iter().map(|sample| {
                            let clamped = sample.clamp(-1.0, 1.0);
                            (clamped * i16::MAX as f32) as i16
                        }));
                    }
                },
                log_voice_capture_stream_error,
                None,
            )
        }
        cpal::SampleFormat::I16 => {
            let sink = Arc::clone(&samples);
            device.build_input_stream(
                &stream_config,
                move |data: &[i16], _| {
                    if let Ok(mut output) = sink.lock() {
                        output.extend_from_slice(data);
                    }
                },
                log_voice_capture_stream_error,
                None,
            )
        }
        cpal::SampleFormat::U16 => {
            let sink = Arc::clone(&samples);
            device.build_input_stream(
                &stream_config,
                move |data: &[u16], _| {
                    if let Ok(mut output) = sink.lock() {
                        output.extend(data.iter().map(|sample| {
                            (*sample as i32 - 32768).clamp(i16::MIN as i32, i16::MAX as i32) as i16
                        }));
                    }
                },
                log_voice_capture_stream_error,
                None,
            )
        }
        sample_format => {
            return Err(format!(
                "unsupported microphone sample format: {sample_format:?}"
            ));
        }
    }
    .map_err(|error| format!("failed to start microphone stream: {error}"))?;

    stream
        .play()
        .map_err(|error| format!("failed to play microphone stream: {error}"))?;

    Ok((
        stream,
        VoiceCaptureStreamInfo {
            sample_rate,
            channels,
            device_name,
        },
    ))
}

fn start_native_voice_worker() -> Result<
    (
        VoiceCaptureStreamInfo,
        Arc<Mutex<Vec<i16>>>,
        mpsc::Sender<()>,
        JoinHandle<()>,
    ),
    String,
> {
    let samples = Arc::new(Mutex::new(Vec::<i16>::new()));
    let worker_samples = Arc::clone(&samples);
    let (ready_sender, ready_receiver) = mpsc::channel::<Result<VoiceCaptureStreamInfo, String>>();
    let (stop_sender, stop_receiver) = mpsc::channel::<()>();

    let worker = thread::spawn(move || match prepare_native_voice_stream(worker_samples) {
        Ok((stream, info)) => {
            let _ = ready_sender.send(Ok(info));
            let _ = stop_receiver.recv();
            drop(stream);
        }
        Err(error) => {
            let _ = ready_sender.send(Err(error));
        }
    });

    let info = ready_receiver
        .recv_timeout(Duration::from_secs(5))
        .map_err(|_| "timed out while opening native microphone stream".to_string())??;

    Ok((info, samples, stop_sender, worker))
}

#[cfg(windows)]
fn prepare_windows_utility_window<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    passive_overlay: bool,
) {
    use std::ffi::c_void;

    const GWL_STYLE: i32 = -16;
    const GWL_EXSTYLE: i32 = -20;
    const WS_POPUP: isize = 0x80000000u32 as isize;
    const WS_CAPTION: isize = 0x00C00000;
    const WS_THICKFRAME: isize = 0x00040000;
    const WS_MINIMIZEBOX: isize = 0x00020000;
    const WS_MAXIMIZEBOX: isize = 0x00010000;
    const WS_SYSMENU: isize = 0x00080000;
    const WS_EX_TRANSPARENT: isize = 0x00000020;
    const WS_EX_APPWINDOW: isize = 0x00040000;
    const WS_EX_TOOLWINDOW: isize = 0x00000080;
    const WS_EX_LAYERED: isize = 0x00080000;
    const WS_EX_NOACTIVATE: isize = 0x08000000;
    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_FRAMECHANGED: u32 = 0x0020;

    type Hwnd = *mut c_void;

    extern "system" {
        fn GetWindowLongPtrW(hwnd: Hwnd, index: i32) -> isize;
        fn SetWindowLongPtrW(hwnd: Hwnd, index: i32, value: isize) -> isize;
        fn SetWindowTextW(hwnd: Hwnd, title: *const u16) -> i32;
        fn SetWindowPos(
            hwnd: Hwnd,
            hwnd_insert_after: Hwnd,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
    }

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = hwnd.0 as Hwnd;

    unsafe {
        let empty_title = [0u16];
        SetWindowTextW(hwnd, empty_title.as_ptr());

        let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
        let border_styles =
            WS_CAPTION | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_SYSMENU;
        SetWindowLongPtrW(hwnd, GWL_STYLE, (style & !border_styles) | WS_POPUP);

        let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let mut utility_ex_style = (ex_style & !WS_EX_APPWINDOW) | WS_EX_TOOLWINDOW;
        if passive_overlay {
            utility_ex_style |= WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE;
        }
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, utility_ex_style);

        SetWindowPos(
            hwnd,
            std::ptr::null_mut::<c_void>(),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );
    }
}

fn fit_overlay_to_monitor<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());

    let Some(monitor) = monitor else {
        return;
    };

    let position = monitor.position();
    let size = monitor.size();
    let _ = window.set_fullscreen(false);
    let _ = window.set_position(Position::Physical(PhysicalPosition {
        x: position.x,
        y: position.y,
    }));
    let _ = window.set_size(Size::Physical(PhysicalSize {
        width: size.width,
        height: size.height,
    }));
}

#[cfg(target_os = "macos")]
fn prepare_macos_overlay_on_main_thread<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
) -> Result<(), String> {
    let overlay = window.clone();
    window
        .run_on_main_thread(move || match macos_overlay::prepare(&overlay) {
            Ok(status) if status.ready => {
                eprintln!("toki macOS overlay ready on active Space");
            }
            Ok(status) => {
                eprintln!(
                    "toki macOS overlay contract incomplete: visible={}, on_active_space={}, flags_ready={}",
                    status.visible, status.on_active_space, status.contract_ready
                );
            }
            Err(error) => eprintln!("failed to prepare Toki macOS overlay: {error}"),
        })
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "macos")]
fn prepare_macos_top_utility_on_main_thread<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    ignores_mouse_events: bool,
) -> Result<(), String> {
    let utility = window.clone();
    window
        .run_on_main_thread(move || {
            match macos_overlay::prepare_auxiliary(&utility, ignores_mouse_events) {
                Ok(status) if status.contract_ready => {
                    eprintln!("toki macOS top utility ready above fullscreen content");
                }
                Ok(status) => {
                    eprintln!(
                        "toki macOS top utility contract incomplete: visible={}, on_active_space={}, flags_ready={}",
                        status.visible, status.on_active_space, status.contract_ready
                    );
                }
                Err(error) => eprintln!("failed to prepare Toki macOS top utility: {error}"),
            }
        })
        .map_err(|error| error.to_string())
}

fn show_overlay_window<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) -> Result<(), String> {
    window.set_title(" ").map_err(|error| error.to_string())?;
    window
        .set_decorations(false)
        .map_err(|error| error.to_string())?;
    fit_overlay_to_monitor(window);
    window
        .set_always_on_top(true)
        .map_err(|error| error.to_string())?;
    window
        .set_ignore_cursor_events(true)
        .map_err(|error| error.to_string())?;
    window
        .set_focusable(false)
        .map_err(|error| error.to_string())?;
    window
        .set_skip_taskbar(true)
        .map_err(|error| error.to_string())?;
    window
        .set_visible_on_all_workspaces(true)
        .map_err(|error| error.to_string())?;
    window
        .set_shadow(false)
        .map_err(|error| error.to_string())?;

    #[cfg(windows)]
    prepare_windows_utility_window(window, true);

    #[cfg(not(target_os = "macos"))]
    window.show().map_err(|error| error.to_string())?;

    #[cfg(target_os = "macos")]
    prepare_macos_overlay_on_main_thread(window)?;

    Ok(())
}

/// How far below the top of the display the usable area starts, in points.
///
/// On a MacBook with a camera housing this is the height of the notch; on any
/// other display it is zero. The panel was pinned to the very top of the
/// monitor, so on a notched Mac the housing physically covered its first row --
/// the icon, the title, and the start of the message sat behind the camera.
///
/// Read from the system rather than assumed. The housing is not the same height
/// on every model, an external monitor has none, and a hardcoded guess would be
/// wrong in one direction on every machine that is not this one.
#[cfg(target_os = "macos")]
fn macos_top_inset<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) -> f64 {
    use std::ffi::c_void;
    use std::os::raw::{c_char, c_uchar};

    #[link(name = "objc", kind = "dylib")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend();
    }

    // NSEdgeInsets is four CGFloats. On arm64 a homogeneous aggregate of four
    // doubles comes back in the floating-point registers, which is what a plain
    // objc_msgSend returns into -- so no _stret variant is involved.
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct NsEdgeInsets {
        top: f64,
        left: f64,
        bottom: f64,
        right: f64,
    }

    type SendObj = unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void;
    type SendInsets = unsafe extern "C" fn(*mut c_void, *mut c_void) -> NsEdgeInsets;
    type SendRespondsTo =
        unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void) -> c_uchar;

    let Ok(ns_window) = window.ns_window() else {
        return 0.0;
    };
    if ns_window.is_null() {
        return 0.0;
    }

    unsafe {
        let send_obj: SendObj = std::mem::transmute(objc_msgSend as *const c_void);

        // The window's own screen, so a Mac driving an external display gets
        // that display's inset rather than the laptop's notch.
        let mut screen = send_obj(ns_window.cast(), sel_registerName(c"screen".as_ptr()));
        if screen.is_null() {
            let class = objc_getClass(c"NSScreen".as_ptr());
            if class.is_null() {
                return 0.0;
            }
            screen = send_obj(class, sel_registerName(c"mainScreen".as_ptr()));
        }
        if screen.is_null() {
            return 0.0;
        }

        // safeAreaInsets arrived in macOS 12. Probing first keeps an older
        // system returning zero instead of trapping.
        let selector = sel_registerName(c"safeAreaInsets".as_ptr());
        let responds: SendRespondsTo = std::mem::transmute(objc_msgSend as *const c_void);
        if responds(
            screen,
            sel_registerName(c"respondsToSelector:".as_ptr()),
            selector,
        ) == 0
        {
            return 0.0;
        }

        let send_insets: SendInsets = std::mem::transmute(objc_msgSend as *const c_void);
        let insets = send_insets(screen, selector);

        // A negative or absurd value means the read went wrong; a panel shoved
        // hundreds of points down the screen is worse than one under the notch.
        if insets.top.is_finite() && (0.0..=200.0).contains(&insets.top) {
            insets.top
        } else {
            0.0
        }
    }
}

/// How much of the panel's own top edge the camera housing sits over.
///
/// The panel starts at the very top of the display so its black meets the
/// housing's, which means the first rows of its content are physically behind
/// the camera unless something moves them. That something is padding inside the
/// panel rather than a shifted window, so the surface still reaches the edge.
///
/// Zero on a display without a housing, where no padding is wanted at all.
/// Quit Toki from the panel.
///
/// The menu bar has had a Quit item all along, which is no help to someone
/// looking at the panel: Toki has no Dock icon, so the only way out was to find
/// an icon in the menu bar and open its menu.
///
/// Exits rather than hiding. An app holding camera, microphone, and screen
/// recording permission that keeps running after being told to stop is exactly
/// the behaviour that makes such an app hard to trust.
#[tauri::command]
fn quit_toki(app: tauri::AppHandle) {
    app.exit(0);
}

/// Quit and come back.
///
/// Screen recording is the one permission macOS decides per process: once a
/// process has been refused, granting it changes nothing until that process is
/// gone. Telling somebody to quit and reopen an app with no Dock icon is asking
/// them to go and find the menu bar; doing it for them is one button.
/// Hand the first run over to the notch.
///
/// Called once, when the introduction finishes. Everything after it -- the
/// permissions -- belongs in the panel rather than in a window, so this asks
/// the overlay to open it and then the window goes away. Routed through the
/// overlay because the overlay owns the panel's mode; showing the window from
/// here would fight whatever it decided a frame later.
#[tauri::command]
fn open_top_utility_for_permissions(app: tauri::AppHandle) {
    emit_overlay_command(&app, OverlayCommandPayload::OpenPermissionNotch);
}

/// Grant the last thing the introduction asked for.
///
/// The creature appears in the middle of the display and travels to the notch.
/// Pressing "Give me a home" used to swap one card for another, so the sentence
/// was a caption rather than something that happened.
#[tauri::command]
fn introduce_creature(app: tauri::AppHandle) {
    emit_overlay_command(&app, OverlayCommandPayload::IntroduceCreature);
}

#[tauri::command]
fn restart_toki(app: tauri::AppHandle) {
    app.restart();
}

/// What macOS would tell a process that is asking for the first time.
///
/// Three of these permissions are answered **once per process** and never
/// revised: screen recording and input monitoring both go through the
/// `CGPreflight...` family, and accessibility behaves the same way in practice.
/// A Toki refused at launch is stuck with that refusal, so switching it on in
/// System Settings looks exactly like doing nothing -- the panel keeps asking
/// for a permission the list plainly shows as allowed, and the Allow button
/// spends eight seconds polling a cached no before giving up.
///
/// This was found for screen recording and fixed there alone, which was too
/// narrow: the very next step in the flow, input monitoring, has exactly the
/// same behaviour and was left with exactly the same dead button.
///
/// Returns null when the probe could not run. Reporting the stale in-process
/// answer is honest; claiming a restart would fix it is not.
#[tauri::command]
async fn permissions_live() -> Option<PermissionSnapshot> {
    tauri::async_runtime::spawn_blocking(probe_permissions_in_child)
        .await
        .unwrap_or(None)
}

fn probe_permissions_in_child() -> Option<PermissionSnapshot> {
    let executable = std::env::current_exe().ok()?;

    let output = Command::new(executable)
        .arg(PERMISSION_PROBE_FLAG)
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;

    serde_json::from_slice(&output.stdout).ok()
}

#[tauri::command]
fn top_utility_notch_inset(window: tauri::WebviewWindow) -> f64 {
    #[cfg(target_os = "macos")]
    {
        macos_top_inset(&window)
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        0.0
    }
}

fn position_top_utility<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    logical_width: f64,
    logical_height: f64,
) -> Result<(), String> {
    window
        .set_size(Size::Logical(LogicalSize::new(
            logical_width,
            logical_height,
        )))
        .map_err(|error| error.to_string())?;

    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());

    let Some(monitor) = monitor else {
        return Ok(());
    };

    let monitor_position = monitor.position();
    let monitor_size = monitor.size();
    let scale_factor = monitor.scale_factor();
    let window_width = (logical_width * scale_factor).round() as i32;

    // Flush with the top of the display, so the panel's own black meets the
    // camera housing's black and the two read as one shape.
    //
    // An earlier repair pushed the whole window down by the safe-area inset.
    // That did stop the housing covering anything, and it looked wrong: the
    // panel became a separate slab floating below the notch with a strip of
    // desktop between them, when the point of the thing is that it hangs *from*
    // the notch. The content is inset instead -- see `--notch-inset` in the
    // stylesheet -- so nothing is hidden while the surface still starts at the
    // very top edge.
    #[cfg(target_os = "macos")]
    let top_gap = 0;
    #[cfg(not(target_os = "macos"))]
    let top_gap = (8.0 * scale_factor).round() as i32;

    let x = monitor_position.x + (monitor_size.width as i32 - window_width) / 2;
    let y = monitor_position.y + top_gap;

    window
        .set_position(Position::Physical(PhysicalPosition { x, y }))
        .map_err(|error| error.to_string())
}

/// Whether the panel is showing something that must not be interrupted.
///
/// The introduction and the permission asks both live in the panel, and both
/// send somebody somewhere else in the middle: to a browser to sign in, to
/// Apple's dialog, to System Settings. The panel closes when the cursor leaves
/// the top of the screen, which is exactly what leaving to do those things
/// looks like.
///
/// So signing in worked and then there was nothing on screen. It read as sign-in
/// having failed, and the natural next move -- signing in again -- looked like
/// it failed too.
///
/// Held here rather than in the panel because the *overlay* is what closes it,
/// and the two are separate windows that cannot see each other's state. One
/// flag on this side stops every route at once, including the leave timer.
static ONBOARDING_ACTIVE: AtomicBool = AtomicBool::new(false);

#[tauri::command]
fn set_onboarding_active(active: bool) {
    ONBOARDING_ACTIVE.store(active, Ordering::SeqCst);
}

fn apply_top_utility_mode<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    mode: &str,
    focus: bool,
) -> Result<(), String> {
    // Not while somebody is part-way through being introduced or granting a
    // permission. Every other route into this function is somebody choosing to
    // close the panel; this one is a timer noticing that the cursor went to
    // the browser they were just sent to.
    if mode != "expanded" && ONBOARDING_ACTIVE.load(Ordering::SeqCst) {
        return Ok(());
    }

    let payload = TopUtilityModePayload {
        mode: mode.to_string(),
        focused: mode == "expanded" && focus,
    };

    // The camera housing overlaps the top of this window, and the content is
    // inset to clear it. A fixed height then loses exactly that much of the
    // panel off the bottom -- which is what made the peek bar disappear: 58
    // points of window holding 58 points of content plus a 32 point inset.
    #[cfg(target_os = "macos")]
    let notch = macos_top_inset(window);
    #[cfg(not(target_os = "macos"))]
    let notch = 0.0;

    match mode {
        "hidden" => {
            window
                .emit("toki://top-utility-mode", payload.clone())
                .map_err(|error| error.to_string())?;
            let _ = window
                .app_handle()
                .emit_to("overlay", "toki://top-utility-mode", payload);
            return window.hide().map_err(|error| error.to_string());
        }
        "peek" => {
            position_top_utility(
                window,
                TOP_UTILITY_PEEK_WIDTH,
                TOP_UTILITY_PEEK_HEIGHT + notch,
            )?;
            window
                .set_focusable(false)
                .map_err(|error| error.to_string())?;
            // The bar is meant to be clicked to open the panel, so it cannot
            // pass clicks through to whatever is underneath.
            window
                .set_ignore_cursor_events(false)
                .map_err(|error| error.to_string())?;
        }
        "expanded" => {
            position_top_utility(
                window,
                TOP_UTILITY_EXPANDED_WIDTH,
                // No notch added here, unlike the peek above.
                //
                // The expanded panel measures itself and asks for a height
                // through `set_top_utility_height`, and that measurement runs
                // over the header, whose top padding already carries the
                // housing inset. Adding it again left the window taller than
                // its contents by exactly the notch, which showed as dead
                // black space below the buttons.
                TOP_UTILITY_EXPANDED_HEIGHT,
            )?;
            window
                .set_focusable(true)
                .map_err(|error| error.to_string())?;
            window
                .set_ignore_cursor_events(false)
                .map_err(|error| error.to_string())?;
        }
        _ => return Err(format!("unsupported top utility mode: {mode}")),
    }

    window.show().map_err(|error| error.to_string())?;

    #[cfg(target_os = "macos")]
    prepare_macos_top_utility_on_main_thread(window, mode == "peek")?;

    window
        .emit("toki://top-utility-mode", payload.clone())
        .map_err(|error| error.to_string())?;
    let _ = window
        .app_handle()
        .emit_to("overlay", "toki://top-utility-mode", payload);

    if mode == "expanded" && focus {
        window.set_focus().map_err(|error| error.to_string())?;
    }

    Ok(())
}

#[tauri::command]
fn capture_metadata() -> Result<CaptureMetadata, String> {
    if auto_smoke_logs_enabled() {
        eprintln!("toki auto real smoke: capture_metadata start");
    }

    let result = capture_primary_display_metadata().map_err(|error| error.to_string());

    if auto_smoke_logs_enabled() {
        eprintln!("toki auto real smoke: capture_metadata done");
    }

    result
}

fn capture_screenshot_with_permission_context() -> Result<ScreenshotCapture, String> {
    #[cfg(target_os = "macos")]
    let preflight_trusted = macos_screen_capture_is_trusted();

    #[cfg(target_os = "macos")]
    require_macos_screen_capture_trust(preflight_trusted)?;

    capture_primary_display().map_err(|error| error.to_string())
}

fn metadata_from_screenshot(screenshot: &ScreenshotCapture) -> CaptureMetadata {
    CaptureMetadata {
        source: screenshot.source.clone(),
        display: screenshot.display.clone(),
        cursor: screenshot.cursor.clone(),
        active_window: screenshot.active_window.clone(),
        captured_at: screenshot.captured_at.clone(),
    }
}

fn require_macos_screen_capture_trust(preflight_trusted: bool) -> Result<(), String> {
    if preflight_trusted {
        return Ok(());
    }

    Err(
        "Screen Recording is not trusted for this Toki build. Grant Screen Recording permission to Toki, quit and relaunch it, then try again."
            .to_string(),
    )
}

#[tauri::command]
fn capture_active_window_snapshot(
    app_name: Option<String>,
    point_x: Option<f64>,
    point_y: Option<f64>,
) -> Result<ActiveWindowCaptureSnapshot, String> {
    let started_at_ms = now_ms();
    let snapshot_id = format!("active-window-{started_at_ms}");
    let window = frontmost_window_bounds(app_name, point_x, point_y)?;
    let window_observed_at_ms = now_ms();
    let capture_started_at_ms = now_ms();
    let mut screenshot = capture_screenshot_with_permission_context()?;

    screenshot.active_window = Some(ActiveWindowContext {
        title: window.title.clone(),
        app_name: window.app_name.clone(),
    });

    let metadata = metadata_from_screenshot(&screenshot);
    let completed_at_ms = now_ms();

    Ok(ActiveWindowCaptureSnapshot {
        snapshot_id,
        started_at_ms,
        window_observed_at_ms,
        capture_started_at_ms,
        completed_at_ms,
        window_to_capture_delay_ms: capture_started_at_ms.saturating_sub(window_observed_at_ms),
        window,
        metadata,
        screenshot,
    })
}

#[tauri::command]
fn capture_screenshot() -> Result<ScreenshotCapture, String> {
    if auto_smoke_logs_enabled() {
        eprintln!("toki auto real smoke: capture_screenshot start");
    }

    let result = capture_screenshot_with_permission_context();

    if auto_smoke_logs_enabled() {
        eprintln!("toki auto real smoke: capture_screenshot done");
    }

    result
}

/// Absolute path to a local Whisper build, for development only.
///
/// Deliberately an environment variable rather than a stored setting: a
/// Finder-launched app inherits no environment, so this cannot be switched on
/// by an ordinary user, and there is no UI anyone could be talked into using.
const WHISPER_BIN_ENV: &str = "WHISPER_CPP_BIN";

/// Absolute path to the Whisper model file. Resolved the same way as the binary
/// so the feature is configured entirely explicitly or not at all.
const WHISPER_MODEL_ENV: &str = "WHISPER_CPP_MODEL";

/// How many transitions the local history keeps.
///
/// A transition is written roughly per inference frame while gestures are
/// running, so 160 covered about three seconds — short enough that a
/// thirty-second recording arrived containing only its own tail, and the event
/// being investigated had already been discarded. Sized here for about half a
/// minute of continuous gesture activity.
const TOKI_DEBUG_HISTORY_LIMIT: usize = 2_000;
const TOKI_DEBUG_SNAPSHOT_MAX_BYTES: usize = 5_000_000;
const TOKI_DEBUG_CAPTURE_MAX_BYTES: usize = 16_000_000;

fn set_private_directory_permissions(path: &std::path::Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
            .map_err(|error| error.to_string())?;
    }

    Ok(())
}

fn set_private_file_permissions(path: &std::path::Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|error| error.to_string())?;
    }

    Ok(())
}

/// Where diagnostics would live, without bringing it into existence.
///
/// Asking whether diagnostics exist must not be what creates them. Only an
/// actual write should, so that a user who never enables diagnostics never
/// acquires the folder at all.
fn toki_debug_export_directory_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|error| format!("failed to resolve Toki app data: {error}"))?
        .join("diagnostics"))
}

fn toki_debug_export_directory(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let directory = toki_debug_export_directory_path(app)?;
    fs::create_dir_all(&directory)
        .map_err(|error| format!("failed to create Toki diagnostics directory: {error}"))?;
    set_private_directory_permissions(&directory)?;
    Ok(directory)
}

fn write_private_file_atomically(path: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "diagnostics path has no parent directory".to_string())?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("diagnostics");
    let temp_path = parent.join(format!(".{file_name}.{}.tmp", now_ms()));

    fs::write(&temp_path, bytes)
        .map_err(|error| format!("failed to stage Toki diagnostics: {error}"))?;
    set_private_file_permissions(&temp_path)?;

    if let Err(first_error) = fs::rename(&temp_path, path) {
        if path.exists() {
            fs::remove_file(path).map_err(|error| {
                format!("failed to replace Toki diagnostics after {first_error}: {error}")
            })?;
            fs::rename(&temp_path, path).map_err(|error| {
                format!("failed to publish Toki diagnostics after {first_error}: {error}")
            })?;
        } else {
            let _ = fs::remove_file(&temp_path);
            return Err(format!("failed to publish Toki diagnostics: {first_error}"));
        }
    }

    set_private_file_permissions(path)?;
    Ok(())
}

fn append_toki_debug_history(
    history_path: &std::path::Path,
    entries: &[serde_json::Value],
) -> Result<(), String> {
    if entries.is_empty() {
        return Ok(());
    }

    let mut lines = fs::read_to_string(history_path)
        .unwrap_or_default()
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(str::to_string)
        .collect::<Vec<_>>();

    for entry in entries {
        lines.push(
            serde_json::to_string(entry)
                .map_err(|error| format!("failed to encode Toki diagnostics history: {error}"))?,
        );
    }

    if lines.len() > TOKI_DEBUG_HISTORY_LIMIT {
        lines = lines.split_off(lines.len() - TOKI_DEBUG_HISTORY_LIMIT);
    }

    let mut body = lines.join("\n");
    body.push('\n');
    write_private_file_atomically(history_path, body.as_bytes())
}

/**
 * Where the labelled examples live.
 *
 * Beside the diagnostics rather than inside them, and deliberately not subject
 * to the rolling window the history uses. The history is a record of the last
 * few minutes and is meant to be overwritten; this is the opposite -- every row
 * is a judgement somebody made by hand about whether Toki was right, and the
 * whole value of the file is that it accumulates. Discarding the oldest rows
 * would throw away the earliest evidence of how the app behaved, which is
 * exactly what a later comparison needs.
 */
fn toki_guidance_labels_path(directory: &std::path::Path) -> PathBuf {
    directory.join("guidance-labels.ndjson")
}

/// Append one labelled example, and say how many are now kept.
///
/// Appended rather than rewritten: the file only grows, and reading it back to
/// rewrite it would get slower for exactly as long as the file is useful.
#[tauri::command]
fn append_guidance_label(
    app: tauri::AppHandle,
    label: serde_json::Value,
) -> Result<usize, String> {
    use std::io::Write as _;

    let directory = toki_debug_export_directory(&app)?;
    let path = toki_guidance_labels_path(&directory);
    let line = serde_json::to_string(&label)
        .map_err(|error| format!("failed to encode the label: {error}"))?;

    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|error| format!("failed to open the label file: {error}"))?;
    writeln!(file, "{line}").map_err(|error| format!("failed to keep the label: {error}"))?;
    drop(file);

    // Set every time rather than only on creation: a file that exists with the
    // wrong mode is the case worth fixing, and this costs nothing.
    set_private_file_permissions(&path)?;

    Ok(fs::read_to_string(&path)
        .unwrap_or_default()
        .lines()
        .filter(|line| !line.trim().is_empty())
        .count())
}

/// How many labelled examples are stored, without creating anything.
#[tauri::command]
fn guidance_label_count(app: tauri::AppHandle) -> Result<usize, String> {
    let path = toki_guidance_labels_path(&toki_debug_export_directory_path(&app)?);

    Ok(fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter(|line| !line.trim().is_empty())
        .count())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OwnWindowRegion {
    label: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// Where Toki's own opaque windows are, in display points.
///
/// The screenshot is of the whole display, so Toki's own panel is in it, and
/// the text recogniser reads the panel's own words back out as candidates.
/// Measured on a real request: the winning candidate was OCR text reading
/// "Open the profile menu." at y=119 -- Toki's own rendering of the command --
/// scoring 124.6 on exact-label plus four goal words plus a matched
/// action-object pair. It matched the request perfectly by *being* the
/// request, and it beat every real control on the screen.
///
/// The overlay is deliberately not reported. It fills the display and is
/// transparent, so its rectangle would exclude everything; what it draws is
/// handled by the caller.
///
/// Positions come back in points rather than pixels because that is the space
/// candidates live in. Dividing by the window's own scale factor rather than a
/// display's covers a window sitting on a second monitor with a different one.
#[tauri::command]
fn toki_own_window_regions(app: tauri::AppHandle) -> Vec<OwnWindowRegion> {
    let mut regions = Vec::new();

    for (label, window) in app.webview_windows() {
        if label == "overlay" {
            continue;
        }

        if !window.is_visible().unwrap_or(false) {
            continue;
        }

        let (Ok(position), Ok(size), Ok(scale)) = (
            window.outer_position(),
            window.outer_size(),
            window.scale_factor(),
        ) else {
            continue;
        };

        if scale <= 0.0 || size.width == 0 || size.height == 0 {
            continue;
        }

        regions.push(OwnWindowRegion {
            label,
            x: f64::from(position.x) / scale,
            y: f64::from(position.y) / scale,
            width: f64::from(size.width) / scale,
            height: f64::from(size.height) / scale,
        });
    }

    regions
}

fn toki_debug_capture_path(directory: &std::path::Path) -> Option<PathBuf> {
    ["latest-capture.png", "latest-capture.jpg"]
        .into_iter()
        .map(|name| directory.join(name))
        .find(|path| path.is_file())
}

fn file_modified_ms(path: &std::path::Path) -> Option<u128> {
    path.metadata()
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_millis())
}

fn build_toki_debug_export_status(app: &tauri::AppHandle) -> Result<TokiDebugExportStatus, String> {
    let directory = toki_debug_export_directory_path(app)?;
    let snapshot_path = directory.join("latest.json");
    let history_path = directory.join("history.ndjson");
    let capture_path = toki_debug_capture_path(&directory);

    Ok(TokiDebugExportStatus {
        directory: directory.display().to_string(),
        snapshot_path: snapshot_path.display().to_string(),
        history_path: history_path.display().to_string(),
        capture_path: capture_path.map(|path| path.display().to_string()),
        snapshot_exists: snapshot_path.is_file(),
        history_exists: history_path.is_file(),
        last_snapshot_modified_ms: file_modified_ms(&snapshot_path),
    })
}

#[tauri::command]
fn toki_debug_export_status(app: tauri::AppHandle) -> Result<TokiDebugExportStatus, String> {
    build_toki_debug_export_status(&app)
}

/// Delete everything diagnostics has collected.
///
/// Switching diagnostics off withdraws consent, and files gathered under the
/// old setting should not outlive it. Removing a directory that is already
/// absent is success, not an error, so turning the setting off when it was
/// never on is silent rather than noisy.
#[tauri::command]
fn clear_toki_debug_export(app: tauri::AppHandle) -> Result<TokiDebugExportStatus, String> {
    let directory = toki_debug_export_directory_path(&app)?;

    if directory.exists() {
        fs::remove_dir_all(&directory)
            .map_err(|error| format!("failed to clear Toki diagnostics: {error}"))?;
    }

    build_toki_debug_export_status(&app)
}

#[tauri::command]
fn write_toki_debug_export(
    app: tauri::AppHandle,
    request: TokiDebugExportRequest,
) -> Result<TokiDebugExportStatus, String> {
    let directory = toki_debug_export_directory(&app)?;
    let snapshot_path = directory.join("latest.json");
    let history_path = directory.join("history.ndjson");
    let snapshot_bytes = serde_json::to_vec_pretty(&request.snapshot)
        .map_err(|error| format!("failed to encode Toki diagnostics: {error}"))?;

    if snapshot_bytes.len() > TOKI_DEBUG_SNAPSHOT_MAX_BYTES {
        return Err("Toki diagnostics snapshot exceeded the 5 MB local limit".to_string());
    }

    write_private_file_atomically(&snapshot_path, &snapshot_bytes)?;
    append_toki_debug_history(&history_path, &request.history_entries)?;

    if let Some(capture) = request.capture {
        let extension = match capture.format.as_str() {
            "png" => "png",
            "jpeg" => "jpg",
            other => {
                return Err(format!(
                    "unsupported Toki diagnostics image format: {other}"
                ))
            }
        };
        let capture_bytes = general_purpose::STANDARD
            .decode(&capture.image_base64)
            .map_err(|error| format!("invalid Toki diagnostics image payload: {error}"))?;

        if capture_bytes.is_empty() || capture_bytes.len() > TOKI_DEBUG_CAPTURE_MAX_BYTES {
            return Err("Toki diagnostics image payload size is invalid".to_string());
        }
        if capture.byte_length != capture_bytes.len() {
            return Err(format!(
                "Toki diagnostics image length mismatch for capture at {}",
                capture.captured_at
            ));
        }

        let capture_path = directory.join(format!("latest-capture.{extension}"));
        write_private_file_atomically(&capture_path, &capture_bytes)?;
        let stale_capture_path = directory.join(if extension == "png" {
            "latest-capture.jpg"
        } else {
            "latest-capture.png"
        });
        if stale_capture_path.is_file() {
            let _ = fs::remove_file(stale_capture_path);
        }
    }

    build_toki_debug_export_status(&app)
}

#[tauri::command]
fn collect_screen_candidates(
    request: ScreenCandidateRequest,
) -> Result<ScreenCandidateResult, String> {
    if auto_smoke_logs_enabled() {
        eprintln!("toki auto real smoke: collect_screen_candidates start");
    }

    #[cfg(target_os = "macos")]
    {
        let accessibility_result = collect_macos_accessibility_candidates(&request);
        let vision_result = collect_macos_vision_candidates(request);
        let result = if accessibility_result.candidates.is_empty() {
            if vision_result.candidates.is_empty() {
                ScreenCandidateResult {
                    candidates: Vec::new(),
                    candidate_source: "macos-vision-ocr",
                    candidate_error: Some(
                        [
                            accessibility_result.candidate_error,
                            vision_result.candidate_error,
                        ]
                        .into_iter()
                        .flatten()
                        .collect::<Vec<_>>()
                        .join(" | "),
                    ),
                }
            } else {
                let candidate_error = [
                    accessibility_result.candidate_error,
                    vision_result.candidate_error,
                ]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(" | ");

                ScreenCandidateResult {
                    candidates: vision_result.candidates,
                    candidate_source: "macos-vision-ocr",
                    candidate_error: if candidate_error.is_empty() {
                        None
                    } else {
                        Some(candidate_error)
                    },
                }
            }
        } else {
            let has_vision_candidates = !vision_result.candidates.is_empty();
            let mut candidates = accessibility_result.candidates;
            candidates.extend(vision_result.candidates);

            ScreenCandidateResult {
                candidates,
                candidate_source: if has_vision_candidates {
                    "fused"
                } else {
                    "macos-accessibility"
                },
                candidate_error: vision_result.candidate_error,
            }
        };

        if auto_smoke_logs_enabled() {
            eprintln!(
                "toki auto real smoke: collect_screen_candidates done candidates={}",
                result.candidates.len()
            );
        }

        return Ok(result);
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = request;

        Ok(ScreenCandidateResult {
            candidates: Vec::new(),
            candidate_source: "unsupported",
            candidate_error: Some(
                "live screen candidates are currently implemented with macOS Vision OCR"
                    .to_string(),
            ),
        })
    }
}

#[tauri::command]
fn hide_settings_window(app: tauri::AppHandle) -> Result<(), String> {
    let Some(window) = app.get_webview_window("settings") else {
        return Err("settings window not found".to_string());
    };

    apply_top_utility_mode(&window, "hidden", false)
}

/// Resize the panel to fit whatever it is currently showing.
///
/// Each tab needs a different amount of room -- Voice is a button and a switch,
/// Setup is two key fields, two switches and the update controls. A window
/// fixed at the tallest leaves the shortest tab sitting above a slab of empty
/// black, which is exactly how it looked before this existed.
///
/// Only the height moves. The panel hangs from the top edge, so its position
/// and width are unaffected and it stays centred under the notch.
/// Show the settings window, creating focus on it if it is already open.
///
/// Opened from the gear in the notch panel and from the tray. Both matter: the
/// panel is not always on screen, and a menu bar app with no Dock icon has no
/// other way in.
#[tauri::command]
fn open_settings_window(app: tauri::AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("preferences")
        .ok_or_else(|| "settings window is not available".to_string())?;

    window.show().map_err(|error| error.to_string())?;
    window.unminimize().ok();
    window.set_focus().map_err(|error| error.to_string())
}

#[tauri::command]
fn set_top_utility_height(app: tauri::AppHandle, height: f64) -> Result<(), String> {
    let window = app
        .get_webview_window("settings")
        .ok_or_else(|| "settings window is not available".to_string())?;

    // Clamped rather than trusted. The value is measured in the webview, and a
    // layout mid-transition can report something absurd; a window taller than
    // the display cannot be dismissed.
    let clamped = height.clamp(120.0, TOP_UTILITY_MAX_HEIGHT);

    position_top_utility(&window, TOP_UTILITY_EXPANDED_WIDTH, clamped)
}

#[tauri::command]
fn set_top_utility_mode(
    app: tauri::AppHandle,
    request: TopUtilityModeRequest,
) -> Result<(), String> {
    let Some(window) = app.get_webview_window("settings") else {
        return Err("settings window not found".to_string());
    };

    apply_top_utility_mode(&window, &request.mode, request.focus.unwrap_or(false))
}

fn show_settings_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("settings") {
        let _ = apply_top_utility_mode(&window, "expanded", true);
    }
}

fn emit_overlay_command(app: &tauri::AppHandle, payload: OverlayCommandPayload) {
    if let Err(error) = app.emit_to("overlay", "toki://overlay-command", payload) {
        eprintln!("failed to emit overlay command: {error}");
    }
}

/// Open the typing box, and put the panel where it can be typed into.
///
/// The panel is shown and focused first: a text field in a window that is not
/// key takes no keystrokes, and somebody who has just double-tapped is already
/// typing.
fn open_text_command(app: &tauri::AppHandle, source: &'static str) {
    show_settings_window(app);

    if let Err(error) = app.emit_to(
        "settings",
        "toki://open-text-command",
        OpenTextCommandPayload { source },
    ) {
        eprintln!("failed to open the typing box: {error}");
    }
}

#[cfg(target_os = "macos")]
fn start_native_voice_key_monitor(app: tauri::AppHandle) {
    if !macos_listen_event_is_trusted() {
        eprintln!(
            "toki voice shortcut: Input Monitoring is missing; requesting access for Right Option hold-to-talk"
        );
        if !macos_request_listen_event_access() {
            eprintln!(
                "toki voice shortcut: Input Monitoring remains unavailable; enable Toki in Privacy & Security > Input Monitoring, then relaunch"
            );
        }
    }

    thread::spawn(move || {
        let mut mode = ShortcutMode::Idle;
        // When the current hold began, and when the last tap ended. Both are
        // needed to tell speech from a tap, and one tap from two.
        let mut voice_started_at: Option<Instant> = None;
        let mut last_tap_at: Option<Instant> = None;

        loop {
            thread::sleep(Duration::from_millis(NATIVE_VOICE_KEY_POLL_MS));

            let next = next_shortcut_mode(
                mode,
                native_cursor::right_option_down(),
                native_cursor::command_down(),
            );

            if next == mode {
                continue;
            }

            // Leaving whatever was happening, before starting anything else.
            match mode {
                ShortcutMode::Voice => {
                    VOICE_SHORTCUT_HELD.store(false, Ordering::SeqCst);

                    if next == ShortcutMode::Circle {
                        // Not submitted. Reaching for a second key is not
                        // somebody finishing a sentence, and sending whatever
                        // was said in the meantime would act on half a thought.
                        eprintln!("toki shortcut: Command added, listening cancelled");
                        emit_overlay_command(&app, OverlayCommandPayload::StopVoiceListening);
                        last_tap_at = None;
                    } else {
                        let released_at = Instant::now();
                        let held_ms = voice_started_at
                            .map(|started| released_at.duration_since(started).as_millis())
                            .unwrap_or(u128::MAX);
                        let since_previous_tap_ms = last_tap_at
                            .map(|tapped| released_at.duration_since(tapped).as_millis());

                        match classify_talk_release(held_ms, since_previous_tap_ms) {
                            TalkRelease::Submit => {
                                eprintln!("toki shortcut: Right Option released");
                                emit_overlay_command(
                                    &app,
                                    OverlayCommandPayload::SubmitVoiceListening,
                                );
                                last_tap_at = None;
                            }
                            TalkRelease::Tap => {
                                // Nothing is sent. A quarter of a second holds
                                // no sentence, and this may be the first half
                                // of a double tap.
                                eprintln!("toki shortcut: Right Option tapped");
                                emit_overlay_command(
                                    &app,
                                    OverlayCommandPayload::StopVoiceListening,
                                );
                                last_tap_at = Some(released_at);
                            }
                            TalkRelease::DoubleTap => {
                                eprintln!("toki shortcut: Right Option tapped twice, typing");
                                emit_overlay_command(
                                    &app,
                                    OverlayCommandPayload::StopVoiceListening,
                                );
                                open_text_command(&app, "hotkey");
                                // Spent. A third tap starts a new pair rather
                                // than opening the box again.
                                last_tap_at = None;
                            }
                        }
                    }

                    voice_started_at = None;
                }
                ShortcutMode::Circle => {
                    eprintln!("toki shortcut: circle finished");
                    emit_overlay_command(&app, OverlayCommandPayload::EndCircleSelect);
                }
                ShortcutMode::Idle => {}
            }

            match next {
                ShortcutMode::Voice => {
                    voice_started_at = Some(Instant::now());

                    if !VOICE_SHORTCUT_HELD.swap(true, Ordering::SeqCst) {
                        eprintln!("toki shortcut: Right Option pressed");
                        emit_overlay_command(
                            &app,
                            OverlayCommandPayload::StartVoiceListening { source: "hotkey" },
                        );
                    }
                }
                ShortcutMode::Circle => {
                    eprintln!("toki shortcut: Command + Right Option, circling");
                    emit_overlay_command(&app, OverlayCommandPayload::StartCircleSelect);
                }
                ShortcutMode::Idle => {}
            }

            mode = next;
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn start_native_voice_key_monitor(_app: tauri::AppHandle) {}

fn emit_native_click(app: &tauri::AppHandle, payload: NativeClickEvent) {
    if let Err(error) = app.emit_to("overlay", "toki://native-click", payload) {
        eprintln!("failed to emit native click: {error}");
    }
}

fn emit_native_cursor(app: &tauri::AppHandle, payload: NativeCursorPosition) {
    if let Err(error) = app.emit_to("overlay", "toki://native-cursor", payload) {
        eprintln!("failed to emit native cursor: {error}");
    }
}

#[cfg(target_os = "macos")]
fn start_native_cursor_monitor(app: tauri::AppHandle) {
    thread::spawn(move || {
        let mut last_position: Option<(f64, f64)> = None;

        loop {
            thread::sleep(Duration::from_millis(NATIVE_CURSOR_POLL_MS));

            let Ok((x, y)) = native_cursor::cursor_position() else {
                continue;
            };

            let should_emit = match last_position {
                None => true,
                Some((last_x, last_y)) => (x - last_x).abs() >= 1.5 || (y - last_y).abs() >= 1.5,
            };

            if !should_emit {
                continue;
            }

            last_position = Some((x, y));

            emit_native_cursor(
                &app,
                NativeCursorPosition {
                    x,
                    y,
                    source: "native-macos-coregraphics-stream",
                },
            );
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn start_native_cursor_monitor(_app: tauri::AppHandle) {}

#[cfg(target_os = "macos")]
fn start_native_click_monitor(app: tauri::AppHandle, monitor_state: Arc<NativeClickMonitorState>) {
    thread::spawn(move || {
        let mut was_down = false;

        loop {
            thread::sleep(Duration::from_millis(NATIVE_CLICK_POLL_MS));

            if !monitor_state.armed.load(Ordering::SeqCst) {
                was_down = false;
                continue;
            }

            let is_down = native_cursor::left_mouse_button_down();

            if is_down && !was_down {
                match native_cursor::cursor_position() {
                    Ok((x, y)) => emit_native_click(
                        &app,
                        NativeClickEvent {
                            x,
                            y,
                            button: "left",
                            timestamp_ms: now_ms(),
                            source: "native-macos-coregraphics",
                        },
                    ),
                    Err(error) => eprintln!("native click monitor cursor error: {error}"),
                }
            }

            was_down = is_down;
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn start_native_click_monitor(
    _app: tauri::AppHandle,
    _monitor_state: Arc<NativeClickMonitorState>,
) {
}

#[tauri::command]
fn native_click_monitor_set_armed(
    request: NativeClickMonitorRequest,
    monitor_state: State<'_, Arc<NativeClickMonitorState>>,
) -> NativeClickMonitorStatus {
    #[cfg(target_os = "macos")]
    {
        monitor_state.armed.store(request.armed, Ordering::SeqCst);

        return NativeClickMonitorStatus {
            armed: request.armed,
            supported: true,
            source: "native-macos-coregraphics",
        };
    }

    #[cfg(not(target_os = "macos"))]
    {
        monitor_state.armed.store(false, Ordering::SeqCst);

        NativeClickMonitorStatus {
            armed: false,
            supported: false,
            source: "unsupported",
        }
    }
}

#[tauri::command]
fn native_voice_capture_status(
    store: State<'_, Mutex<VoiceCaptureStore>>,
) -> Result<VoiceCaptureStatus, String> {
    let store = store
        .lock()
        .map_err(|_| "voice capture state is poisoned".to_string())?;

    if let Some(session) = &store.active_session {
        return Ok(VoiceCaptureStatus {
            status: "capturing",
            session_id: Some(session.id.clone()),
            started_at_ms: Some(session.started_at_ms),
            sample_rate: Some(session.sample_rate),
            channels: Some(session.channels),
            device_name: session.device_name.clone(),
            message: "Native microphone capture is recording.".to_string(),
        });
    }

    Ok(VoiceCaptureStatus {
        status: "idle",
        session_id: None,
        started_at_ms: None,
        sample_rate: None,
        channels: None,
        device_name: None,
        message: "Native microphone capture is idle.".to_string(),
    })
}

#[tauri::command]
fn native_voice_capture_start(
    store: State<'_, Mutex<VoiceCaptureStore>>,
) -> Result<VoiceCaptureStartResult, String> {
    let mut store = store
        .lock()
        .map_err(|_| "voice capture state is poisoned".to_string())?;
    if let Some(session) = store.active_session.take() {
        stop_voice_capture_session(session);
    }

    let started_at_ms = now_ms();
    let session_id = format!("voice-{started_at_ms}");
    let (stream_info, samples, stop_sender, worker) = start_native_voice_worker()?;

    store.active_session = Some(VoiceCaptureSession {
        id: session_id.clone(),
        started_at_ms,
        sample_rate: stream_info.sample_rate,
        channels: stream_info.channels,
        device_name: stream_info.device_name.clone(),
        samples,
        stop_sender,
        worker: Some(worker),
    });

    Ok(VoiceCaptureStartResult {
        session_id,
        started_at_ms,
        sample_rate: stream_info.sample_rate,
        channels: stream_info.channels,
        device_name: stream_info.device_name,
        status: "capturing",
    })
}

#[tauri::command]
fn native_voice_capture_stop(
    store: State<'_, Mutex<VoiceCaptureStore>>,
) -> Result<VoiceCaptureStopResult, String> {
    let mut store = store
        .lock()
        .map_err(|_| "voice capture state is poisoned".to_string())?;
    let Some(session) = store.active_session.take() else {
        return Err("no active native voice capture session".to_string());
    };
    let stopped_at_ms = now_ms();
    let VoiceCaptureSession {
        id,
        started_at_ms,
        sample_rate,
        channels,
        device_name,
        samples,
        stop_sender,
        mut worker,
    } = session;
    let _ = stop_sender.send(());
    if let Some(worker) = worker.take() {
        let _ = worker.join();
    }

    let recorded_samples = samples
        .lock()
        .map_err(|_| "voice capture sample buffer is poisoned".to_string())?
        .clone();
    let wav_bytes = encode_wav_i16(&recorded_samples, sample_rate, channels);
    let audio_base64 = general_purpose::STANDARD.encode(&wav_bytes);

    Ok(VoiceCaptureStopResult {
        session_id: id,
        started_at_ms,
        stopped_at_ms,
        duration_ms: stopped_at_ms.saturating_sub(started_at_ms),
        byte_length: wav_bytes.len(),
        sample_rate,
        channels,
        device_name,
        audio_base64,
        format: "audio/wav",
        status: "stopped",
    })
}

#[tauri::command]
fn native_voice_capture_reset(store: State<'_, Mutex<VoiceCaptureStore>>) -> Result<(), String> {
    let mut store = store
        .lock()
        .map_err(|_| "voice capture state is poisoned".to_string())?;

    if let Some(session) = store.active_session.take() {
        stop_voice_capture_session(session);
    }

    Ok(())
}

/// Resolve a helper executable that an operator has deliberately named.
///
/// Toki used to *search* for its helper binaries: the guidance CLI in
/// `~/.local/bin`, `~/.npm-global/bin`, `/opt/homebrew/bin` and `PATH`; the
/// local Whisper build in `~/tools/whisper.cpp` and `PATH`. Those locations are
/// writable without sudo, and macOS attributes permissions to the responsible
/// process -- so anything Toki launched ran inside Toki's camera, microphone,
/// and screen-recording grants. Any program running as the user could drop a
/// file with the right name into one of them and have its own code read the
/// screen, a privilege it could never have obtained directly.
///
/// Searching is the vulnerability, not the specific directories. Renaming the
/// binary changes nothing, and validating whatever a search turned up is not a
/// fix either -- these tools ship as unsigned scripts, so a signature
/// requirement would reject the real one and teach us to relax the check.
///
/// So nothing is searched for. The operator names an absolute path or the
/// feature does not exist. A GUI application launched from Finder inherits no
/// environment, so these variables are absent for every ordinary user and both
/// paths are unreachable by construction -- the same mechanism that made the
/// old `OPENAI_API_KEY` lookup fail for everyone, used deliberately this time.
fn resolve_operator_binary(env_name: &str, purpose: &str) -> Result<PathBuf, String> {
    // Stored setting first, environment second. Requiring the environment alone
    // repeated the mistake this codebase already fixed once for the API key: a
    // GUI application launched from Finder inherits no environment, so a value
    // that works from a terminal is simply absent the rest of the time. The
    // security property that matters is that nothing is *searched for* -- an
    // operator naming a path in Settings is as deliberate as exporting it.
    //
    // The route belongs to the caller, not to this function.
    //
    // This said "Toki's Preferences" -- a window that no longer exists. The
    // repair named the Speech tab instead, which is right for the Whisper paths
    // and wrong for the developer CLI, whose path has no field anywhere in the
    // interface. Both versions confidently sent someone to look for something
    // that was not there.
    //
    // So the caller supplies the route it actually has, and a caller with no
    // route says so rather than inventing one.
    let configured = read_stored_setting(env_name)
        .or_else(|| std::env::var(env_name).ok())
        .ok_or_else(|| format!("{purpose} is not configured."))?;

    let candidate = PathBuf::from(configured.trim());

    // A relative path resolves against Toki's working directory, which
    // reintroduces exactly the ambiguity this function exists to remove.
    if !candidate.is_absolute() {
        return Err(format!(
            "{env_name} must be an absolute path, not {}",
            candidate.display()
        ));
    }

    if !candidate.is_file() {
        return Err(format!(
            "{env_name} does not point at a file: {}",
            candidate.display()
        ));
    }

    Ok(candidate)
}

/// Looking at the screen, through Gemini.
///
/// This replaces starting a coding agent to read a screenshot off disk. That
/// worked and cost six or seven seconds a step, which is a person standing
/// still waiting to be told what to click; it also had to be installed, and it
/// had to be lent Toki's screen-recording grant to do its job.
///
/// In Rust rather than in the webview, for two reasons. The window's security
/// policy only permits it to talk to this process, so it cannot reach Google at
/// all -- and it should not hold the key, because everything the webview knows
/// can reach a log line, an error string, or a diagnostics export.
const GEMINI_ENDPOINT: &str = "https://generativelanguage.googleapis.com/v1beta/models";

/// Chosen by measurement, not by tier name.
///
/// The obvious default from memory, `gemini-2.0-flash`, has been shut down: it
/// answers 404, which reads as a bad key rather than as a retired model.
///
/// Between the two live candidates, measured on a real screenshot with known
/// button positions: `gemini-3.6-flash` took 2.6s to 21s and exhausted the free
/// tier's per-minute quota after three questions. `gemini-3.5-flash-lite` took
/// 1.3s to 2.0s, located every control to within a pixel, and classified the
/// destructive action correctly every time.
///
/// Lite is a little quicker to call something risky than it needs to be -- one
/// run in five asked for confirmation on a harmless export. That is the safe
/// direction to be wrong in, and the wrong direction never appeared.
const GEMINI_DEFAULT_MODEL: &str = "gemini-3.5-flash-lite";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GeminiVisionRequest {
    image_base64: String,
    image_format: String,
    prompt: String,
    output_schema: String,
    model: Option<String>,
    timeout_ms: Option<u64>,
}

/// Strip a JSON Schema down to what Gemini accepts.
///
/// It takes an OpenAPI subset, not full JSON Schema. `$schema`,
/// `additionalProperties`, `minimum` and friends are rejected outright rather
/// than ignored, so leaving them in turns a working schema into a 400 over a
/// field nobody was relying on.
///
/// Worth the conversion rather than asking in prose: a shape the API enforces
/// cannot drift, and every guidance failure this app has had to debug came from
/// a model returning the right answer in the wrong shape.
fn to_gemini_schema(schema: &serde_json::Value) -> Option<serde_json::Value> {
    let object = schema.as_object()?;

    /*
     * "This or null", written as a choice rather than as a list of types.
     *
     * Gemini has no union. It spells optional-object as a flag on the object,
     * so an `anyOf` has to be collapsed into its one real branch plus
     * `nullable`.
     *
     * Missing this does not fail loudly. It returns an empty schema for
     * whichever field uses `anyOf`, which in Toki's contract is `target` -- the
     * only field that matters. Everything else stays enforced, so risk and
     * confidence arrive well formed while the coordinates come back as
     * `centerX` one call, `box` the next, and absent the call after that. It
     * reads as the model being unreliable rather than as never having been
     * told.
     */
    if let Some(branches) = object
        .get("anyOf")
        .or_else(|| object.get("oneOf"))
        .and_then(|value| value.as_array())
    {
        let real: Vec<&serde_json::Value> = branches
            .iter()
            .filter(|branch| branch["type"].as_str() != Some("null"))
            .collect();
        let nullable = real.len() < branches.len();

        // More than one real branch cannot be expressed. Dropping the
        // constraint is safer than picking a branch and forbidding a valid
        // answer.
        if real.len() != 1 {
            return None;
        }

        let mut collapsed = to_gemini_schema(real[0])?;

        if nullable {
            if let Some(map) = collapsed.as_object_mut() {
                map.insert("nullable".to_string(), serde_json::Value::Bool(true));
            }
        }

        return Some(collapsed);
    }

    let mut out = serde_json::Map::new();

    for key in ["type", "description", "enum", "nullable", "format"] {
        if let Some(value) = object.get(key) {
            out.insert(key.to_string(), value.clone());
        }
    }

    // Gemini spells "object or null" as a flag, not as a list of types.
    if let Some(types) = object.get("type").and_then(|value| value.as_array()) {
        let first = types
            .iter()
            .find(|entry| entry.as_str() != Some("null"))
            .cloned()
            .unwrap_or_else(|| serde_json::Value::String("string".to_string()));
        out.insert("type".to_string(), first);

        if types.iter().any(|entry| entry.as_str() == Some("null")) {
            out.insert("nullable".to_string(), serde_json::Value::Bool(true));
        }
    }

    if let Some(properties) = object.get("properties").and_then(|value| value.as_object()) {
        let converted: serde_json::Map<String, serde_json::Value> = properties
            .iter()
            .filter_map(|(name, value)| {
                to_gemini_schema(value).map(|converted| (name.clone(), converted))
            })
            .collect();
        out.insert(
            "properties".to_string(),
            serde_json::Value::Object(converted),
        );
    }

    if let Some(items) = object.get("items") {
        if let Some(converted) = to_gemini_schema(items) {
            out.insert("items".to_string(), converted);
        }
    }

    if let Some(required) = object.get("required").and_then(|value| value.as_array()) {
        out.insert(
            "required".to_string(),
            serde_json::Value::Array(required.clone()),
        );
    }

    Some(serde_json::Value::Object(out))
}

/// How long to wait before asking a second time.
///
/// Long enough that a radio which is mid-handover has finished, short enough
/// that nobody perceives it as a pause on top of the answer itself.
const GEMINI_TRANSPORT_RETRY_DELAY: Duration = Duration::from_millis(250);

/// What actually went wrong, rather than which address it went wrong at.
///
/// A request that fails to send reports itself as "error sending request for
/// url (https://...)" -- the whole endpoint, which is the one part nobody
/// needs, and long enough that a notch showing the message cut the sentence off
/// before it reached anything useful. Worse, that text is identical whether the
/// name did not resolve, the connection was refused, the network vanished
/// mid-request, or it simply took too long. Four different problems, four
/// different things to do about them, one indistinguishable sentence.
///
/// The reason is there; it is one level down, in the cause, and printing the
/// error prints only the outermost layer. So this asks the error what kind it
/// is first, and otherwise reaches for the deepest cause it can rather than the
/// shallowest.
///
/// Shared by every outbound request rather than written per call site, because
/// the next one to fail will be a different one.
/// Whether asking again is worth somebody's time.
///
/// Everything except a timeout is: a refused connection, a name that did not
/// resolve, a socket the network closed underneath the request. None of those
/// mean the question was wrong, and a second attempt a moment later usually
/// carries it.
///
/// A timeout is the exception. The wait has already happened, and repeating it
/// spends the same wait again on the same stuck request.
fn should_retry_send(error: &reqwest::Error) -> bool {
    !error.is_timeout()
}

fn describe_send_failure(what: &str, error: &reqwest::Error) -> String {
    if error.is_timeout() {
        return format!("{what} took too long to answer.");
    }

    if error.is_connect() {
        return format!("Could not connect to {what}. Check the network.");
    }

    let mut deepest: Option<String> = None;
    let mut cause = std::error::Error::source(error);

    while let Some(current) = cause {
        deepest = Some(current.to_string());
        cause = current.source();
    }

    match deepest {
        Some(reason) => format!("Could not reach {what}: {reason}."),
        None => format!("Could not reach {what}."),
    }
}

fn run_gemini_vision_request(
    request: GeminiVisionRequest,
) -> Result<VisionResponse, String> {
    if !matches!(request.image_format.as_str(), "png" | "jpeg") {
        return Err("Gemini vision image format must be png or jpeg.".to_string());
    }
    if request.prompt.trim().is_empty() {
        return Err("Gemini vision prompt is empty.".to_string());
    }

    let key = resolve_gemini_api_key()?;
    let model = request
        .model
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(GEMINI_DEFAULT_MODEL)
        .to_string();

    // A schema that will not parse is dropped rather than sent. Gemini rejects
    // a malformed one outright, and losing the shape constraint is a worse
    // answer than losing the whole request.
    let schema = serde_json::from_str::<serde_json::Value>(request.output_schema.trim())
        .ok()
        .as_ref()
        .and_then(to_gemini_schema);

    let mut generation_config = serde_json::json!({
        "temperature": 0,
        "responseMimeType": "application/json",
        /*
         * As little deliberation as the model allows.
         *
         * Measured on a real screenshot at the default setting: 4.5s, 6.5s and
         * 13.2s for three questions. Somebody is stood still in front of their
         * own screen for all of that, waiting to be told where to click, and
         * the 13 second case is worse than the CLI this replaced.
         *
         * The task does not need deliberation. It is "point at the control that
         * matches this sentence", which is recognition, not reasoning. Thinking
         * cannot be switched off entirely on these models; minimal is the floor.
         */
        "thinkingConfig": { "thinkingLevel": "minimal" },
    });

    if let Some(schema) = schema {
        generation_config["responseSchema"] = schema;
    }

    let body = serde_json::json!({
        "contents": [{
            "parts": [
                { "text": request.prompt },
                {
                    "inline_data": {
                        "mime_type": if request.image_format == "jpeg" {
                            "image/jpeg"
                        } else {
                            "image/png"
                        },
                        "data": request.image_base64,
                    }
                }
            ]
        }],
        "generationConfig": generation_config,
    });

    let timeout = Duration::from_millis(request.timeout_ms.unwrap_or(25_000).clamp(5_000, 60_000));
    let started = Instant::now();

    let client = reqwest::blocking::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|error| format!("Could not start the Gemini client: {error}"))?;

    let url = format!("{GEMINI_ENDPOINT}/{model}:generateContent");
    let send = || {
        client
            .post(&url)
            // In a header, not the query string. A key in a URL ends up in
            // server logs, in proxies, and in anything that records where a
            // request went.
            .header("x-goog-api-key", key.as_str())
            .json(&body)
            .send()
    };

    /*
     * One retry, and only for a connection that never carried the question.
     *
     * A send that fails before the request is on the wire is not a bad key, a
     * wrong model or a badly formed schema -- it is a network changing
     * underneath the app, a Wi-Fi radio waking, or a connection the operating
     * system closed while it was idle. All of those succeed immediately on a
     * second attempt, and the alternative is telling somebody stood in front of
     * their own screen that guidance is unavailable because of a blip they
     * never saw.
     *
     * Deliberately not retried after a timeout. The budget is already spent, so
     * asking again means standing there for a second full timeout to be told
     * the same thing.
     */
    let response = match send() {
        Ok(response) => response,
        Err(error) if !should_retry_send(&error) => {
            return Err(describe_send_failure("Gemini", &error));
        }
        Err(_) => {
            thread::sleep(GEMINI_TRANSPORT_RETRY_DELAY);
            send().map_err(|error| describe_send_failure("Gemini", &error))?
        }
    };

    let status = response.status();

    if !status.is_success() {
        // The free tier allows only a few questions a minute, and running into
        // that is a wait rather than a fault. Reported as "unavailable" it
        // sends somebody to check a key that is working perfectly well.
        if status.as_u16() == 429 {
            return Err(
                "That was too many questions at once for the free tier. Give it a \
                 minute and ask again."
                    .to_string(),
            );
        }

        let detail = response.text().unwrap_or_default();
        let detail: String = detail.chars().take(200).collect();

        // 404 here means a retired model, not a bad key, and saying "Gemini
        // refused" without the number sends somebody to check their key.
        return Err(format!("Gemini returned {status}: {detail}"));
    }

    let payload: serde_json::Value = response
        .json()
        .map_err(|error| format!("Gemini sent something unreadable: {error}"))?;

    let text = payload["candidates"][0]["content"]["parts"]
        .as_array()
        .map(|parts| {
            parts
                .iter()
                .filter_map(|part| part["text"].as_str())
                .collect::<String>()
        })
        .unwrap_or_default();

    if text.trim().is_empty() {
        // A blocked or empty candidate. Handing "" to a parser produces
        // whatever the parser makes of it, which is never the real reason.
        let reason = payload["candidates"][0]["finishReason"]
            .as_str()
            .or_else(|| payload["promptFeedback"]["blockReason"].as_str())
            .unwrap_or("no content");

        return Err(format!("Gemini returned nothing ({reason})."));
    }

    Ok(VisionResponse {
        raw_answer: text,
        provider_name: format!("gemini:{model}"),
        duration_ms: started.elapsed().as_millis(),
    })
}

#[tauri::command]
async fn request_gemini_vision_guidance(
    request: GeminiVisionRequest,
) -> Result<VisionResponse, String> {
    tauri::async_runtime::spawn_blocking(move || run_gemini_vision_request(request))
        .await
        .map_err(|error| format!("Gemini vision worker failed: {error}"))?
}

/// Keychain coordinates for the user's API key.
///
/// The service name is the bundle identifier so the entry is attributable in
/// Keychain Access, and so a user can find and remove it without our help.
/// Operator-configured paths, kept beside the API key.
///
/// These are not secrets -- they are filesystem paths the user chose. They live
/// in the Keychain only because it is the store this app already has, and it
/// keeps the "nothing is searched for" property intact: a value is present
/// because someone typed it, never because a directory was scanned.
#[cfg(target_os = "macos")]
fn read_stored_setting(name: &str) -> Option<String> {
    cached_keychain_read(name)
}

#[cfg(not(target_os = "macos"))]
fn read_stored_setting(_name: &str) -> Option<String> {
    None
}

#[tauri::command]
fn operator_setting_status(name: String) -> Option<String> {
    read_stored_setting(&name)
}

#[tauri::command]
fn set_operator_setting(name: String, value: String) -> Result<(), String> {
    let trimmed = value.trim();

    #[cfg(target_os = "macos")]
    {
        if trimmed.is_empty() {
            return cached_keychain_write(&name, None);
        }

        // Refuse a relative path here rather than at use time, so the mistake is
        // reported while the user is looking at the field.
        if !std::path::Path::new(trimmed).is_absolute() {
            return Err("Enter an absolute path.".to_string());
        }

        cached_keychain_write(&name, Some(trimmed.to_string()))
            .map_err(|error| format!("Could not save the setting: {error}"))
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = trimmed;
        Err("Storing settings is only supported on macOS.".to_string())
    }
}

const OPENAI_KEYCHAIN_SERVICE: &str = "app.toki.desktop";
const OPENAI_KEYCHAIN_ACCOUNT: &str = "openai-api-key";

#[cfg(target_os = "macos")]
fn read_stored_openai_api_key() -> Option<String> {
    cached_keychain_read(OPENAI_KEYCHAIN_ACCOUNT)
}

#[cfg(not(target_os = "macos"))]
fn read_stored_openai_api_key() -> Option<String> {
    None
}

/// The key a transcription request should use.
///
/// The Keychain comes first because it is the only source an app launched from
/// Finder can actually read: a double-clicked app inherits no shell
/// environment, so the variable that works from a terminal is simply absent for
/// every ordinary user. The environment is kept as a fallback so the existing
/// terminal-launched development flow and the QA probe binaries keep working.
fn resolve_openai_api_key() -> Result<String, String> {
    if let Some(key) = read_stored_openai_api_key() {
        return Ok(key);
    }

    std::env::var("OPENAI_API_KEY")
        .ok()
        .map(|key| key.trim().to_string())
        .filter(|key| !key.is_empty())
        .ok_or_else(|| {
            "No OpenAI API key is stored. Add one in Toki's settings to use voice."
                .to_string()
        })
}

/// What the settings UI is allowed to know about the stored key.
///
/// Deliberately not the key. The UI needs to answer "is one saved" and "is it
/// the one I meant", and the last four characters answer the second without
/// handing the secret back across the bridge, where it could reach a log, a
/// diagnostics snapshot, or an error string.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenAiKeyStatus {
    stored: bool,
    available: bool,
    source: &'static str,
    hint: Option<String>,
}

fn openai_key_hint(key: &str) -> Option<String> {
    let visible: String = key.chars().rev().take(4).collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    if visible.is_empty() {
        None
    } else {
        Some(format!("…{visible}"))
    }
}

fn build_openai_key_status() -> OpenAiKeyStatus {
    if let Some(key) = read_stored_openai_api_key() {
        return OpenAiKeyStatus {
            stored: true,
            available: true,
            source: "keychain",
            hint: openai_key_hint(&key),
        };
    }

    match std::env::var("OPENAI_API_KEY") {
        Ok(key) if !key.trim().is_empty() => OpenAiKeyStatus {
            stored: false,
            available: true,
            source: "environment",
            hint: openai_key_hint(key.trim()),
        },
        _ => OpenAiKeyStatus {
            stored: false,
            available: false,
            source: "none",
            hint: None,
        },
    }
}

#[tauri::command]
fn openai_api_key_status() -> OpenAiKeyStatus {
    build_openai_key_status()
}

#[tauri::command]
fn set_openai_api_key(key: String) -> Result<OpenAiKeyStatus, String> {
    let trimmed = key.trim();

    if trimmed.is_empty() {
        return Err("An API key is required.".to_string());
    }

    // A length floor catches the common paste accidents -- a truncated
    // selection, or the label rather than the value. Deliberately no prefix
    // check: OpenAI has shipped several key formats and rejecting an
    // unfamiliar but valid one is worse than letting the API say no.
    if trimmed.len() < 20 {
        return Err("That does not look like a complete API key.".to_string());
    }

    #[cfg(target_os = "macos")]
    {
        cached_keychain_write(OPENAI_KEYCHAIN_ACCOUNT, Some(trimmed.to_string()))
            .map_err(|error| format!("Could not save the API key: {error}"))?;
        Ok(build_openai_key_status())
    }

    #[cfg(not(target_os = "macos"))]
    {
        Err("Storing an API key is only supported on macOS.".to_string())
    }
}

#[tauri::command]
fn clear_openai_api_key() -> Result<OpenAiKeyStatus, String> {
    #[cfg(target_os = "macos")]
    {
        cached_keychain_write(OPENAI_KEYCHAIN_ACCOUNT, None)
            .map_err(|error| format!("Could not remove the API key: {error}"))?;
        Ok(build_openai_key_status())
    }

    #[cfg(not(target_os = "macos"))]
    {
        Ok(build_openai_key_status())
    }
}

const GEMINI_KEYCHAIN_ACCOUNT: &str = "gemini-api-key";

#[cfg(target_os = "macos")]
fn read_stored_gemini_api_key() -> Option<String> {
    cached_keychain_read(GEMINI_KEYCHAIN_ACCOUNT)
}

#[cfg(not(target_os = "macos"))]
fn read_stored_gemini_api_key() -> Option<String> {
    None
}

/// The key a guidance request should use.
///
/// Keychain first, environment second, for the reason the OpenAI key has the
/// same order: an app launched from Finder inherits no shell environment, so a
/// variable that works from a terminal is absent for every ordinary user.
///
/// The message names the free tier deliberately. "No vision credentials" is
/// true and useless, and the entire reason for choosing this provider is that
/// a key costs nothing -- so the error says where to get one.
fn resolve_gemini_api_key() -> Result<String, String> {
    if let Some(key) = read_stored_gemini_api_key() {
        return Ok(key);
    }

    ["GEMINI_API_KEY", "GOOGLE_API_KEY"]
        .into_iter()
        .find_map(|name| {
            std::env::var(name)
                .ok()
                .map(|key| key.trim().to_string())
                .filter(|key| !key.is_empty())
        })
        .ok_or_else(|| {
            "No Gemini API key is stored. Create one free at aistudio.google.com/apikey, \
             then add it in Toki's settings."
                .to_string()
        })
}

fn build_gemini_key_status() -> OpenAiKeyStatus {
    if let Some(key) = read_stored_gemini_api_key() {
        return OpenAiKeyStatus {
            stored: true,
            available: true,
            source: "keychain",
            hint: openai_key_hint(&key),
        };
    }

    match ["GEMINI_API_KEY", "GOOGLE_API_KEY"]
        .into_iter()
        .find_map(|name| {
            std::env::var(name)
                .ok()
                .map(|key| key.trim().to_string())
                .filter(|key| !key.is_empty())
        }) {
        Some(key) => OpenAiKeyStatus {
            stored: false,
            available: true,
            source: "environment",
            hint: openai_key_hint(&key),
        },
        None => OpenAiKeyStatus {
            stored: false,
            available: false,
            source: "none",
            hint: None,
        },
    }
}

#[tauri::command]
fn gemini_api_key_status() -> OpenAiKeyStatus {
    build_gemini_key_status()
}

#[tauri::command]
fn set_gemini_api_key(key: String) -> Result<OpenAiKeyStatus, String> {
    let trimmed = key.trim();

    if trimmed.is_empty() {
        return Err("An API key is required.".to_string());
    }

    // A length floor catches the common paste accidents -- a truncated
    // selection, or the label rather than the value. Deliberately no prefix
    // check: rejecting an unfamiliar but valid format is worse than letting
    // Google say no.
    if trimmed.len() < 20 {
        return Err("That does not look like a complete API key.".to_string());
    }

    #[cfg(target_os = "macos")]
    {
        cached_keychain_write(GEMINI_KEYCHAIN_ACCOUNT, Some(trimmed.to_string()))
            .map_err(|error| format!("Could not save the API key: {error}"))?;
        Ok(build_gemini_key_status())
    }

    #[cfg(not(target_os = "macos"))]
    {
        Err("Storing an API key is only supported on macOS.".to_string())
    }
}

#[tauri::command]
fn clear_gemini_api_key() -> Result<OpenAiKeyStatus, String> {
    #[cfg(target_os = "macos")]
    {
        cached_keychain_write(GEMINI_KEYCHAIN_ACCOUNT, None)
            .map_err(|error| format!("Could not remove the API key: {error}"))?;
        Ok(build_gemini_key_status())
    }

    #[cfg(not(target_os = "macos"))]
    {
        Ok(build_gemini_key_status())
    }
}

/// Where the signed-in session lives.
///
/// The refresh token is a long-lived credential: anyone holding it can mint
/// access tokens until it is revoked. That rules out a file in Application
/// Support, which any process running as the user can read. The Keychain is
/// encrypted at rest and scoped to this app, so a copy of the disk without the
/// login password yields nothing.
///
/// The tokens deliberately never reach the frontend's own storage — no
/// localStorage, no cookie. They cross into JavaScript only in memory, for the
/// duration of a request.
#[cfg(target_os = "macos")]
const AUTH_SESSION_ACCOUNT: &str = "auth-session";

/// Everything Toki keeps in the Keychain, in one item.
///
/// macOS asks the person for permission **per item, per application**, and it
/// identifies an application by its code signature -- so a rebuilt Toki is a
/// new application and every item it holds is another dialog. Three items meant
/// three dialogs, and "Always Allow" on one said nothing about the next.
///
/// The prompt-free alternative was measured and rejected. The data protection
/// keychain raises no dialogs at all, because access is decided by the app's
/// entitlement rather than by an access list; but `keychain-access-groups`
/// requires a team identifier, and a self-signed certificate has none. Signed
/// that way the process is killed on launch, and signed without the entitlement
/// the write fails with `errSecMissingEntitlement`. It becomes available with a
/// Developer ID and not before.
///
/// So the count is reduced instead: one item holding a small map. One item is
/// one dialog per build, which is the floor without Apple's involvement.
///
/// The values are still secrets. The session's refresh token mints access
/// tokens until revoked, and the helper paths decide which binary Toki executes
/// inside its own screen-recording grant -- a file in Application Support is
/// writable by any process running as the user, which is precisely the hole
/// this project closed by refusing to search directories.
#[cfg(target_os = "macos")]
const VAULT_ACCOUNT: &str = "toki-secrets";

/// Accounts the vault replaced, read once so nothing has to be entered again.
#[cfg(target_os = "macos")]
const MIGRATED_ACCOUNTS: [&str; 4] = [
    "auth-session",
    "openai-api-key",
    "WHISPER_CPP_BIN",
    "WHISPER_CPP_MODEL",
];

#[cfg(target_os = "macos")]
static KEYCHAIN_VAULT: Mutex<Option<std::collections::BTreeMap<String, String>>> =
    Mutex::new(None);

#[cfg(target_os = "macos")]
fn load_vault() -> std::collections::BTreeMap<String, String> {
    if let Some(raw) = security_framework::passwords::get_generic_password(
        OPENAI_KEYCHAIN_SERVICE,
        VAULT_ACCOUNT,
    )
    .ok()
    .and_then(|bytes| String::from_utf8(bytes).ok())
    {
        if let Ok(map) =
            serde_json::from_str::<std::collections::BTreeMap<String, String>>(&raw)
        {
            return map;
        }
    }

    // Nothing here yet. Anything the old layout holds is collected once, saved
    // together, and the originals removed -- so this costs the old number of
    // dialogs exactly once, and one from then on.
    let mut migrated = std::collections::BTreeMap::new();
    for account in MIGRATED_ACCOUNTS {
        if let Some(value) = security_framework::passwords::get_generic_password(
            OPENAI_KEYCHAIN_SERVICE,
            account,
        )
        .ok()
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        {
            migrated.insert(account.to_string(), value);
        }
    }

    if !migrated.is_empty() && save_vault(&migrated).is_ok() {
        // Only after the new item exists. Deleting first would lose the lot if
        // the write failed.
        for account in MIGRATED_ACCOUNTS {
            let _ = security_framework::passwords::delete_generic_password(
                OPENAI_KEYCHAIN_SERVICE,
                account,
            );
        }
    }

    migrated
}

/// What macOS calls this item when it has to ask about it.
///
/// The permission dialog quotes the item's *label*. With none set the system
/// falls back to the service name, so the question read "Toki wants to access
/// key app.toki.desktop in your keychain" -- which names an identifier rather
/// than a thing, and reads to anyone who is not a developer like something
/// opaque rummaging around. The wording of the dialog is Apple's and cannot be
/// changed; the noun in the middle of it is ours.
///
/// Toki holds camera, microphone, and screen recording at once. It is exactly
/// the application that cannot afford a moment of looking like it is doing
/// something it will not name.
#[cfg(target_os = "macos")]
const VAULT_LABEL: &str = "Toki sign-in and settings";

#[cfg(target_os = "macos")]
fn write_vault_item(payload: &str) -> Result<(), security_framework::base::Error> {
    let mut options =
        security_framework::passwords_options::PasswordOptions::new_generic_password(
            OPENAI_KEYCHAIN_SERVICE,
            VAULT_ACCOUNT,
        );
    options.set_label(VAULT_LABEL);

    security_framework::passwords::set_generic_password_options(payload.as_bytes(), options)
}

/// Store the vault, replacing the item outright if it cannot be updated in place.
///
/// Giving the item a label made every write to it fail, on any machine where the
/// item already existed without one.
///
/// The write is a `SecItemAdd`, and when the item is already there that returns
/// "duplicate", so the library retries as a `SecItemUpdate`. Duplicate detection
/// matches a generic password on its service and account and ignores the label;
/// the update query does not. So the add refused because the item existed, and
/// the update found nothing because the stored label was the old default. Every
/// write after that returned "the specified item could not be found" -- sign-in,
/// sign-out, settings, the API key -- and the failure surfaced wherever the user
/// happened to be, which is how it showed up as a guidance error.
///
/// Removing the item and writing it again fixes the label permanently. It is
/// safe to do here and nowhere else: the caller holds the whole vault in memory
/// and passes it in, so the delete cannot lose a value the retry will not
/// restore. Only reached after a failure, so an ordinary write is untouched.
///
/// The first error is what gets reported if the retry also fails, since that is
/// the one describing the actual problem.
#[cfg(target_os = "macos")]
fn save_vault(
    map: &std::collections::BTreeMap<String, String>,
) -> Result<(), security_framework::base::Error> {
    let payload = serde_json::to_string(map).unwrap_or_else(|_| "{}".to_string());

    let Err(first_error) = write_vault_item(&payload) else {
        return Ok(());
    };

    let _ = security_framework::passwords::delete_generic_password(
        OPENAI_KEYCHAIN_SERVICE,
        VAULT_ACCOUNT,
    );

    write_vault_item(&payload).map_err(|_| first_error)
}

/// Read a value, loading the vault at most once per launch.
#[cfg(target_os = "macos")]
fn cached_keychain_read(account: &str) -> Option<String> {
    let Ok(mut cache) = KEYCHAIN_VAULT.lock() else {
        return None;
    };

    cache
        .get_or_insert_with(load_vault)
        .get(account)
        .cloned()
        .filter(|value| !value.trim().is_empty())
}

/// Write a value, or remove it when `value` is `None`.
#[cfg(target_os = "macos")]
fn cached_keychain_write(account: &str, value: Option<String>) -> Result<(), String> {
    let Ok(mut cache) = KEYCHAIN_VAULT.lock() else {
        return Err("Could not reach Toki's stored settings.".to_string());
    };

    let map = cache.get_or_insert_with(load_vault);
    match value {
        Some(value) => {
            map.insert(account.to_string(), value);
        }
        None => {
            map.remove(account);
        }
    }

    save_vault(map).map_err(|error| error.to_string())
}

#[tauri::command]
fn read_auth_session() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        cached_keychain_read(AUTH_SESSION_ACCOUNT)
    }

    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

#[tauri::command]
fn store_auth_session(session: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        cached_keychain_write(AUTH_SESSION_ACCOUNT, Some(session))
            .map_err(|error| format!("Could not save the sign-in: {error}"))
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = session;
        Err("Storing a sign-in is only supported on macOS.".to_string())
    }
}

#[tauri::command]
fn clear_auth_session() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        // Signing out must succeed even when nothing was stored, otherwise a
        // half-finished sign-in leaves the user unable to get out of it.
        cached_keychain_write(AUTH_SESSION_ACCOUNT, None)
            .map_err(|error| format!("Could not remove the sign-in: {error}"))
    }

    #[cfg(not(target_os = "macos"))]
    {
        Ok(())
    }
}

/// Send a token request on the webview's behalf.
///
/// The window's content security policy permits no remote origin, so a request
/// made from JavaScript would be blocked before it left the process. Relaxing
/// that policy to allow one host would relax it for every script in the window;
/// making the call here keeps the window with no network reach at all, and
/// keeps the exchange out of a place where an injected script could watch it.
///
/// The URL is built here rather than accepted from the caller, so the only
/// thing this can ever talk to is the configured project's token endpoint.
#[tauri::command]
async fn auth_token_request(
    supabase_url: String,
    anon_key: String,
    grant_type: String,
    payload: serde_json::Value,
) -> Result<serde_json::Value, String> {
    if grant_type != "pkce" && grant_type != "refresh_token" {
        return Err("Unsupported sign-in request.".to_string());
    }

    let base = reqwest::Url::parse(supabase_url.trim())
        .map_err(|_| "The sign-in project address is not a valid URL.".to_string())?;

    // Credentials must never travel in the clear, and refusing here means a
    // misconfigured build fails loudly instead of leaking tokens quietly.
    if base.scheme() != "https" {
        return Err("The sign-in project address must use https.".to_string());
    }

    let mut endpoint = base
        .join("/auth/v1/token")
        .map_err(|_| "Could not build the sign-in request.".to_string())?;
    endpoint.set_query(Some(&format!("grant_type={grant_type}")));

    tauri::async_runtime::spawn_blocking(move || {
        let client = reqwest::blocking::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|error| format!("Could not start the sign-in request: {error}"))?;

        let response = client
            .post(endpoint)
            .header("apikey", anon_key)
            .json(&payload)
            .send()
            .map_err(|error| describe_send_failure("the sign-in server", &error))?;

        // The body is returned whatever the status, because the failure detail
        // the user needs ("this link expired") lives in it. The caller decides
        // what a response without tokens means.
        response
            .json::<serde_json::Value>()
            .map_err(|_| "The sign-in server sent an unreadable reply.".to_string())
    })
    .await
    .map_err(|error| format!("The sign-in request could not be run: {error}"))?
}

#[derive(serde::Serialize)]
struct ApiReply {
    status: u16,
    body: serde_json::Value,
}

/// Call Toki's own service on the webview's behalf.
///
/// Same reason as the sign-in exchange: the window is allowed to reach no
/// remote origin at all, and opening it for one host opens it for every script
/// in the window. Requests go out from here instead, which also keeps the
/// access token out of the JavaScript heap on the way.
///
/// The status is returned rather than turned into an error, because 401, 402
/// and 429 each need a different offer to the user -- sign in, upgrade, wait --
/// and collapsing them into one failure is what makes a locked feature look
/// broken.
#[tauri::command]
async fn toki_api_request(
    endpoint: String,
    path: String,
    access_token: String,
    body: serde_json::Value,
) -> Result<ApiReply, String> {
    let base = reqwest::Url::parse(endpoint.trim())
        .map_err(|_| "The guidance service address is not a valid URL.".to_string())?;

    // Bearer tokens must not travel in the clear. Localhost is the exception
    // that makes running the service on this machine during development
    // possible without weakening the rule anywhere else.
    let is_local = matches!(base.host_str(), Some("127.0.0.1") | Some("localhost"));
    if base.scheme() != "https" && !is_local {
        return Err("The guidance service address must use https.".to_string());
    }

    let url = base
        .join(&path)
        .map_err(|_| "Could not build the guidance request.".to_string())?;

    tauri::async_runtime::spawn_blocking(move || {
        let client = reqwest::blocking::Client::builder()
            // Long enough for a model to look at a screenshot, short enough
            // that a hung request does not leave the pointer waiting forever.
            .timeout(std::time::Duration::from_secs(60))
            .build()
            .map_err(|error| format!("Could not start the request: {error}"))?;

        let response = client
            .post(url)
            .bearer_auth(access_token)
            .json(&body)
            .send()
            .map_err(|error| describe_send_failure("the guidance service", &error))?;

        let status = response.status().as_u16();
        // A body that is not JSON still has to produce something the caller can
        // report, so an unreadable reply becomes an empty object rather than an
        // error that loses the status code.
        let body = response
            .json::<serde_json::Value>()
            .unwrap_or_else(|_| serde_json::json!({}));

        Ok(ApiReply { status, body })
    })
    .await
    .map_err(|error| format!("The request could not be run: {error}"))?
}

fn transcribe_voice_capture_with_openai(
    audio_bytes: Vec<u8>,
    request: &VoiceTranscriptionRequest,
) -> Result<VoiceTranscriptionResponse, String> {
    let api_key = resolve_openai_api_key()?;
    let endpoint = std::env::var("TOKI_TRANSCRIPTION_URL")
        .unwrap_or_else(|_| "https://api.openai.com/v1/audio/transcriptions".to_string());
    let model = std::env::var("TOKI_TRANSCRIPTION_MODEL")
        .unwrap_or_else(|_| "gpt-4o-transcribe".to_string());
    let mime_type = if request.format == "audio/wav" {
        "audio/wav"
    } else {
        "application/octet-stream"
    };
    let audio_part = reqwest::blocking::multipart::Part::bytes(audio_bytes.clone())
        .file_name("toki-command.wav")
        .mime_str(mime_type)
        .map_err(|error| format!("failed to prepare transcription audio payload: {error}"))?;
    let form = reqwest::blocking::multipart::Form::new()
        .part("file", audio_part)
        .text("model", model.clone())
        .text("response_format", "json");
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(45))
        .build()
        .map_err(|error| format!("failed to create transcription client: {error}"))?;
    let response = client
        .post(endpoint)
        .bearer_auth(api_key)
        .multipart(form)
        .send()
        .map_err(|error| describe_send_failure("the transcription service", &error))?;
    let status = response.status();
    let body = response
        .text()
        .map_err(|error| format!("failed to read transcription response: {error}"))?;

    if !status.is_success() {
        return Err(format!("transcription provider returned {status}: {body}"));
    }

    let parsed: OpenAiTranscriptionResponse = serde_json::from_str(&body)
        .map_err(|error| format!("failed to parse transcription response: {error}"))?;
    let text = parsed.text.trim().to_string();

    if text.is_empty() {
        return Err("transcription provider returned an empty transcript".to_string());
    }

    Ok(VoiceTranscriptionResponse {
        text,
        provider: "openai",
        model,
        byte_length: audio_bytes.len(),
        sample_rate: request.sample_rate,
        channels: request.channels,
    })
}

/// Locate a local Whisper build, if an operator has named one.
///
/// Same rule as the guidance CLI above, and for the same reason: this used to
/// search `~/tools/whisper.cpp/build/bin` and then `PATH` for `whisper-cli`,
/// `whisper-cpp`, or `whisper`. Both are writable without sudo, so a planted
/// file would have been executed inside Toki's microphone and screen-recording
/// grants. See `resolve_operator_binary` for the full reasoning.
fn find_local_whisper_binary() -> Result<String, String> {
    resolve_operator_binary(WHISPER_BIN_ENV, "Local Whisper transcription")
        .map(|path| path.to_string_lossy().to_string())
        .map_err(|error| format!("{error} Open the gear on the Toki panel, choose Speech, and enter a path."))
}

/// Locate the Whisper model an operator has named.
///
/// Lower stakes than the binary beside it -- this is a data file handed to a
/// program the operator already chose explicitly, not something Toki executes.
/// It is resolved the same way anyway: half a feature configured explicitly and
/// half of it guessed from a writable directory is the kind of asymmetry that
/// invites someone to reintroduce the searching later.
fn local_whisper_model_path() -> Result<String, String> {
    resolve_operator_binary(WHISPER_MODEL_ENV, "Local Whisper transcription")
        .map(|path| path.to_string_lossy().to_string())
        .map_err(|error| format!("{error} Open the gear on the Toki panel, choose Speech, and enter a path."))
}

/// Which backend can actually transcribe, given what has been configured.
///
/// Local Whisper wins when it is available. It runs on this Mac, costs nothing,
/// and sends no audio anywhere -- for an app whose case rests on not being
/// spyware, the on-device option should not lose to the cloud one because the
/// cloud one was checked first.
///
/// `None` means neither is set up. That is a different condition from "the
/// configured backend failed", and the two must not share an error message.
fn configured_transcription_provider() -> Option<&'static str> {
    if read_stored_setting(WHISPER_BIN_ENV).is_some()
        && read_stored_setting(WHISPER_MODEL_ENV).is_some()
    {
        return Some("local-whisper");
    }

    if read_stored_openai_api_key().is_some() {
        return Some("openai");
    }

    None
}

/// What the panel is allowed to know before anyone presses anything.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TranscriptionAvailability {
    provider: Option<&'static str>,
    local_whisper_ready: bool,
    openai_ready: bool,
}

/// Answer "can Toki hear me" without recording anything first.
///
/// Availability used to be discoverable only by holding the button and reading
/// the failure, and the panel returned to its usual invitation afterwards -- so
/// the same dead control invited the same press every time.
#[tauri::command]
fn transcription_availability() -> TranscriptionAvailability {
    // Each item is read exactly once.
    //
    // This asked the Keychain seven times for three values -- once inside the
    // provider check and again for each flag. macOS asks for permission per
    // item per application, and an application whose signature has changed is a
    // new application, so a rebuilt Toki turned one status check into a stack
    // of password prompts. Reading once does not remove the prompt, but it
    // stops one question being asked several times over.
    let whisper_binary = read_stored_setting(WHISPER_BIN_ENV);
    let whisper_model = read_stored_setting(WHISPER_MODEL_ENV);
    let openai_key = read_stored_openai_api_key();

    let local_whisper_ready = whisper_binary.is_some() && whisper_model.is_some();
    let openai_ready = openai_key.is_some();

    TranscriptionAvailability {
        // Local first: it runs on this Mac and sends no audio anywhere.
        provider: if local_whisper_ready {
            Some("local-whisper")
        } else if openai_ready {
            Some("openai")
        } else {
            None
        },
        local_whisper_ready,
        openai_ready,
    }
}

fn validate_voice_transcript(text: &str) -> Result<(), String> {
    let normalized = text.trim().to_ascii_lowercase();
    let placeholder_transcripts = ["[blank_audio]", "[inaudible]", "[silence]", "(silence)"];

    if placeholder_transcripts.contains(&normalized.as_str()) {
        return Err(format!(
            "transcription heard no clear speech: {text}. Try push-to-talk again and speak clearly."
        ));
    }

    if text.trim().is_empty() {
        return Err("transcription provider returned an empty transcript".to_string());
    }

    Ok(())
}

/// What the local decoder is told it is about to hear.
///
/// See the call site: this exists so "star this repo" stops arriving as
/// "start this repo".
const LOCAL_WHISPER_PROMPT: &str =
    "Where is the star button? Open the chat. Show me the sidebar, the toolbar, \
     the menu bar, the bookmarks, the archive, the repository tab.";

fn transcribe_voice_capture_with_local_whisper(
    audio_bytes: Vec<u8>,
    request: &VoiceTranscriptionRequest,
) -> Result<VoiceTranscriptionResponse, String> {
    let whisper_bin = find_local_whisper_binary()?;
    let model_path = local_whisper_model_path()?;
    let mut wav_path: PathBuf = std::env::temp_dir();
    wav_path.push("toki-app-voice-command.wav");
    let mut output_prefix: PathBuf = std::env::temp_dir();
    output_prefix.push("toki-app-voice-command");
    let txt_path = output_prefix.with_extension("txt");

    let _ = fs::remove_file(&txt_path);
    fs::write(&wav_path, &audio_bytes)
        .map_err(|error| format!("failed to write local Whisper WAV file: {error}"))?;

    let output = Command::new(&whisper_bin)
        .arg("-m")
        .arg(&model_path)
        .arg("-f")
        .arg(&wav_path)
        // Context for the decoder, the same as the hosted path gets.
        //
        // Whisper leans on what it has already heard, and with nothing in
        // front of it that is ordinary conversation -- where "start" is far
        // commoner than "star" and "chart" than "chat". Both misreadings have
        // happened here, and neither is catchable afterwards: the wrong word
        // is a real word, so the request proceeds against a question nobody
        // asked and the screen gets blamed.
        //
        // Phrased as something a person would say rather than a word list, so
        // it biases the decoder without teaching it to hear these words when
        // they were not spoken.
        .arg("--prompt")
        .arg(LOCAL_WHISPER_PROMPT)
        .arg("-otxt")
        .arg("-of")
        .arg(&output_prefix)
        .output()
        .map_err(|error| format!("failed to run local Whisper binary: {error}"))?;

    if !output.status.success() {
        return Err(format!(
            "local Whisper failed: {}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        ));
    }

    let text = fs::read_to_string(&txt_path)
        .map_err(|error| format!("failed to read local Whisper transcript: {error}"))?
        .trim()
        .to_string();
    validate_voice_transcript(&text)?;

    Ok(VoiceTranscriptionResponse {
        text,
        provider: "local-whisper",
        model: format!("local-whisper:{model_path}"),
        byte_length: audio_bytes.len(),
        sample_rate: request.sample_rate,
        channels: request.channels,
    })
}

#[tauri::command]
fn transcribe_voice_capture(
    request: VoiceTranscriptionRequest,
) -> Result<VoiceTranscriptionResponse, String> {
    let audio_bytes = general_purpose::STANDARD
        .decode(&request.audio_base64)
        .map_err(|error| format!("native voice audio payload is not valid base64: {error}"))?;

    if audio_bytes.len() <= 44 {
        return Err("native voice audio payload does not contain usable WAV samples".to_string());
    }

    // What is configured decides, not the environment.
    //
    // This read TOKI_TRANSCRIPTION_PROVIDER and fell back to local Whisper. A
    // GUI application launched from Finder inherits no shell environment, so
    // that variable is absent for every ordinary user -- which made the OpenAI
    // branch below unreachable no matter what was saved in settings. The Speech
    // tab offered a key field and described the two backends as alternatives,
    // and one of the two could only ever be chosen from a terminal.
    //
    // Exactly the root cause the API key lookup was already fixed for, still
    // alive one function away. The variable stays as a developer override; it
    // is no longer how an ordinary launch decides.
    let explicit = std::env::var("TOKI_TRANSCRIPTION_PROVIDER")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    let provider = match explicit {
        Some(value) => value,
        None => configured_transcription_provider()
            .ok_or_else(|| {
                // Naming only Whisper here would push someone toward building a
                // C++ project when saving a key would also have done.
                "Voice has no way to transcribe yet. Open the gear on the Toki \
                 panel, choose Speech, and either set the local Whisper paths \
                 or save an OpenAI API key."
                    .to_string()
            })?
            .to_string(),
    };

    match provider.as_str() {
        "openai" => transcribe_voice_capture_with_openai(audio_bytes, &request),
        "local-whisper" => transcribe_voice_capture_with_local_whisper(audio_bytes, &request),
        other => Err(format!(
            "unsupported transcription provider: {other}. Use local-whisper or openai."
        )),
    }
}

#[tauri::command]
fn native_cursor_position() -> Result<NativeCursorPosition, String> {
    #[cfg(target_os = "macos")]
    {
        let (x, y) = native_cursor::cursor_position()?;

        return Ok(NativeCursorPosition {
            x,
            y,
            source: "native-macos-coregraphics",
        });
    }

    #[cfg(not(target_os = "macos"))]
    {
        Err("native cursor position is not implemented for this platform".to_string())
    }
}

#[tauri::command]
fn macos_overlay_window_status(
    app: tauri::AppHandle,
) -> Result<Option<macos_overlay::WindowStatus>, String> {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        return Ok(macos_overlay::latest_status());
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(Some(macos_overlay::unsupported_status()))
    }
}

#[tauri::command]
fn set_overlay_surface_mode(
    app: tauri::AppHandle,
    request: OverlaySurfaceModeRequest,
) -> Result<(), String> {
    let Some(overlay) = app.get_webview_window("overlay") else {
        return Err("overlay window is not available".to_string());
    };

    match request.mode.as_str() {
        "guidance" => {
            OVERLAY_GUIDANCE_SURFACE.store(true, Ordering::SeqCst);
            show_overlay_window(&overlay)
        }
        "puck" => {
            OVERLAY_GUIDANCE_SURFACE.store(false, Ordering::SeqCst);
            show_overlay_window(&overlay)
        }
        other => Err(format!(
            "unsupported overlay surface mode: {other}. Use puck or guidance."
        )),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// The flag that turns this binary into a one-shot permission question.
///
/// Checked before anything else starts: no window, no tray icon, no Tauri.
const PERMISSION_PROBE_FLAG: &str = "--probe-permissions";

/// Ask Toki whether it can actually see, from outside Toki.
///
/// The check script used to look the key up itself, with `security
/// find-generic-password`. That reads a *standalone* keychain item, and Toki
/// does not keep its settings that way -- everything lives in one vault blob,
/// looked up by name inside it. So a key added from a terminal was perfectly
/// real, perfectly readable, and completely invisible to the app: the check
/// reported READY while Toki reported no key at all.
///
/// Asking the app removes the possibility of the two disagreeing, and no secret
/// has to leave it to answer.
const GEMINI_PROBE_FLAG: &str = "--probe-gemini";

/// Ask macOS, from a process that has not asked before.
///
/// macOS answers an application's screen-recording question **once per
/// process** and the answer never changes while that process lives. Toki asks
/// at launch, is told no, and is then stuck with that no -- so when somebody
/// switches the toggle on in System Settings, the running Toki cannot see it.
/// It re-checks, is handed the same stale no, concludes nothing happened, and
/// asks again. That is the loop: the switch visibly on, the panel still asking,
/// still counting one of five.
///
/// A process that has never asked gets a fresh answer. So Toki starts a second
/// copy of itself, which asks, prints, and exits before any window exists. It
/// is the same executable inside the same bundle, so macOS attributes the
/// question to Toki and answers about Toki.
///
/// Nothing appears on screen and it takes milliseconds.
pub fn run() {
    if std::env::args().any(|argument| argument == GEMINI_PROBE_FLAG) {
        match resolve_gemini_api_key() {
            Ok(key) => {
                let hint: String = key.chars().rev().take(4).collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect();
                println!("ready …{hint}");
            }
            Err(error) => println!("blocked {error}"),
        }
        return;
    }

    if std::env::args().any(|argument| argument == PERMISSION_PROBE_FLAG) {
        println!(
            "{}",
            serde_json::to_string(&permission_snapshot()).unwrap_or_default()
        );
        return;
    }

    let native_click_monitor_state = Arc::new(NativeClickMonitorState::default());

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        // The updater fetches and verifies in Rust, not the webview, so the
        // content security policy does not apply to it and github.com does not
        // need to be allowed in connect-src.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Sign-in returns from the browser through a toki:// link. macOS
        // launches the app to deliver one, so the callback has to survive a
        // cold start, not only arrive while the app is already open.
        .plugin(tauri_plugin_deep_link::init())
        .manage(Mutex::new(VoiceCaptureStore::default()))
        .manage(native_click_monitor_state.clone())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            start_native_voice_key_monitor(app.handle().clone());
            start_native_cursor_monitor(app.handle().clone());
            start_native_click_monitor(app.handle().clone(), native_click_monitor_state);

            if let Some(overlay) = app.get_webview_window("overlay") {
                if let Err(error) = show_overlay_window(&overlay) {
                    eprintln!("failed to prepare Toki overlay: {error}");
                }
            }


            if let Some(settings) = app.get_webview_window("settings") {
                let _ = settings.set_title(" ");
                let _ = settings.hide();
                let _ = settings.set_decorations(false);
                let _ = settings.set_focusable(true);
                let _ = settings.set_skip_taskbar(true);
                let _ = settings.set_visible_on_all_workspaces(true);
                let _ = settings.set_shadow(false);
                #[cfg(windows)]
                prepare_windows_utility_window(&settings, false);
            }

            if let Some(debug) = app.get_webview_window("debug") {
                let _ = debug.hide();
            }


            let tray_menu = MenuBuilder::new(app)
                .text("open_settings", "Open Toki")
                .text("open_debug", "Open Debug")
                .separator()
                .text("quit", "Quit Toki")
                .build()?;

            // The menu bar wants a template image, not the app icon.
            //
            // macOS recolours these itself -- black on a light menu bar, white
            // on a dark one -- and only a solid shape with an alpha channel
            // survives that. Handing it the colourful app icon, which is what
            // `default_window_icon` returns, produces something that looks
            // wrong on whichever appearance the user is not using.
            let tray_icon = tauri::image::Image::from_bytes(include_bytes!(
                "../icons/trayTemplate@2x.png"
            ))
            .ok();
            let mut tray = TrayIconBuilder::new()
                .menu(&tray_menu)
                .tooltip("Toki")
                .icon_as_template(true)
                .show_menu_on_left_click(true)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open_settings" => {
                        show_settings_window(app);
                    }
                    "open_preferences" => {
                        let _ = open_settings_window(app.clone());
                    }
                    "open_debug" => {
                        if let Some(window) = app.get_webview_window("debug") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                });

            if let Some(icon) = tray_icon {
                tray = tray.icon(icon).icon_as_template(true);
            }

            let _tray = tray.build(app)?;

            if std::env::var("TOKI_AUTO_REAL_SMOKE").ok().as_deref() == Some("true") {
                let app_handle = app.handle().clone();
                let auto_smoke_goal = std::env::var("TOKI_AUTO_REAL_SMOKE_GOAL")
                    .unwrap_or_else(|_| "Show me what to click next.".to_string());
                thread::spawn(move || {
                    eprintln!("toki auto real smoke requested");
                    thread::sleep(Duration::from_millis(5_000));
                    let Some(overlay) = app_handle.get_webview_window("overlay") else {
                        eprintln!("toki auto real smoke failed: overlay window not found");
                        return;
                    };
                    let Ok(goal_json) = serde_json::to_string(&auto_smoke_goal) else {
                        eprintln!("toki auto real smoke failed: could not encode goal");
                        return;
                    };

                    let script = r#"
(() => {
  let attempts = 0;
  const timer = window.setInterval(() => {
    attempts += 1;
    if (typeof window.__tokiRunRealGuidanceSmoke === "function") {
      window.clearInterval(timer);
      window.__tokiRunRealGuidanceSmoke(__TOKI_AUTO_SMOKE_GOAL__);
      return;
    }

    if (attempts >= 30) {
      window.clearInterval(timer);
    }
  }, 500);
})();
"#
                    .replace("__TOKI_AUTO_SMOKE_GOAL__", &goal_json);

                    match overlay.eval(&script) {
                        Ok(()) => eprintln!("toki auto real smoke eval sent"),
                        Err(error) => eprintln!("toki auto real smoke eval failed: {error}"),
                    }
                });
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            camera_reframing_status,
            capture_active_window_snapshot,
            capture_metadata,
            capture_screenshot,
            collect_screen_candidates,
            frontmost_window_bounds,
            screen_capture_access_status,
            request_screen_capture_access,
            permission_snapshot,
            restart_toki,
            permissions_live,
            introduce_creature,
            open_top_utility_for_permissions,
            request_permission,
            hide_settings_window,
            macos_overlay_window_status,
            native_click_monitor_set_armed,
            native_cursor_position,
            native_voice_capture_status,
            native_voice_capture_reset,
            native_voice_capture_start,
            native_voice_capture_stop,
            request_gemini_vision_guidance,
            set_overlay_surface_mode,
            set_onboarding_active,
            set_top_utility_mode,
            top_utility_notch_inset,
            quit_toki,
            set_top_utility_height,
            open_settings_window,
            toki_own_window_regions,
            append_guidance_label,
            guidance_label_count,
            toki_debug_export_status,
            clear_toki_debug_export,
            openai_api_key_status,
            transcription_availability,
            operator_setting_status,
            set_operator_setting,
            set_openai_api_key,
            clear_openai_api_key,
            gemini_api_key_status,
            set_gemini_api_key,
            clear_gemini_api_key,
            read_auth_session,
            store_auth_session,
            clear_auth_session,
            auth_token_request,
            toki_api_request,
            transcribe_voice_capture,
            write_toki_debug_export
        ])
        // Closing a secondary window hides it; it does not destroy it.
        //
        // Tauri destroys a window when its close button is used. Both of these
        // are reopened by asking for them by label, so once destroyed the
        // lookup returns nothing and the gear silently stops working for the
        // rest of the session -- the failure looks like a dead button, and the
        // only cure was quitting Toki.
        //
        // Toki is an accessory application with no Dock icon, so there is no
        // "reopen from the Dock" route either. Keeping the window alive and
        // hidden is what makes closing it reversible.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if matches!(window.label(), "preferences" | "debug") {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::{
        classify_talk_release, describe_send_failure, is_right_option_pressed,
        metadata_from_screenshot, next_shortcut_mode, require_macos_screen_capture_trust,
        should_retry_send, to_gemini_schema, ShortcutMode, TalkRelease, TALK_DOUBLE_TAP_WINDOW_MS,
        TALK_TAP_MAX_MS,
    };
    use std::io::Read as _;
    use std::net::{TcpListener, TcpStream};
    use std::time::Duration;
    use toki_capture::{
        ActiveWindowContext, CaptureSource, CursorContext, DisplayContext, ScreenshotCapture,
        ScreenshotFormat,
    };

    /*
     * Two real failures, made locally.
     *
     * These use a socket on this machine rather than the internet, so they
     * behave the same on a laptop with no network as on a build machine, and
     * they produce genuine `reqwest` errors -- which cannot be constructed by
     * hand, and whose classification is the entire thing under test.
     */

    /// A port nobody is listening on: the connection is refused immediately.
    fn refused_connection_error() -> reqwest::Error {
        let listener = TcpListener::bind("127.0.0.1:0").expect("a local port");
        let port = listener.local_addr().expect("an address").port();
        drop(listener);

        reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .expect("a client")
            .get(format!("http://127.0.0.1:{port}/"))
            .send()
            .expect_err("nothing is listening there")
    }

    /// A server that accepts and then says nothing: the request runs out of
    /// time having reached somewhere perfectly well.
    fn timed_out_error() -> reqwest::Error {
        let listener = TcpListener::bind("127.0.0.1:0").expect("a local port");
        let port = listener.local_addr().expect("an address").port();

        std::thread::spawn(move || {
            if let Ok((mut socket, _)) = listener.accept() {
                let mut sink = [0_u8; 512];
                let _ = socket.read(&mut sink);
                std::thread::sleep(Duration::from_secs(3));
                drop::<TcpStream>(socket);
            }
        });

        reqwest::blocking::Client::builder()
            .timeout(Duration::from_millis(250))
            .build()
            .expect("a client")
            .get(format!("http://127.0.0.1:{port}/"))
            .send()
            .expect_err("it never answers")
    }

    /// The message somebody reads is the whole value of a failure they cannot
    /// otherwise see. Toki writes it into a notch a few words wide, and what
    /// was there before spent all of that width on the endpoint address.
    #[test]
    fn a_failure_to_send_names_the_cause_rather_than_the_address() {
        let message = describe_send_failure("Gemini", &refused_connection_error());

        assert!(
            !message.contains("error sending request"),
            "the library's own wording says nothing: {message}"
        );
        assert!(
            !message.contains("http://"),
            "the address is not what somebody needs to know: {message}"
        );
        assert!(message.contains("Gemini"), "it says what was unreachable");
        assert!(
            message.len() < 90,
            "it has to fit where it is shown: {} characters",
            message.len()
        );
    }

    /// Reaching nothing and waiting too long are different problems with
    /// different answers -- check the network, or simply ask again. Reported
    /// identically, as they were, both send somebody to check a key that is
    /// working perfectly.
    #[test]
    fn running_out_of_time_reads_differently_from_never_connecting() {
        let refused = describe_send_failure("Gemini", &refused_connection_error());
        let slow = describe_send_failure("Gemini", &timed_out_error());

        assert_ne!(refused, slow);
        assert!(slow.contains("too long"), "{slow}");
        assert!(refused.contains("network"), "{refused}");
    }

    /// The retry exists for a connection that never carried the question. A
    /// timeout has already spent the wait, and asking again spends it twice to
    /// arrive at the same sentence.
    #[test]
    fn only_a_failure_to_connect_is_worth_asking_again() {
        assert!(should_retry_send(&refused_connection_error()));
        assert!(!should_retry_send(&timed_out_error()));
    }

    #[test]
    fn snapshot_metadata_uses_the_exact_screenshot_context() {
        let screenshot = ScreenshotCapture {
            source: CaptureSource::ActiveDisplay,
            display: DisplayContext {
                id: "display-1".to_string(),
                width: 1512,
                height: 982,
                scale_factor: 2.0,
            },
            cursor: Some(CursorContext { x: 412.0, y: 318.0 }),
            active_window: Some(ActiveWindowContext {
                title: Some("Known screen".to_string()),
                app_name: Some("Fixture App".to_string()),
            }),
            captured_at: "2026-07-10T12:00:00Z".to_string(),
            format: ScreenshotFormat::Png,
            byte_length: 4,
            image_width: 3024,
            image_height: 1964,
            image_base64: "dGVzdA==".to_string(),
        };

        let metadata = metadata_from_screenshot(&screenshot);

        assert!(matches!(metadata.source, CaptureSource::ActiveDisplay));
        assert_eq!(metadata.display.id, screenshot.display.id);
        assert_eq!(metadata.display.width, screenshot.display.width);
        assert_eq!(metadata.cursor.as_ref().map(|cursor| cursor.x), Some(412.0));
        assert_eq!(
            metadata
                .active_window
                .as_ref()
                .and_then(|window| window.app_name.as_deref()),
            Some("Fixture App")
        );
        assert_eq!(metadata.captured_at, screenshot.captured_at);
    }

    #[test]
    fn screen_capture_preflight_fails_closed_before_pixels_are_captured() {
        assert!(require_macos_screen_capture_trust(true).is_ok());
        let error = require_macos_screen_capture_trust(false).unwrap_err();
        assert!(error.contains("Screen Recording is not trusted"));
        assert!(error.contains("quit and relaunch"));
    }

    /// The converter is the reason a working schema either constrains the
    /// answer or silently does not, and the failure mode is invisible: Gemini
    /// accepts an empty schema and answers however it likes.
    #[test]
    fn an_any_of_target_keeps_its_required_fields() {
        // Toki's contract writes "an object or null" as an anyOf. Without a
        // branch for it this returned an empty schema for `target` -- the one
        // field that matters -- while enforcing every other field perfectly.
        // Coordinates then arrived as centerX one call, box the next, and
        // absent the call after that, which read as an unreliable model rather
        // than as one that had never been told.
        let converted = to_gemini_schema(&serde_json::json!({
            "type": "object",
            "required": ["target"],
            "properties": {
                "target": {
                    "anyOf": [
                        { "type": "null" },
                        {
                            "type": "object",
                            "required": ["centerX", "centerY", "label"],
                            "properties": {
                                "centerX": { "type": "number" },
                                "centerY": { "type": "number" },
                                "label": { "type": "string" }
                            }
                        }
                    ]
                }
            }
        }))
        .expect("the schema converts");

        let target = &converted["properties"]["target"];

        assert_eq!(target["type"], "object");
        assert_eq!(target["required"], serde_json::json!(["centerX", "centerY", "label"]));
        // "or null" survives as the flag Gemini actually understands.
        assert_eq!(target["nullable"], serde_json::json!(true));
        assert_eq!(target["properties"]["centerX"]["type"], "number");
    }

    #[test]
    fn a_choice_gemini_cannot_express_drops_the_constraint() {
        // Picking a branch would forbid an answer the contract permits, which
        // is worse than not constraining it at all.
        assert!(to_gemini_schema(&serde_json::json!({
            "anyOf": [{ "type": "string" }, { "type": "number" }]
        }))
        .is_none());
    }

    #[test]
    fn what_gemini_rejects_outright_is_stripped() {
        // It takes an OpenAPI subset. `$schema` and `additionalProperties` are
        // refused rather than ignored, so leaving them in turns a working
        // schema into a 400 over a field nobody was relying on.
        let converted = to_gemini_schema(&serde_json::json!({
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "confidence": { "type": "number", "minimum": 0, "maximum": 1 },
                "steps": { "type": "array", "items": { "type": "string" } }
            }
        }))
        .expect("the schema converts");

        assert!(converted.get("$schema").is_none());
        assert!(converted.get("additionalProperties").is_none());
        assert!(converted["properties"]["confidence"].get("minimum").is_none());

        // What carries meaning survives.
        assert_eq!(converted["properties"]["confidence"]["type"], "number");
        assert_eq!(converted["properties"]["steps"]["items"]["type"], "string");
    }

    /// Telling speech from a tap, and one tap from two.
    ///
    /// A quick press used to start a recording and submit it; the empty result
    /// was refused a moment later, so the gesture already meant nothing. That
    /// is what makes it free to mean "open the typing box" instead.
    #[test]
    fn a_held_key_is_speech_and_two_taps_are_typing() {
        // Anything anybody actually says outlasts the tap window.
        assert_eq!(classify_talk_release(900, None), TalkRelease::Submit);
        assert_eq!(
            classify_talk_release(TALK_TAP_MAX_MS, None),
            TalkRelease::Submit
        );

        // A first tap sends nothing and waits.
        assert_eq!(classify_talk_release(80, None), TalkRelease::Tap);

        // A second one inside the window is the gesture.
        assert_eq!(classify_talk_release(80, Some(200)), TalkRelease::DoubleTap);
        assert_eq!(
            classify_talk_release(80, Some(TALK_DOUBLE_TAP_WINDOW_MS)),
            TalkRelease::DoubleTap
        );

        // Too slow is two separate taps, not one gesture.
        assert_eq!(
            classify_talk_release(80, Some(TALK_DOUBLE_TAP_WINDOW_MS + 1)),
            TalkRelease::Tap
        );

        // A held press after a tap is still speech. Somebody who tapped by
        // accident and then spoke must be heard, not handed a text box.
        assert_eq!(classify_talk_release(900, Some(120)), TalkRelease::Submit);
    }

    /// Two things on two chords, so that neither can start the other.
    ///
    /// They shared one key: holding it began listening *and* armed a circle,
    /// then the same movement had to mean different things and which one you
    /// got depended on whether a camera happened to be running.
    #[test]
    fn option_alone_talks_and_command_option_circles() {
        assert_eq!(
            next_shortcut_mode(ShortcutMode::Idle, true, false),
            ShortcutMode::Voice
        );
        assert_eq!(
            next_shortcut_mode(ShortcutMode::Idle, true, true),
            ShortcutMode::Circle
        );
    }

    #[test]
    fn releasing_option_ends_whatever_was_happening() {
        // Command alone means nothing. It is a modifier every application uses.
        assert_eq!(
            next_shortcut_mode(ShortcutMode::Voice, false, false),
            ShortcutMode::Idle
        );
        assert_eq!(
            next_shortcut_mode(ShortcutMode::Circle, false, true),
            ShortcutMode::Idle
        );
        assert_eq!(
            next_shortcut_mode(ShortcutMode::Idle, false, true),
            ShortcutMode::Idle
        );
    }

    #[test]
    fn adding_command_turns_a_hold_into_a_circle() {
        // Both key orders have to work. Somebody who presses Option first and
        // then reaches for Command meant to circle, and the caller cancels the
        // recording rather than submitting it -- reaching for a second key is
        // not somebody finishing a sentence.
        assert_eq!(
            next_shortcut_mode(ShortcutMode::Voice, true, true),
            ShortcutMode::Circle
        );
    }

    #[test]
    fn a_circle_survives_command_coming_up_mid_loop() {
        // Latched until Option is released. Somebody halfway round may lift
        // Command without meaning to end anything, and dropping them into voice
        // there would abandon the loop and start recording instead.
        assert_eq!(
            next_shortcut_mode(ShortcutMode::Circle, true, false),
            ShortcutMode::Circle
        );
    }

    #[test]
    fn right_option_detector_accepts_either_native_right_side_signal() {
        assert!(is_right_option_pressed(0x0000_0040, false));
        assert!(is_right_option_pressed(0, true));
        assert!(is_right_option_pressed(0x0000_0040, true));
    }

    #[test]
    fn right_option_detector_rejects_left_and_generic_option_signals() {
        const LEFT_OPTION_DEVICE_FLAG: u64 = 0x0000_0020;
        const GENERIC_OPTION_FLAG: u64 = 1 << 19;

        assert!(!is_right_option_pressed(0, false));
        assert!(!is_right_option_pressed(LEFT_OPTION_DEVICE_FLAG, false));
        assert!(!is_right_option_pressed(GENERIC_OPTION_FLAG, false));
        assert!(!is_right_option_pressed(
            LEFT_OPTION_DEVICE_FLAG | GENERIC_OPTION_FLAG,
            false,
        ));
    }
}
