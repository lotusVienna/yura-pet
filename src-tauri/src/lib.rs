use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WindowEvent,
};

const PET_LABEL: &str = "pet";
/// 前端收到后执行受控关闭；只有前端确认持久化完成后 Rust 才退出。
const QUIT_EVENT: &str = "yura:quit";

/// Rust 端只记录是否已确认退出，绝不因固定延时而强制终止进程。
struct ShutdownState(AtomicBool);

/// 托盘是否创建成功。创建失败时禁止“隐藏到托盘”，避免窗口隐藏后无法找回。
struct TrayState(AtomicBool);

fn show_pet(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(PET_LABEL) {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn hide_pet(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(PET_LABEL) {
        let _ = w.hide();
    }
}

fn toggle_pet(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(PET_LABEL) {
        if w.is_visible().unwrap_or(true) {
            let _ = w.hide();
        } else {
            show_pet(app);
        }
    }
}

/// 请求退出只发出事件，不自行退出；前端完成持久化后必须显式确认。
fn emit_quit_request(app: &AppHandle) {
    if let Err(error) = app.emit(QUIT_EVENT, ()) {
        eprintln!("[Yura Pet] failed to emit shutdown request: {error}");
    }
}

#[tauri::command]
fn request_quit(app: AppHandle) {
    emit_quit_request(&app);
}

#[tauri::command]
fn confirm_shutdown(app: AppHandle, state: State<'_, ShutdownState>) -> Result<(), String> {
    if state.0.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn cancel_shutdown(state: State<'_, ShutdownState>) {
    state.0.store(false, Ordering::SeqCst);
}

#[tauri::command]
fn chat_db_path(app: AppHandle) -> Result<String, String> {
    Ok(chat_db_file(&app)?.to_string_lossy().to_string())
}

#[tauri::command]
fn chat_db_read(app: AppHandle) -> Result<Option<Vec<u8>>, String> {
    let path = chat_db_file(&app)?;
    if !path.exists() {
        return Ok(None);
    }
    std::fs::read(&path).map(Some).map_err(|e| format!("读取数据库失败: {e}"))
}

#[tauri::command]
fn chat_db_write(app: AppHandle, bytes: Vec<u8>) -> Result<(), String> {
    let path = chat_db_file(&app)?;
    let tmp = path.with_extension("sqlite.tmp");
    if let Err(e) = std::fs::write(&tmp, &bytes) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("写入数据库失败: {e}"));
    }
    if let Err(e) = replace_db_file(&tmp, &path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("替换数据库失败: {e}"));
    }
    Ok(())
}

/// 跨平台替换已有数据库文件。
/// Linux: rename 可原子覆盖。
/// Windows: MoveFileExW + REPLACE_EXISTING，避免 rename 在目标已存在时失败。
/// 失败时不删除目标文件。
fn replace_db_file(tmp: &std::path::Path, dest: &std::path::Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
        const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
        #[link(name = "kernel32")]
        extern "system" {
            fn MoveFileExW(existing: *const u16, new: *const u16, flags: u32) -> i32;
        }
        let to_wide = |p: &std::path::Path| {
            p.as_os_str().encode_wide().chain(std::iter::once(0)).collect::<Vec<u16>>()
        };
        let src = to_wide(tmp);
        let dst = to_wide(dest);
        let ok = unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        std::fs::rename(tmp, dest)
    }
}

fn chat_db_file(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建应用数据目录 {}: {e}", dir.display()))?;
    Ok(dir.join("yura-chat.sqlite"))
}

#[tauri::command]
fn hide_to_tray(app: AppHandle, state: State<'_, TrayState>) -> Result<(), String> {
    if !state.0.load(Ordering::SeqCst) {
        return Err("系统托盘不可用，已取消隐藏".into());
    }
    hide_pet(&app);
    Ok(())
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "tray-show", "显示桌宠", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "tray-hide", "隐藏桌宠", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "tray-quit", "退出 Yura Pet", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &hide, &sep, &quit])?;

    let mut builder = TrayIconBuilder::with_id("yura-tray")
        .tooltip("Yura Pet")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-show" => show_pet(app),
            "tray-hide" => hide_pet(app),
            "tray-quit" => emit_quit_request(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            // 左键单击托盘图标：切换显示/隐藏；右键由系统弹出菜单
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_pet(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    } else {
        eprintln!("[Yura Pet] default window icon missing, tray icon may be blank");
    }

    builder.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(TrayState(AtomicBool::new(false)))
        .manage(ShutdownState(AtomicBool::new(false)))
        .invoke_handler(tauri::generate_handler![request_quit, confirm_shutdown, cancel_shutdown, hide_to_tray, chat_db_path, chat_db_read, chat_db_write])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let app = window.app_handle();
                let tray_available = app.state::<TrayState>().0.load(Ordering::SeqCst);
                if tray_available {
                    hide_pet(&app);
                } else {
                    emit_quit_request(&app);
                }
            }
        })
        .setup(|app| {
            eprintln!("[Yura Pet] started");
            match setup_tray(app.handle()) {
                Ok(()) => {
                    app.state::<TrayState>().0.store(true, Ordering::SeqCst);
                }
                Err(e) => {
                    // 托盘失败不应阻止桌宠启动：仍可通过右键菜单 / Alt+F4 退出
                    eprintln!("[Yura Pet] tray setup failed: {}", e);
                }
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .unwrap_or_else(|e| {
            eprintln!("[Yura Pet] failed to run: {}", e);
            std::process::exit(1);
        });
}
