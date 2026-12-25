use std::sync::Mutex;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::NewWindowResponse,
    AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindowBuilder,
};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

const MAIN_WINDOW: &str = "main";
const TRAY_ID: &str = "quantmail-tray";
const HOME_URL: &str = "https://quantmail.in/";
/// Debug builds only: point the main window at a local dev server, e.g. http://localhost:3000/.
const DEV_ORIGIN_ENV: &str = "QUANTMAIL_DESKTOP_DEV_ORIGIN";
const UNREAD_EVENT: &str = "quantmail://unread";
const DEEP_LINK_EVENT: &str = "quantmail://deep-link";
/// A mailto: link clicked inside the webview. The web app opens Compose instead of the OS handler.
const MAILTO_EVENT: &str = "quantmail://mailto";

/// Deep links received at launch, before the web app has attached its listener.
#[derive(Default)]
struct PendingDeepLinks(Mutex<Vec<String>>);

/// Returns and clears the queued launch deep links. The web bridge calls this once after it subscribes.
#[tauri::command]
fn take_pending_deep_links(state: tauri::State<'_, PendingDeepLinks>) -> Vec<String> {
    match state.0.lock() {
        Ok(mut queue) => std::mem::take(&mut *queue),
        Err(_) => Vec::new(),
    }
}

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

/// Navigation guard for the main webview: keep QuantMail origins in-app and
/// hand every other http(s) or mailto destination to the OS, denying the
/// navigation in the webview.
fn handle_navigation(app: &AppHandle, url: &Url) -> bool {
    match url.scheme() {
        "tauri" => true,
        "mailto" => {
            // Never hand mailto to the OS: when QuantMail is the default mail app that reopens this app.
            let _ = app.emit(MAILTO_EVENT, url.as_str());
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

/// Start URL for the main window. Release builds always use QuantMail production.
fn resolve_home_url() -> Url {
    let default = Url::parse(HOME_URL).expect("valid QuantMail home URL");
    if !cfg!(debug_assertions) {
        return default;
    }
    match std::env::var(DEV_ORIGIN_ENV) {
        Ok(raw) if !raw.trim().is_empty() => match Url::parse(raw.trim()) {
            Ok(url)
                if matches!(url.scheme(), "http" | "https")
                    && matches!(url.host_str(), Some("localhost") | Some("127.0.0.1")) =>
            {
                url
            }
            _ => {
                eprintln!("[quantmail-desktop] ignoring {DEV_ORIGIN_ENV}: must be a localhost http(s) URL");
                default
            }
        },
        _ => default,
    }
}

fn create_main_window(app: &tauri::App) -> tauri::Result<()> {
    let navigation_handle = app.handle().clone();
    let new_window_handle = app.handle().clone();
    let dev_origin = std::env::var(DEV_ORIGIN_ENV).ok().filter(|value| !value.trim().is_empty());

    // Keep the tauri.conf.json window (background color, etc.) unless a dev origin is set.
    let builder = match (dev_origin.is_some(), app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == MAIN_WINDOW)
        .cloned())
    {
        (false, Some(window_config)) => WebviewWindowBuilder::from_config(app.handle(), &window_config)?,
        _ => WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::External(resolve_home_url()))
            .title("QuantMail")
            .inner_size(1280.0, 860.0)
            .min_inner_size(960.0, 640.0),
    };

    builder
        .on_navigation(move |url| handle_navigation(&navigation_handle, url))
        // target="_blank" and window.open() go to the OS browser instead of a new webview window.
        .on_new_window(move |url, _features| {
            open_external(&new_window_handle, url.as_str());
            NewWindowResponse::Deny
        })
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
        .manage(PendingDeepLinks::default())
        .invoke_handler(tauri::generate_handler![
            set_unread_badge,
            notify_new_mail,
            take_pending_deep_links
        ])
        .setup(|app| {
            use tauri_plugin_deep_link::DeepLinkExt;

            create_main_window(app)?;
            setup_tray(app)?;

            #[cfg(any(target_os = "linux", all(debug_assertions, windows)))]
            {
                if let Err(error) = app.deep_link().register_all() {
                    eprintln!("[quantmail-desktop] deep-link register_all failed: {error}");
                }
            }

            // Warm links: the page is already loaded, so emit directly.
            let deep_link_handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                let urls: Vec<String> = event.urls().into_iter().map(|url| url.to_string()).collect();
                let _ = deep_link_handle.emit(DEEP_LINK_EVENT, urls);
                focus_main_window(&deep_link_handle);
            });

            // Cold start: the page has not attached listeners yet, so queue the launch URLs.
            // The web bridge drains the queue with take_pending_deep_links.
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                let urls: Vec<String> = urls.iter().map(|url| url.to_string()).collect();
                let state = app.state::<PendingDeepLinks>();
                if let Ok(mut queue) = state.0.lock() {
                    queue.extend(urls);
                }
            }

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running QuantMail desktop");
}
