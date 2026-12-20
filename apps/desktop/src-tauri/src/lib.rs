use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindowBuilder,
};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

const MAIN_WINDOW: &str = "main";
const TRAY_ID: &str = "quantmail-tray";
const HOME_URL: &str = "https://quantmail.in/";
const UNREAD_EVENT: &str = "quantmail://unread";
const DEEP_LINK_EVENT: &str = "quantmail://deep-link";

/// Hosts the embedded webview may navigate to. Everything else opens in the
/// system browser instead.
fn is_allowed_web_host(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();

    matches!(
        host.as_str(),
        "quantmail.in" | "www.quantmail.in" | "id.quantmail.in" | "api.quantmail.in"
    ) || host.ends_with(".quantmail.in")
        || host.ends_with(".quantrinity.in")
        || host == "tauri.localhost"
        || (cfg!(debug_assertions) && matches!(host.as_str(), "localhost" | "127.0.0.1"))
}

fn open_external(app: &AppHandle, url: &str) {
    if let Err(error) = app.opener().open_url(url, None::<&str>) {
        eprintln!("[quantmail-desktop] failed to open external url {url}: {error}");
    }
}

/// Navigation guard for the main webview: keep QuantMail origins in-app,
/// hand `mailto:` and every other http(s) destination to the OS browser and
/// deny the navigation in the webview.
fn handle_navigation(app: &AppHandle, url: &Url) -> bool {
    match url.scheme() {
        "tauri" => true,
        "mailto" => {
            open_external(app, url.as_str());
            false
        }
        "http" | "https" => {
            let allowed = url
                .host_str()
                .map(is_allowed_web_host)
                .unwrap_or(false);

            if allowed {
                true
            } else {
                open_external(app, url.as_str());
                false
            }
        }
        _ => false,
    }
}

fn focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn create_main_window(app: &tauri::App) -> tauri::Result<()> {
    let navigation_handle = app.handle().clone();

    let builder = if let Some(window_config) = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == MAIN_WINDOW)
        .cloned()
    {
        WebviewWindowBuilder::from_config(app.handle(), &window_config)?
    } else {
        WebviewWindowBuilder::new(
            app,
            MAIN_WINDOW,
            WebviewUrl::External(HOME_URL.parse().expect("valid QuantMail home URL")),
        )
        .title("QuantMail")
        .inner_size(1280.0, 860.0)
        .min_inner_size(960.0, 640.0)
    };

    builder
        .on_navigation(move |url| handle_navigation(&navigation_handle, url))
        .build()?;

    Ok(())
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let open_item = MenuItem::with_id(app, "open", "Open QuantMail", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open_item, &quit_item])?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("QuantMail")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => focus_main_window(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                focus_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

/// Update the system tray tooltip/title and broadcast the unread count so the
/// web client (or other desktop windows) can react.
#[tauri::command]
fn set_unread_badge(app: AppHandle, count: u32) -> Result<(), String> {
    let label = format!("QuantMail — {count} unread");

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(label.as_str()));
        let _ = tray.set_title(Some(label.as_str()));
    }

    app.emit(UNREAD_EVENT, count)
        .map_err(|error| error.to_string())
}

/// Send a native OS notification for newly arrived mail.
#[tauri::command]
fn notify_new_mail(app: AppHandle, title: String, body: String) -> Result<(), String> {
    let title = if title.trim().is_empty() {
        "New mail".to_string()
    } else {
        title
    };

    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|error| error.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_deep_link::init())
        .invoke_handler(tauri::generate_handler![set_unread_badge, notify_new_mail])
        .setup(|app| {
            create_main_window(app)?;
            setup_tray(app)?;

            #[cfg(any(target_os = "linux", all(debug_assertions, windows)))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;

                if let Err(error) = app.deep_link().register_all() {
                    eprintln!("[quantmail-desktop] deep-link register_all failed: {error}");
                }
            }

            use tauri_plugin_deep_link::DeepLinkExt;

            let deep_link_handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                let urls: Vec<String> = event.urls().into_iter().map(|url| url.to_string()).collect();
                let _ = deep_link_handle.emit(DEEP_LINK_EVENT, urls);
                focus_main_window(&deep_link_handle);
            });

            if let Ok(Some(urls)) = app.deep_link().get_current() {
                let urls: Vec<String> = urls.iter().map(|url| url.to_string()).collect();
                let _ = app.handle().emit(DEEP_LINK_EVENT, urls);
            }

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running QuantMail desktop");
}
