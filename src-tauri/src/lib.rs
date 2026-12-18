use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_libmpv::MpvExt;
#[cfg(windows)]
use tauri_plugin_opener::OpenerExt;

// Must mirror src/utils.ts's VIDEO_EXTENSIONS -- there's no practical way to
// share a single source of truth between the Rust and TS sides for a list
// this small, so keep the two in sync by hand if either changes.
const VIDEO_EXTENSIONS: &[&str] = &[
    "mp4", "mkv", "avi", "mov", "webm", "m4v", "flv", "wmv", "ts", "mpg", "mpeg",
];

fn is_video_path(arg: &str) -> bool {
    let lower = arg.to_lowercase();
    VIDEO_EXTENSIONS
        .iter()
        .any(|ext| lower.ends_with(&format!(".{ext}")))
}

// `args[0]` is always the exe's own path, never the file to open -- skip it.
// The rest are OS-launch argv (double-clicking an associated file passes its
// full path as the sole argument) or single-instance's forwarded argv from a
// second launch attempt; either way, the first argument that looks like a
// video path (not a flag, not something else) is what we want.
fn find_video_arg(args: &[String]) -> Option<String> {
    args.iter().skip(1).find(|a| is_video_path(a)).cloned()
}

struct InitialFile(Mutex<Option<String>>);

// Read (not consumed) by the frontend on startup: the initial OS-launch
// file must stay queryable idempotently, because the webview can be
// recreated (StrictMode double-mount in dev, or a runtime webview reload)
// and re-request it -- `.take()` would have cleared it and silently lost
// the file on that second request.
#[tauri::command]
// Async per the repo's Tauri 2 rules -- and async commands taking a
// reference input (State<'_,>) must return Result (Tauri's macro
// requires it to encode the borrow into the returned IPC message).
async fn get_initial_file(state: tauri::State<'_, InitialFile>) -> Result<Option<String>, String> {
    // A poisoned mutex (a panic while holding it elsewhere) must not take
    // the whole IPC down -- report "no initial file" instead.
    Ok(state.0.lock().ok().and_then(|g| g.clone()))
}

// Opens Windows' Default Apps settings page, scoped directly to Libre Media
// Player when possible instead of the generic list the user would
// otherwise have to search through themselves.
//
// The registration name written by windows/hooks.nsh's NSIS_HOOK_POSTINSTALL
// ("Libre Media Player") lives under either HKCU or HKLM
// \Software\RegisteredApplications depending on the NSIS install mode
// (tauri.conf.json doesn't override bundle.windows.nsis.installMode, so the
// default -- per-user, HKCU -- is what a normal install produces; HKLM is
// only checked as a fallback in case a future config change switches to
// perMachine/both). Per Microsoft's ms-settings:defaultapps URI scheme
// (Windows 11 21H2+ with the 2023-04 update or later), passing the matching
// registeredAppUser/registeredAppMachine query param deep-links straight to
// that app's page; an app that isn't registered there at all (e.g. running
// via `tauri dev`, never installed) falls back to the plain
// ms-settings:defaultapps list.
#[cfg(windows)]
const DEFAULT_APPS_REG_NAME: &str = "Libre Media Player";
#[cfg(windows)]
const DEFAULT_APPS_REG_PATH: &str = "Software\\RegisteredApplications";

// Pure, independently-testable URI builder -- separated from the actual
// registry read (is_registered_user/is_registered_machine are plain bools
// the caller determines however it wants) so the branching logic itself
// can be covered by a unit test without needing a real Windows registry.
#[cfg(windows)]
fn default_apps_settings_uri(is_registered_user: bool, is_registered_machine: bool) -> String {
    // DEFAULT_APPS_REG_NAME is a fixed, known constant (only a space, no
    // other character needing escaping) -- a full percent-encoding crate
    // would be overkill for one literal string.
    let encoded_name = DEFAULT_APPS_REG_NAME.replace(' ', "%20");
    if is_registered_user {
        format!("ms-settings:defaultapps?registeredAppUser={encoded_name}")
    } else if is_registered_machine {
        format!("ms-settings:defaultapps?registeredAppMachine={encoded_name}")
    } else {
        "ms-settings:defaultapps".to_string()
    }
}

#[cfg(windows)]
#[tauri::command]
async fn open_default_apps_settings(app: tauri::AppHandle) -> Result<(), String> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::{HKEY, RegKey};

    let is_registered = |hive: HKEY| -> bool {
        RegKey::predef(hive)
            .open_subkey(DEFAULT_APPS_REG_PATH)
            .and_then(|key| key.get_value::<String, _>(DEFAULT_APPS_REG_NAME))
            .is_ok()
    };

    let uri = default_apps_settings_uri(
        is_registered(HKEY_CURRENT_USER),
        is_registered(HKEY_LOCAL_MACHINE),
    );

    app.opener()
        .open_url(uri, None::<&str>)
        .map_err(|e| format!("Impossible d'ouvrir les réglages Windows : {e}"))
}

#[cfg(not(windows))]
#[tauri::command]
async fn open_default_apps_settings() -> Result<(), String> {
    Err("Réglages des applications par défaut disponibles uniquement sur Windows".to_string())
}

// Whitelist of mpv input commands the webview may send. The plugin's own
// `command` IPC is deliberately NOT granted to the webview (capabilities has
// no libmpv:allow-command): mpv exposes dangerous commands such as `run`
// (shell execution), so every command from the frontend goes through this
// app-side gate instead. Anything outside the whitelist is rejected before
// touching mpv.
const MPV_ALLOWED_COMMANDS: &[&str] = &[
    "loadfile",
    "seek",
    "add",
    "stop",
    "sub-add",
    "screenshot-to-file",
    "set_property",
];

fn is_mpv_command_allowed(name: &str) -> bool {
    MPV_ALLOWED_COMMANDS.contains(&name)
}

#[tauri::command]
async fn mpv_command(
    window: tauri::WebviewWindow,
    name: String,
    args: Vec<serde_json::Value>,
) -> Result<(), String> {
    if !is_mpv_command_allowed(&name) {
        return Err(format!("commande mpv non autorisée : {name}"));
    }
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    // The FFI call blocks the calling thread; run it on a blocking worker
    // exactly like the plugin's own command handler does.
    tauri::async_runtime::spawn_blocking(move || app.mpv().command(&name, &args, &label))
        .await
        .map_err(|e| format!("tâche mpv interrompue : {e}"))?
        .map_err(|e| e.to_string())
}

fn path_exists_sync(path: &str) -> bool {
    std::path::Path::new(path).exists()
}

// Existence probe for ARBITRARY paths (screenshots next to the video, resume
// map keys, recents, sidecar subtitles -- all can live anywhere on disk).
// Done app-side so the webview needs no fs scope beyond $APPCONFIG: the old
// fs:allow-exists "**" wildcard let any webview script probe the existence of
// any file on the machine.
#[tauri::command]
async fn path_exists(path: String) -> Result<bool, String> {
    Ok(path_exists_sync(&path))
}

fn focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // args_os + lossy conversion, NOT std::env::args(): the latter PANICS
    // on any non-UTF-8 argument (e.g. a legacy-code-page path from an old
    // renamer), which would abort the launch with no window at all. The
    // lossy conversion matches what tauri-plugin-single-instance itself
    // does for forwarded launches, so both paths see the same lossy path.
    let initial_file = find_video_arg(
        &std::env::args_os()
            .map(|a| a.to_string_lossy().into_owned())
            .collect::<Vec<_>>(),
    );

    let mut builder = tauri::Builder::default();

    // Must be the very first plugin registered (see tauri-plugin-single-instance
    // docs) so it can intercept a second launch before anything else runs.
    // Without this, double-clicking a second video file while Libre Media Player is
    // already open spawns a whole separate window/mpv instance instead of
    // reusing the existing one.
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            focus_main_window(app);
            if let Some(path) = find_video_arg(&args) {
                // Also stash the forwarded path into the initial-file state
                // BEFORE emitting: during a cold start the frontend has not
                // attached its open-file listener yet and the emit below is
                // silently lost -- the later get_initial_file pull still
                // sees (and plays) the newest requested file instead of
                // dropping it. Once the app is warm the listener is long
                // attached and the emit is the fast path.
                if let Some(state) = app.try_state::<InitialFile>()
                    && let Ok(mut guard) = state.0.lock()
                {
                    *guard = Some(path.clone());
                }
                let _ = app.emit("open-file", path);
            }
        }));
    }

    // Logging is registered on the builder (not in setup) so log lines emitted
    // while the other plugins register are captured too. It stays enabled in
    // PRODUCTION: without it, a bug reported by a user (file that won't play,
    // mpv init failure, broken file association) leaves nothing to diagnose
    // with. Debug builds keep the verbose Info level; release builds log only
    // warnings and errors, so regular playback produces no log noise.
    let log_level = if cfg!(debug_assertions) {
        log::LevelFilter::Info
    } else {
        log::LevelFilter::Warn
    };

    let result = builder
        .plugin(
            tauri_plugin_log::Builder::default()
                .level(log_level)
                .build(),
        )
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        // Auto-update (roadmap #63): release-please already cuts GitHub
        // releases; the updater plugin lets the installed app check them
        // and self-update. Endpoint/keys live in tauri.conf.json.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_libmpv::init())
        .manage(InitialFile(Mutex::new(initial_file)))
        .invoke_handler(tauri::generate_handler![
            get_initial_file,
            open_default_apps_settings,
            mpv_command,
            path_exists
        ])
        .run(tauri::generate_context!());

    // Not .expect(): a panic here is invisible in release builds
    // (windows_subsystem = "windows" hides the console window), so the
    // failure would look like the app silently not starting. Log + exit.
    if let Err(e) = result {
        log::error!("error while building tauri application: {e}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mpv_command_whitelist_allows_only_the_safe_commands() {
        for cmd in [
            "loadfile",
            "seek",
            "add",
            "stop",
            "sub-add",
            "screenshot-to-file",
            "set_property",
        ] {
            assert!(is_mpv_command_allowed(cmd), "{cmd} should be allowed");
        }
        // `run` executes a shell command through mpv -- the exact reason the
        // webview never gets the raw plugin command IPC.
        for cmd in ["run", "quit", "playlist-clear", "loadlist", ""] {
            assert!(!is_mpv_command_allowed(cmd), "{cmd} must be rejected");
        }
    }

    #[test]
    fn path_exists_sync_reports_missing_and_present_paths() {
        assert!(!path_exists_sync(
            "C:\\definitely\\not\\a\\real\\path-9f3b2c\\file.mkv"
        ));
        assert!(path_exists_sync("."));
    }

    #[test]
    fn is_video_path_matches_every_supported_extension_case_insensitively() {
        for ext in VIDEO_EXTENSIONS {
            assert!(is_video_path(&format!("movie.{ext}")));
            assert!(is_video_path(&format!("MOVIE.{}", ext.to_uppercase())));
        }
        assert!(!is_video_path("document.pdf"));
        assert!(!is_video_path("no-extension"));
    }

    #[test]
    fn find_video_arg_skips_argv0_and_non_video_args() {
        let args = vec![
            "libre-media-player.exe".to_string(),
            "--some-flag".to_string(),
            "C:\\videos\\movie.mkv".to_string(),
        ];
        assert_eq!(
            find_video_arg(&args),
            Some("C:\\videos\\movie.mkv".to_string())
        );
    }

    #[test]
    fn find_video_arg_returns_none_when_no_arg_looks_like_a_video() {
        let args = vec!["libre-media-player.exe".to_string(), "--flag".to_string()];
        assert_eq!(find_video_arg(&args), None);
    }

    // Covers open_default_apps_settings' URI-selection logic (the part that
    // doesn't need a real Windows registry): HKCU takes priority over HKLM
    // (a normal per-user NSIS install only ever writes HKCU, but a future
    // perMachine/both install mode could have both -- HKCU should still
    // win since it's what NSIS_HOOK_POSTINSTALL's default produces), HKLM
    // is used when that's the only one registered, and an app registered
    // in neither falls back to the generic (non-deep-linked) settings page
    // instead of producing a URI pointing at a registration that doesn't
    // exist.
    #[cfg(windows)]
    #[test]
    fn default_apps_settings_uri_prefers_hkcu_over_hklm() {
        assert_eq!(
            default_apps_settings_uri(true, true),
            "ms-settings:defaultapps?registeredAppUser=Libre%20Media%20Player",
        );
    }

    #[cfg(windows)]
    #[test]
    fn default_apps_settings_uri_falls_back_to_hklm_when_only_machine_registered() {
        assert_eq!(
            default_apps_settings_uri(false, true),
            "ms-settings:defaultapps?registeredAppMachine=Libre%20Media%20Player",
        );
    }

    #[cfg(windows)]
    #[test]
    fn default_apps_settings_uri_falls_back_to_generic_page_when_unregistered() {
        assert_eq!(
            default_apps_settings_uri(false, false),
            "ms-settings:defaultapps"
        );
    }
}
