//! Serial port backend.
//!
//! Design notes (for maintainers):
//! * Each window has at most one open port, keyed by the window label.
//! * A dedicated reader thread per port reads continuously with a short
//!   timeout, batches bytes (~16 ms or 32 KiB) and pushes them to the UI over a
//!   Tauri `Channel` as raw bytes. Nothing is dropped: every byte read is sent.
//! * Writes (typed text and file sends) share one writer handle behind a
//!   mutex, so typed input and file chunks never interleave mid-chunk.
//! * File sends run on their own thread, report progress, and can be cancelled.

use serde::{Deserialize, Serialize};
use serialport::{DataBits, FlowControl, Parity, SerialPort, SerialPortType, StopBits};
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{self, BufWriter, ErrorKind, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{State, Window};

type Port = Box<dyn SerialPort>;
type Capture = Arc<Mutex<Option<BufWriter<File>>>>;

/// How long the reader blocks waiting for data before checking for "stop".
const READ_TIMEOUT: Duration = Duration::from_millis(10);
/// Received bytes are batched for at most this long before going to the UI.
const BATCH_TIME: Duration = Duration::from_millis(16);
const BATCH_BYTES: usize = 32 * 1024;
/// Typed text gives up if the device refuses data for this long.
const TYPED_WRITE_DEADLINE: Duration = Duration::from_secs(3);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

struct Conn {
    writer: Arc<Mutex<Port>>,
    stop: Arc<AtomicBool>,
    reader: Option<thread::JoinHandle<()>>,
    send_cancel: Arc<AtomicBool>,
    sending: Arc<AtomicBool>,
    flow_none: bool,
}

impl Conn {
    fn shutdown(mut self) {
        self.send_cancel.store(true, SeqCst);
        self.stop.store(true, SeqCst);
        if let Some(h) = self.reader.take() {
            let _ = h.join();
        }
        // The writer is dropped here (or when a finishing file-send thread
        // drops its clone), which closes the OS handle.
    }
}

#[derive(Default)]
pub struct AppState {
    conns: Mutex<HashMap<String, Conn>>,
    captures: Mutex<HashMap<String, Capture>>,
}

impl AppState {
    fn capture_for(&self, label: &str) -> Capture {
        self.captures
            .lock()
            .unwrap()
            .entry(label.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(None)))
            .clone()
    }

    fn take_conn(&self, label: &str) -> Option<Conn> {
        self.conns.lock().unwrap().remove(label)
    }

    fn with_conn<T>(
        &self,
        label: &str,
        f: impl FnOnce(&Conn) -> Result<T, String>,
    ) -> Result<T, String> {
        let conns = self.conns.lock().unwrap();
        let conn = conns
            .get(label)
            .ok_or_else(|| "Not connected".to_string())?;
        f(conn)
    }

    fn writer(&self, label: &str) -> Result<Arc<Mutex<Port>>, String> {
        self.with_conn(label, |c| Ok(c.writer.clone()))
    }

    /// Called when a window is destroyed.
    pub fn cleanup(&self, label: &str) {
        if let Some(conn) = self.take_conn(label) {
            conn.shutdown();
        }
        if let Some(cap) = self.captures.lock().unwrap().remove(label) {
            if let Some(mut f) = cap.lock().unwrap().take() {
                let _ = f.flush();
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Types shared with the UI
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortInfo {
    name: String,
    /// "usb", "bluetooth", "pci" or "unknown"
    kind: String,
    vid: Option<u16>,
    pid: Option<u16>,
    serial_number: Option<String>,
    manufacturer: Option<String>,
    product: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortConfig {
    path: String,
    baud: u32,
    data_bits: u8,
    parity: String,
    stop_bits: u8,
    flow: String,
    dtr: bool,
    rts: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenInfo {
    warnings: Vec<String>,
}

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum StatusEvent {
    /// The port failed while open (usually: the USB cable was unplugged).
    Lost { message: String },
}

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SendProgress {
    Progress {
        sent: u64,
        total: u64,
    },
    Done {
        sent: u64,
        total: u64,
        millis: u64,
    },
    Cancelled {
        sent: u64,
        total: u64,
    },
    Failed {
        sent: u64,
        total: u64,
        message: String,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Signals {
    cts: Option<bool>,
    dsr: Option<bool>,
    ri: Option<bool>,
    cd: Option<bool>,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn friendly_open_error(path: &str, e: &serialport::Error) -> String {
    let msg = e.to_string();
    let lower = msg.to_lowercase();
    let in_use = format!(
        "{path} is in use by another program. Close other serial monitors \
         (Arduino IDE, another terminal window, etc.) and try again."
    );
    match e.kind() {
        serialport::ErrorKind::NoDevice => {
            format!("{path} was not found. Is the device plugged in? ({msg})")
        }
        serialport::ErrorKind::Io(ErrorKind::NotFound) => {
            format!("{path} was not found. Is the device plugged in?")
        }
        serialport::ErrorKind::Io(ErrorKind::PermissionDenied) if cfg!(target_os = "linux") => {
            format!(
                "Permission denied opening {path}. On Linux, add yourself to the serial group:\n  \
             sudo usermod -aG dialout $USER\nthen log out and back in."
            )
        }
        _ if lower.contains("busy")
            || lower.contains("access is denied")
            || lower.contains("permission denied") =>
        {
            in_use
        }
        _ => format!("Could not open {path}: {msg}"),
    }
}

fn is_not_a_tty(e: &serialport::Error) -> bool {
    let m = e.to_string().to_lowercase();
    m.contains("not a typewriter") || m.contains("inappropriate ioctl")
}

/// Writes everything, retrying on timeouts (e.g. while flow control holds us
/// off). Gives up on `cancel` or after `deadline`.
fn write_all_retry(
    port: &mut dyn SerialPort,
    mut data: &[u8],
    cancel: Option<&AtomicBool>,
    deadline: Option<Duration>,
) -> io::Result<()> {
    let start = Instant::now();
    while !data.is_empty() {
        if cancel.is_some_and(|c| c.load(SeqCst)) {
            return Err(io::Error::new(ErrorKind::Interrupted, "cancelled"));
        }
        match port.write(data) {
            Ok(0) => {
                return Err(io::Error::new(
                    ErrorKind::WriteZero,
                    "the port stopped accepting data",
                ))
            }
            Ok(n) => data = &data[n..],
            Err(e)
                if matches!(
                    e.kind(),
                    ErrorKind::TimedOut | ErrorKind::WouldBlock | ErrorKind::Interrupted
                ) =>
            {
                if deadline.is_some_and(|d| start.elapsed() > d) {
                    return Err(io::Error::new(
                        ErrorKind::TimedOut,
                        "the device is not accepting data (check the flow control setting)",
                    ));
                }
            }
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

fn reader_loop(
    mut port: Port,
    path: String,
    stop: Arc<AtomicBool>,
    data: Channel<InvokeResponseBody>,
    status: Channel<StatusEvent>,
    capture: Capture,
) {
    let mut buf = vec![0u8; 16 * 1024];
    let mut pending: Vec<u8> = Vec::with_capacity(BATCH_BYTES * 2);
    let mut first_at: Option<Instant> = None;
    let mut zero_reads = 0u32;

    let flush = |pending: &mut Vec<u8>| {
        if !pending.is_empty() {
            let _ = data.send(InvokeResponseBody::Raw(std::mem::take(pending)));
            if let Some(f) = capture.lock().unwrap().as_mut() {
                let _ = f.flush();
            }
        }
    };

    while !stop.load(SeqCst) {
        match port.read(&mut buf) {
            Ok(n) if n > 0 => {
                zero_reads = 0;
                if let Some(f) = capture.lock().unwrap().as_mut() {
                    let _ = f.write_all(&buf[..n]);
                }
                pending.extend_from_slice(&buf[..n]);
                first_at.get_or_insert_with(Instant::now);
            }
            Ok(_) => {
                // Zero-byte reads shouldn't happen normally; if they persist,
                // check whether the device vanished.
                zero_reads += 1;
                if zero_reads.is_multiple_of(50) {
                    let still_there = serialport::available_ports()
                        .map(|ps| ps.iter().any(|p| p.port_name == path))
                        .unwrap_or(true);
                    if !still_there {
                        flush(&mut pending);
                        let _ = status.send(StatusEvent::Lost {
                            message: format!("{path} disappeared"),
                        });
                        return;
                    }
                }
                thread::sleep(Duration::from_millis(2));
            }
            Err(e)
                if matches!(
                    e.kind(),
                    ErrorKind::TimedOut | ErrorKind::WouldBlock | ErrorKind::Interrupted
                ) => {}
            Err(e) => {
                flush(&mut pending);
                let _ = status.send(StatusEvent::Lost {
                    message: e.to_string(),
                });
                return;
            }
        }
        if let Some(t) = first_at {
            if pending.len() >= BATCH_BYTES || t.elapsed() >= BATCH_TIME {
                flush(&mut pending);
                first_at = None;
            }
        }
    }
    flush(&mut pending);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn list_ports() -> Result<Vec<PortInfo>, String> {
    #[allow(unused_mut)]
    let mut ports = serialport::available_ports().map_err(|e| e.to_string())?;

    // macOS lists every device twice (/dev/tty.X and /dev/cu.X). The cu.
    // ("call-out") form is the one terminal programs should use.
    #[cfg(target_os = "macos")]
    {
        let names: std::collections::HashSet<String> =
            ports.iter().map(|p| p.port_name.clone()).collect();
        ports.retain(|p| {
            !(p.port_name.starts_with("/dev/tty.")
                && names.contains(&p.port_name.replacen("/dev/tty.", "/dev/cu.", 1)))
        });
    }

    let mut out: Vec<PortInfo> = ports
        .into_iter()
        .map(|p| {
            let mut info = PortInfo {
                name: p.port_name,
                kind: "unknown".into(),
                vid: None,
                pid: None,
                serial_number: None,
                manufacturer: None,
                product: None,
            };
            match p.port_type {
                SerialPortType::UsbPort(u) => {
                    info.kind = "usb".into();
                    info.vid = Some(u.vid);
                    info.pid = Some(u.pid);
                    info.serial_number = u.serial_number;
                    info.manufacturer = u.manufacturer;
                    info.product = u.product;
                }
                SerialPortType::BluetoothPort => info.kind = "bluetooth".into(),
                SerialPortType::PciPort => info.kind = "pci".into(),
                SerialPortType::Unknown => {}
            }
            info
        })
        .collect();

    // USB devices first, then natural-ish order (COM2 before COM10).
    out.sort_by(|a, b| {
        (a.kind != "usb", a.name.len(), &a.name).cmp(&(b.kind != "usb", b.name.len(), &b.name))
    });
    Ok(out)
}

#[tauri::command]
pub async fn open_port(
    window: Window,
    state: State<'_, AppState>,
    config: PortConfig,
    on_data: Channel<InvokeResponseBody>,
    on_status: Channel<StatusEvent>,
) -> Result<OpenInfo, String> {
    let label = window.label().to_string();
    if let Some(old) = state.take_conn(&label) {
        old.shutdown();
    }

    let data_bits = match config.data_bits {
        5 => DataBits::Five,
        6 => DataBits::Six,
        7 => DataBits::Seven,
        _ => DataBits::Eight,
    };
    let parity = match config.parity.as_str() {
        "odd" => Parity::Odd,
        "even" => Parity::Even,
        _ => Parity::None,
    };
    let stop_bits = if config.stop_bits == 2 {
        StopBits::Two
    } else {
        StopBits::One
    };
    let flow = match config.flow.as_str() {
        "hardware" => FlowControl::Hardware,
        "software" => FlowControl::Software,
        _ => FlowControl::None,
    };
    if config.baud == 0 {
        return Err("Baud rate must be a positive number".into());
    }

    let open = |baud: u32| {
        serialport::new(&config.path, baud)
            .data_bits(data_bits)
            .parity(parity)
            .stop_bits(stop_bits)
            .flow_control(flow)
            .timeout(READ_TIMEOUT)
            .open()
    };
    let mut warnings = Vec::new();
    let mut port = match open(config.baud) {
        Ok(p) => p,
        // Virtual ports (pseudo-terminals from QEMU, socat, simulators…) have
        // no baud rate; on macOS setting one fails with ENOTTY. Baud 0 tells
        // the serialport crate to skip that step.
        Err(e) if is_not_a_tty(&e) => {
            let p = open(0).map_err(|e| friendly_open_error(&config.path, &e))?;
            warnings.push(
                "This is a virtual port, so the baud rate setting has no effect.".to_string(),
            );
            p
        }
        Err(e) => return Err(friendly_open_error(&config.path, &e)),
    };

    // DTR/RTS aren't supported by every device (e.g. some virtual ports), so
    // failures here are warnings, not errors.
    let virtual_port = !warnings.is_empty();
    if let Err(e) = port.write_data_terminal_ready(config.dtr) {
        if !virtual_port {
            warnings.push(format!("Could not set DTR: {e}"));
        }
    }
    if flow != FlowControl::Hardware {
        if let Err(e) = port.write_request_to_send(config.rts) {
            if !virtual_port {
                warnings.push(format!("Could not set RTS: {e}"));
            }
        }
    }

    let reader_port = port
        .try_clone()
        .map_err(|e| format!("Could not open {}: {e}", config.path))?;
    let stop = Arc::new(AtomicBool::new(false));
    let capture = state.capture_for(&label);
    let reader = {
        let stop = stop.clone();
        let path = config.path.clone();
        thread::Builder::new()
            .name(format!("serial-reader-{label}"))
            .spawn(move || reader_loop(reader_port, path, stop, on_data, on_status, capture))
            .map_err(|e| e.to_string())?
    };

    state.conns.lock().unwrap().insert(
        label,
        Conn {
            writer: Arc::new(Mutex::new(port)),
            stop,
            reader: Some(reader),
            send_cancel: Arc::new(AtomicBool::new(false)),
            sending: Arc::new(AtomicBool::new(false)),
            flow_none: flow == FlowControl::None,
        },
    );
    Ok(OpenInfo { warnings })
}

#[tauri::command]
pub async fn close_port(window: Window, state: State<'_, AppState>) -> Result<(), String> {
    if let Some(conn) = state.take_conn(window.label()) {
        conn.shutdown();
    }
    Ok(())
}

#[tauri::command]
pub async fn write_data(
    window: Window,
    state: State<'_, AppState>,
    data: Vec<u8>,
) -> Result<(), String> {
    let writer = state.writer(window.label())?;
    let mut port = writer.lock().unwrap();
    write_all_retry(port.as_mut(), &data, None, Some(TYPED_WRITE_DEADLINE))
        .map_err(|e| format!("Send failed: {e}"))
}

#[tauri::command]
pub async fn set_dtr(window: Window, state: State<'_, AppState>, on: bool) -> Result<(), String> {
    let writer = state.writer(window.label())?;
    let mut port = writer.lock().unwrap();
    port.write_data_terminal_ready(on)
        .map_err(|e| format!("Could not set DTR: {e}"))
}

#[tauri::command]
pub async fn set_rts(window: Window, state: State<'_, AppState>, on: bool) -> Result<(), String> {
    let writer = state.writer(window.label())?;
    let mut port = writer.lock().unwrap();
    port.write_request_to_send(on)
        .map_err(|e| format!("Could not set RTS: {e}"))
}

#[tauri::command]
pub async fn send_break(
    window: Window,
    state: State<'_, AppState>,
    millis: u64,
) -> Result<(), String> {
    let writer = state.writer(window.label())?;
    let port = writer.lock().unwrap();
    port.set_break()
        .map_err(|e| format!("Could not send break: {e}"))?;
    thread::sleep(Duration::from_millis(millis.clamp(10, 2000)));
    port.clear_break()
        .map_err(|e| format!("Could not clear break: {e}"))
}

/// Modem status lines. `None` means "not supported by this port".
/// Returns `None` overall if the port is busy (e.g. mid file-send chunk).
#[tauri::command]
pub async fn get_signals(
    window: Window,
    state: State<'_, AppState>,
) -> Result<Option<Signals>, String> {
    let writer = state.writer(window.label())?;
    let Ok(mut port) = writer.try_lock() else {
        return Ok(None);
    };
    Ok(Some(Signals {
        cts: port.read_clear_to_send().ok(),
        dsr: port.read_data_set_ready().ok(),
        ri: port.read_ring_indicator().ok(),
        cd: port.read_carrier_detect().ok(),
    }))
}

/// Sends a file's raw bytes. Returns the file size immediately; progress and
/// the final result arrive on `on_progress`.
#[tauri::command]
pub async fn send_file(
    window: Window,
    state: State<'_, AppState>,
    path: String,
    chunk_size: usize,
    chunk_delay_ms: u64,
    line_delay_ms: u64,
    on_progress: Channel<SendProgress>,
) -> Result<u64, String> {
    let data = std::fs::read(&path).map_err(|e| format!("Could not read {path}: {e}"))?;
    let (writer, cancel, sending, flow_none) = state.with_conn(window.label(), |c| {
        if c.sending.swap(true, SeqCst) {
            return Err("A file is already being sent".to_string());
        }
        c.send_cancel.store(false, SeqCst);
        Ok((
            c.writer.clone(),
            c.send_cancel.clone(),
            c.sending.clone(),
            c.flow_none,
        ))
    })?;

    let total = data.len() as u64;
    let chunk = chunk_size.clamp(1, 64 * 1024);
    thread::spawn(move || {
        let start = Instant::now();
        let mut pos = 0usize;
        let mut last_report = Instant::now();

        let sleep_cancellable = |ms: u64| {
            let until = Instant::now() + Duration::from_millis(ms);
            while Instant::now() < until && !cancel.load(SeqCst) {
                thread::sleep(
                    Duration::from_millis(5).min(until.saturating_duration_since(Instant::now())),
                );
            }
        };

        let result: io::Result<()> = (|| {
            while pos < data.len() {
                let mut end = (pos + chunk).min(data.len());
                let mut line_end = false;
                if line_delay_ms > 0 {
                    if let Some(i) = data[pos..end].iter().position(|&b| b == b'\n') {
                        end = pos + i + 1;
                        line_end = true;
                    }
                }
                {
                    let mut port = writer.lock().unwrap();
                    write_all_retry(port.as_mut(), &data[pos..end], Some(&cancel), None)?;
                }
                pos = end;
                if last_report.elapsed() >= Duration::from_millis(50) {
                    let _ = on_progress.send(SendProgress::Progress {
                        sent: pos as u64,
                        total,
                    });
                    last_report = Instant::now();
                }
                let delay = chunk_delay_ms + if line_end { line_delay_ms } else { 0 };
                if delay > 0 {
                    sleep_cancellable(delay);
                }
                if cancel.load(SeqCst) {
                    return Err(io::Error::new(ErrorKind::Interrupted, "cancelled"));
                }
            }
            // Wait for the OS to actually transmit (skipped with flow control,
            // where the device could hold us off indefinitely).
            if flow_none {
                let _ = writer.lock().unwrap().flush();
            }
            Ok(())
        })();

        sending.store(false, SeqCst);
        let sent = pos as u64;
        let msg = match result {
            Ok(()) => SendProgress::Done {
                sent,
                total,
                millis: start.elapsed().as_millis() as u64,
            },
            Err(_) if cancel.load(SeqCst) => SendProgress::Cancelled { sent, total },
            Err(e) => SendProgress::Failed {
                sent,
                total,
                message: e.to_string(),
            },
        };
        let _ = on_progress.send(msg);
    });
    Ok(total)
}

#[tauri::command]
pub async fn cancel_send(window: Window, state: State<'_, AppState>) -> Result<(), String> {
    state.with_conn(window.label(), |c| {
        c.send_cancel.store(true, SeqCst);
        Ok(())
    })
}

/// Records every received byte, unmodified, to `path`.
#[tauri::command]
pub async fn start_capture(
    window: Window,
    state: State<'_, AppState>,
    path: String,
    append: bool,
) -> Result<(), String> {
    let file = OpenOptions::new()
        .create(true)
        .write(true)
        .append(append)
        .truncate(!append)
        .open(&path)
        .map_err(|e| format!("Could not open {path}: {e}"))?;
    let cap = state.capture_for(window.label());
    let mut slot = cap.lock().unwrap();
    if let Some(mut old) = slot.take() {
        let _ = old.flush();
    }
    *slot = Some(BufWriter::new(file));
    Ok(())
}

#[tauri::command]
pub async fn stop_capture(window: Window, state: State<'_, AppState>) -> Result<(), String> {
    let cap = state.capture_for(window.label());
    let taken = cap.lock().unwrap().take();
    if let Some(mut f) = taken {
        f.flush().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn save_text(path: String, text: String) -> Result<(), String> {
    std::fs::write(&path, text).map_err(|e| format!("Could not save {path}: {e}"))
}
