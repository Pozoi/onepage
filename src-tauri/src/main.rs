// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{fs, io::ErrorKind, path::PathBuf};
use tauri::{ipc::Response, AppHandle, Manager};
use tauri_plugin_window_state::StateFlags;

/// The only config files the frontend may read or write. They live in the
/// OS config folder: ~/.config/app.onepage.reader on Linux,
/// ~/Library/Application Support/app.onepage.reader on macOS,
/// %APPDATA%\app.onepage.reader on Windows.
const CONFIG_FILES: [&str; 2] = ["settings", "library"];

fn config_path(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    if !CONFIG_FILES.contains(&name) {
        return Err(format!("unknown config file: {name}"));
    }
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{name}.json")))
}

/// Returns the file's JSON text, or None if it doesn't exist yet.
#[tauri::command]
fn read_config(app: AppHandle, name: String) -> Result<Option<String>, String> {
    match fs::read_to_string(config_path(&app, &name)?) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Writes via a temporary file so a crash never leaves half a file behind.
#[tauri::command]
fn write_config(app: AppHandle, name: String, contents: String) -> Result<(), String> {
    let path = config_path(&app, &name)?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, contents).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// Reads an EPUB file from disk and hands its bytes to the frontend.
#[tauri::command]
fn read_book(path: String) -> Result<Response, String> {
    if !path.to_lowercase().ends_with(".epub") {
        return Err("not an EPUB file".into());
    }
    match fs::read(&path) {
        Ok(bytes) => Ok(Response::new(bytes)),
        Err(e) if e.kind() == ErrorKind::NotFound => Err("file not found".into()),
        Err(e) => Err(e.to_string()),
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // Reopen the window at the size, place and maximized state it was
        // closed in (but never full screen: the app always starts in a window).
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(StateFlags::all() & !StateFlags::FULLSCREEN)
                .build(),
        )
        .invoke_handler(tauri::generate_handler![read_config, write_config, read_book])
        .run(tauri::generate_context!())
        .expect("error while running One Page");
}
