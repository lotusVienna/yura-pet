use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State,
};

const PET_LABEL: &str = "pet";
/// 前端收到后执行清理（取消 AI 请求、停止动画/定时器），再调用 quit_app。
const QUIT_EVENT: &str = "yura:quit";
/// 前端清理的最长等待时间，超时后 Rust 端强制退出，保证“退出”一定生效。
const QUIT_FALLBACK_MS: u64 = 1500;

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

/// 请求退出：先通知前端做清理；前端未响应（例如 WebView 已卡死）时兜底强制退出。
fn request_quit(app: &AppHandle) {
    let _ = app.emit(QUIT_EVENT, ());
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(QUIT_FALLBACK_MS));
        handle.exit(0);
    });
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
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
            "tray-quit" => request_quit(app),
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
        .invoke_handler(tauri::generate_handler![quit_app, hide_to_tray])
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
