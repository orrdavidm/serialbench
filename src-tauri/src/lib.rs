//! SerialBench application entry point.
//!
//! The Rust side only does what a browser can't: talk to serial ports and
//! files. Everything visible lives in `../ui` (plain HTML/CSS/JS).

mod serial;

use std::sync::atomic::{AtomicU32, Ordering};
use tauri::Manager;

/// Opens another independent terminal window (each window has its own port).
#[tauri::command]
async fn new_window(app: tauri::AppHandle) -> Result<(), String> {
    static NEXT: AtomicU32 = AtomicU32::new(2);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    tauri::WebviewWindowBuilder::new(
        &app,
        format!("term{n}"),
        tauri::WebviewUrl::App("index.html".into()),
    )
    .title("SerialBench")
    .inner_size(1000.0, 700.0)
    .min_inner_size(640.0, 400.0)
    .build()
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(serial::AppState::default())
        .invoke_handler(tauri::generate_handler![
            new_window,
            serial::list_ports,
            serial::open_port,
            serial::close_port,
            serial::write_data,
            serial::set_dtr,
            serial::set_rts,
            serial::send_break,
            serial::get_signals,
            serial::send_file,
            serial::cancel_send,
            serial::start_capture,
            serial::stop_capture,
            serial::save_text,
        ])
        .on_window_event(|window, event| {
            // Release the port and close any capture file when a window goes away.
            if let tauri::WindowEvent::Destroyed = event {
                window.state::<serial::AppState>().cleanup(window.label());
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running SerialBench");
}
