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
const SUBTITLE_EXTENSIONS: &[&str] = &["srt", "ass", "ssa", "vtt", "sub", "idx"];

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
    args.iter()
        .skip(1)
        .find(|a| !a.starts_with('-') && is_video_path(a))
        .cloned()
}

struct InitialFile(Mutex<Option<String>>);

// The last successfully loaded media path is kept app-side so screenshot and
// sidecar probes can be tied to the file the user actually opened.
struct CurrentMedia(Mutex<Option<String>>);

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
        .map_err(|e| format!("failed to open default apps settings: {e}"))
}

#[cfg(not(windows))]
#[tauri::command]
async fn open_default_apps_settings() -> Result<(), String> {
    Err("default apps settings are only available on Windows".to_string())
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
];

fn is_mpv_command_allowed(name: &str) -> bool {
    MPV_ALLOWED_COMMANDS.contains(&name)
}

fn finite_json_number(value: &serde_json::Value) -> bool {
    value.as_f64().is_some_and(|number| number.is_finite())
}

fn json_number_in_range(value: &serde_json::Value, min: f64, max: f64) -> bool {
    value
        .as_f64()
        .is_some_and(|number| number.is_finite() && number >= min && number <= max)
}

fn valid_path_string(path: &str) -> bool {
    !path.is_empty() && !path.contains('\0') && path.len() <= 32_768
}

fn valid_path_value(value: &serde_json::Value) -> bool {
    value.as_str().is_some_and(valid_path_string)
}

fn has_parent_traversal(path: &str) -> bool {
    path.replace('\\', "/")
        .split('/')
        .any(|component| component == "..")
}

fn comparable_path(path: &str) -> String {
    let normalized = path.replace('\\', "/");
    let trimmed = if normalized.len() > 1 {
        normalized.trim_end_matches('/')
    } else {
        normalized.as_str()
    };
    trimmed.to_lowercase()
}

fn path_is_within(path: &str, directory: &std::path::Path) -> bool {
    if has_parent_traversal(path) {
        return false;
    }
    let candidate = comparable_path(path);
    let base = comparable_path(&directory.to_string_lossy());
    if base.is_empty() {
        return false;
    }
    if candidate == base {
        return true;
    }
    if base == "/" {
        return candidate.starts_with('/');
    }
    candidate
        .strip_prefix(&base)
        .is_some_and(|rest| rest.starts_with('/'))
}

fn path_parts(path: &str) -> Option<(String, String)> {
    let normalized = path.replace('\\', "/");
    if let Some(slash) = normalized.rfind('/') {
        Some((
            normalized[..=slash].to_string(),
            normalized[slash + 1..].to_string(),
        ))
    } else {
        // Relative CLI paths such as `movie.mkv` have no directory component;
        // treat them as sharing the current directory with `movie.srt`.
        Some((String::new(), normalized))
    }
}

fn media_stem(name: &str) -> Option<&str> {
    if name.is_empty() {
        return None;
    }
    match name.rfind('.') {
        Some(0) => None,
        Some(dot) => Some(&name[..dot]),
        None => Some(name),
    }
}

fn screenshot_destination_allowed(current: &str, destination: &str) -> bool {
    if !valid_path_string(current)
        || !valid_path_string(destination)
        || has_parent_traversal(current)
        || has_parent_traversal(destination)
    {
        return false;
    }
    let Some((current_dir, current_name)) = path_parts(current) else {
        return false;
    };
    let Some((destination_dir, destination_name)) = path_parts(destination) else {
        return false;
    };
    if comparable_path(&current_dir) != comparable_path(&destination_dir) {
        return false;
    }
    let Some(current_stem) = media_stem(&current_name) else {
        return false;
    };
    let destination_name = destination_name.to_lowercase();
    let Some(destination_base) = destination_name.strip_suffix(".png") else {
        return false;
    };
    let Some(suffix) = destination_base.strip_prefix(&current_stem.to_lowercase()) else {
        return false;
    };
    suffix.strip_prefix('.').is_some_and(|number| {
        !number.is_empty()
            && number.bytes().all(|byte| byte.is_ascii_digit())
            && number.parse::<u32>().is_ok_and(|number| number > 0)
    })
}

fn sidecar_path_allowed(current: &str, candidate: &str) -> bool {
    if !valid_path_string(current)
        || !valid_path_string(candidate)
        || has_parent_traversal(current)
        || has_parent_traversal(candidate)
    {
        return false;
    }
    let Some((current_dir, current_name)) = path_parts(current) else {
        return false;
    };
    let Some((candidate_dir, candidate_name)) = path_parts(candidate) else {
        return false;
    };
    if comparable_path(&current_dir) != comparable_path(&candidate_dir) {
        return false;
    }
    let Some((_, extension)) = candidate_name.rsplit_once('.') else {
        return false;
    };
    if !SUBTITLE_EXTENSIONS.contains(&extension.to_lowercase().as_str()) {
        return false;
    }
    let Some(current_stem) = media_stem(&current_name) else {
        return false;
    };
    candidate_name
        .to_lowercase()
        .starts_with(&format!("{}.", current_stem.to_lowercase()))
}

fn path_exists_request_allowed(
    path: &str,
    config_dir: Option<&std::path::Path>,
    current_media: Option<&str>,
) -> bool {
    if !valid_path_string(path) || has_parent_traversal(path) {
        return false;
    }
    if config_dir.is_some_and(|directory| path_is_within(path, directory)) {
        return true;
    }
    // Recents and resume entries may refer to older media files, including
    // relative paths supplied on the CLI. Other arbitrary files are not.
    if is_video_path(path) {
        return true;
    }
    let Some(current) = current_media else {
        return false;
    };
    sidecar_path_allowed(current, path) || screenshot_destination_allowed(current, path)
}

fn current_media_path(state: &CurrentMedia) -> Result<Option<String>, String> {
    state
        .0
        .lock()
        .map(|guard| guard.clone())
        .map_err(|_| "état mpv indisponible".to_string())
}

fn set_current_media(state: &CurrentMedia, path: Option<String>) -> Result<(), String> {
    let mut guard = state
        .0
        .lock()
        .map_err(|_| "état mpv indisponible".to_string())?;
    *guard = path;
    Ok(())
}

fn valid_screenshot_path(value: &serde_json::Value) -> bool {
    valid_path_value(value)
        && value
            .as_str()
            .is_some_and(|path| path.to_lowercase().ends_with(".png"))
}

fn ensure_screenshot_destination_free(destination: &str) -> Result<(), String> {
    match std::fs::metadata(destination) {
        Ok(_) => Err("la destination de capture existe déjà".to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("impossible de vérifier la capture : {error}")),
    }
}

// Validate the arguments as well as the command name. A name-only whitelist
// still lets a compromised webview pass arbitrary properties to `add`, choose
// a non-PNG screenshot destination, or add unexpected arguments to `stop`.
fn validate_mpv_command(name: &str, args: &[serde_json::Value]) -> Result<(), String> {
    if !is_mpv_command_allowed(name) {
        return Err(format!("commande mpv non autorisée : {name}"));
    }
    let valid = match name {
        "loadfile" => args.len() == 1 && valid_path_value(&args[0]),
        "seek" => {
            args.len() == 2
                && finite_json_number(&args[0])
                && matches!(args[1].as_str(), Some("absolute") | Some("relative"))
        }
        "add" => {
            args.len() == 2
                && matches!(args[0].as_str(), Some("audio-delay") | Some("sub-delay"))
                && finite_json_number(&args[1])
        }
        "stop" => args.is_empty(),
        "sub-add" => {
            (args.len() == 1 || args.len() == 2)
                && valid_path_value(&args[0])
                && args
                    .get(1)
                    .is_none_or(|value| matches!(value.as_str(), Some("auto") | Some("no")))
        }
        "screenshot-to-file" => {
            args.len() == 2
                && valid_screenshot_path(&args[0])
                && matches!(args[1].as_str(), Some("subtitles"))
        }
        _ => false,
    };
    if valid {
        Ok(())
    } else {
        Err(format!("arguments mpv invalides pour {name}"))
    }
}

#[tauri::command]
async fn mpv_command(
    window: tauri::WebviewWindow,
    current_media: tauri::State<'_, CurrentMedia>,
    name: String,
    args: Vec<serde_json::Value>,
) -> Result<(), String> {
    validate_mpv_command(&name, &args)?;
    let current = current_media_path(&current_media)?;
    match name.as_str() {
        "sub-add" => {
            let Some(current) = current.as_deref() else {
                return Err("aucune vidéo courante pour sub-add".to_string());
            };
            let candidate = args[0]
                .as_str()
                .ok_or_else(|| "chemin de sous-titre invalide".to_string())?;
            if !sidecar_path_allowed(current, candidate) {
                return Err("sous-titre hors du dossier de la vidéo".to_string());
            }
        }
        "screenshot-to-file" => {
            let Some(current) = current.as_deref() else {
                return Err("aucune vidéo courante pour la capture".to_string());
            };
            let destination = args[0]
                .as_str()
                .ok_or_else(|| "destination de capture invalide".to_string())?;
            if !screenshot_destination_allowed(current, destination) {
                return Err("capture hors du dossier de la vidéo".to_string());
            }
        }
        _ => {}
    }
    let loaded_path = if name == "loadfile" {
        args.first()
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
    } else {
        None
    };
    let clear_media = name == "stop";
    let screenshot_destination = if name == "screenshot-to-file" {
        args.first()
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
    } else {
        None
    };
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    // The FFI call and the destination check block on slow network shares;
    // keep both on a blocking worker. mpv overwrites existing screenshots,
    // so checking only in the webview would leave a race/overwrite bypass.
    let result = tauri::async_runtime::spawn_blocking(move || {
        if let Some(destination) = screenshot_destination {
            ensure_screenshot_destination_free(&destination)?;
        }
        app.mpv()
            .command(&name, &args, &label)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|e| format!("tâche mpv interrompue : {e}"))?;
    if result.is_ok() {
        if let Some(path) = loaded_path {
            set_current_media(&current_media, Some(path))?;
        }
        if clear_media {
            set_current_media(&current_media, None)?;
        }
    }
    result
}

// Only scalar properties used by the UI are readable. In particular, `node`
// is never exposed: the native wrapper has crashed while decoding nested
// track/chapter structures on some real-world files.
fn indexed_property(name: &str, prefix: &str, field: &str) -> bool {
    let Some(rest) = name.strip_prefix(prefix) else {
        return false;
    };
    let Some((index, actual_field)) = rest.split_once('/') else {
        return false;
    };
    actual_field == field
        && !index.is_empty()
        && index.len() <= 5
        && index.bytes().all(|byte| byte.is_ascii_digit())
        && index.parse::<u32>().is_ok_and(|index| index < 10_000)
}

fn property_format_allowed(name: &str, format: &str) -> bool {
    let expected = if matches!(name, "pause" | "sub-visibility")
        || indexed_property(name, "track-list/", "selected")
        || indexed_property(name, "track-list/", "external")
    {
        "flag"
    } else if matches!(name, "sid" | "aid" | "filename")
        || ["type", "title", "lang", "external-filename"]
            .iter()
            .any(|field| indexed_property(name, "track-list/", field))
        || indexed_property(name, "chapter-list/", "title")
    {
        "string"
    } else if matches!(name, "volume" | "track-list/count")
        || indexed_property(name, "track-list/", "id")
    {
        "int64"
    } else if matches!(
        name,
        "time-pos" | "duration" | "speed" | "audio-delay" | "sub-delay" | "chapter-list/count"
    ) || indexed_property(name, "chapter-list/", "time")
    {
        "double"
    } else {
        return false;
    };
    format == expected
}

fn valid_track_id(value: &serde_json::Value) -> bool {
    value.as_str().is_some_and(|id| {
        matches!(id, "no" | "auto")
            || (!id.is_empty() && id.len() <= 32 && id.bytes().all(|byte| byte.is_ascii_digit()))
    })
}

fn settable_property_value_allowed(name: &str, value: &serde_json::Value) -> bool {
    match name {
        "pause" | "sub-visibility" => value.is_boolean(),
        "volume" => json_number_in_range(value, 0.0, 130.0),
        "speed" => json_number_in_range(value, 0.25, 4.0),
        "sid" | "aid" => valid_track_id(value),
        "keep-open" => matches!(value.as_str(), Some("always") | Some("no")),
        _ => false,
    }
}

fn fixed_mpv_config() -> Result<tauri_plugin_libmpv::MpvConfig, String> {
    // This is deliberately server-side state, not data supplied by the
    // webview. The plugin adds the native window handle (`wid`) itself.
    serde_json::from_value(serde_json::json!({
        "initialOptions": {
            "vo": "gpu-next",
            "hwdec": "auto-safe",
            "keep-open": "always",
            "force-window": "yes",
            "reset-on-next-file": "speed,audio-delay,sub-delay"
        },
        "observedProperties": {
            "pause": "flag",
            "time-pos": "double",
            "duration": "double",
            "filename": "string",
            "volume": "int64",
            "speed": "double"
        }
    }))
    .map_err(|error| format!("configuration mpv invalide : {error}"))
}

#[tauri::command]
async fn mpv_init(window: tauri::WebviewWindow) -> Result<String, String> {
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    let config = fixed_mpv_config()?;
    tauri::async_runtime::spawn_blocking(move || {
        app.mpv()
            .init(config, &label)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("tâche mpv interrompue : {error}"))?
}

#[tauri::command]
async fn mpv_destroy(window: tauri::WebviewWindow) -> Result<(), String> {
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        app.mpv().destroy(&label).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("tâche mpv interrompue : {error}"))?
}

#[tauri::command]
async fn mpv_set_property(
    window: tauri::WebviewWindow,
    name: String,
    value: serde_json::Value,
) -> Result<(), String> {
    if !settable_property_value_allowed(&name, &value) {
        return Err(format!("propriété mpv non autorisée : {name}"));
    }
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        app.mpv()
            .set_property(&name, &value, &label)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("tâche mpv interrompue : {error}"))?
}

#[tauri::command]
async fn mpv_get_property(
    window: tauri::WebviewWindow,
    name: String,
    format: String,
) -> Result<serde_json::Value, String> {
    if !property_format_allowed(&name, &format) {
        return Err(format!("propriété mpv non autorisée : {name}"));
    }
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        app.mpv()
            .get_property(name, format, &label)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("tâche mpv interrompue : {error}"))?
}

fn path_exists_sync(path: &str) -> Result<bool, String> {
    match std::fs::metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("impossible de vérifier {path} : {e}")),
    }
}

// Existence probes are app-side so the webview needs no fs scope beyond
// $APPCONFIG. The request is restricted to app config, absolute media paths
// (for recents/resume), and sidecars/screenshots belonging to the current
// video. This removes the old arbitrary-filesystem existence oracle.
#[tauri::command]
async fn path_exists(
    window: tauri::WebviewWindow,
    current_media: tauri::State<'_, CurrentMedia>,
    path: String,
) -> Result<bool, String> {
    let config_dir = window.app_handle().path().app_config_dir().ok();
    let current = current_media_path(&current_media)?;
    if !path_exists_request_allowed(&path, config_dir.as_deref(), current.as_deref()) {
        return Err("chemin hors du périmètre autorisé".to_string());
    }
    // Path metadata can block on slow UNC shares; keep it off the async
    // runtime worker just like the plugin's blocking mpv command handler.
    tauri::async_runtime::spawn_blocking(move || path_exists_sync(&path))
        .await
        .map_err(|e| format!("tâche de vérification interrompue : {e}"))?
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
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        // Auto-update (roadmap #63): release-please already cuts GitHub
        // releases; the updater plugin lets the installed app check them
        // and self-update. Endpoint/keys live in tauri.conf.json.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_libmpv::init())
        .manage(InitialFile(Mutex::new(initial_file)))
        .manage(CurrentMedia(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            get_initial_file,
            open_default_apps_settings,
            mpv_command,
            mpv_init,
            mpv_destroy,
            mpv_set_property,
            mpv_get_property,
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
        ] {
            assert!(is_mpv_command_allowed(cmd), "{cmd} should be allowed");
        }
        // `run` executes a shell command through mpv. `set_property` is also
        // deliberately absent: property writes have their own validated IPC.
        for cmd in [
            "run",
            "quit",
            "playlist-clear",
            "loadlist",
            "set_property",
            "",
        ] {
            assert!(!is_mpv_command_allowed(cmd), "{cmd} must be rejected");
        }
    }

    #[test]
    fn mpv_command_arguments_are_validated() {
        assert!(
            validate_mpv_command("loadfile", &[serde_json::json!("C:/videos/movie.mkv")]).is_ok()
        );
        assert!(
            validate_mpv_command(
                "seek",
                &[serde_json::json!(10), serde_json::json!("relative")]
            )
            .is_ok()
        );
        assert!(
            validate_mpv_command(
                "add",
                &[serde_json::json!("audio-delay"), serde_json::json!(0.1)]
            )
            .is_ok()
        );
        assert!(validate_mpv_command("stop", &[]).is_ok());
        assert!(
            validate_mpv_command(
                "sub-add",
                &[
                    serde_json::json!("C:/videos/movie.srt"),
                    serde_json::json!("auto")
                ]
            )
            .is_ok()
        );
        assert!(
            validate_mpv_command(
                "screenshot-to-file",
                &[
                    serde_json::json!("C:/videos/movie.1.png"),
                    serde_json::json!("subtitles")
                ]
            )
            .is_ok()
        );

        for (name, args) in [
            ("loadfile", vec![serde_json::json!("")]),
            ("loadfile", vec![serde_json::json!(42)]),
            (
                "seek",
                vec![serde_json::json!("10"), serde_json::json!("relative")],
            ),
            (
                "seek",
                vec![
                    serde_json::json!(10),
                    serde_json::json!("absolute"),
                    serde_json::json!("extra"),
                ],
            ),
            (
                "add",
                vec![serde_json::json!("volume"), serde_json::json!(10)],
            ),
            ("stop", vec![serde_json::json!("unexpected")]),
            (
                "sub-add",
                vec![
                    serde_json::json!("C:/videos/movie.srt"),
                    serde_json::json!("run"),
                ],
            ),
            (
                "screenshot-to-file",
                vec![
                    serde_json::json!("C:/videos/movie.txt"),
                    serde_json::json!("subtitles"),
                ],
            ),
        ] {
            assert!(
                validate_mpv_command(name, &args).is_err(),
                "{name} accepted invalid arguments: {args:?}"
            );
        }
    }

    #[test]
    fn property_reads_are_limited_to_scalar_ui_fields() {
        for (name, format) in [
            ("pause", "flag"),
            ("time-pos", "double"),
            ("duration", "double"),
            ("filename", "string"),
            ("volume", "int64"),
            ("speed", "double"),
            ("sid", "string"),
            ("aid", "string"),
            ("sub-visibility", "flag"),
            ("audio-delay", "double"),
            ("sub-delay", "double"),
            ("chapter-list/count", "double"),
            ("chapter-list/0/time", "double"),
            ("chapter-list/0/title", "string"),
            ("track-list/count", "int64"),
            ("track-list/0/type", "string"),
            ("track-list/0/id", "int64"),
            ("track-list/0/title", "string"),
            ("track-list/0/lang", "string"),
            ("track-list/0/selected", "flag"),
            ("track-list/0/external", "flag"),
            ("track-list/0/external-filename", "string"),
        ] {
            assert!(
                property_format_allowed(name, format),
                "{name} should accept {format}"
            );
        }
        for (name, format) in [
            ("track-list", "node"),
            ("chapter-list", "node"),
            ("track-list/0/title", "node"),
            ("track-list/not-an-index/title", "string"),
            ("track-list/10000/title", "string"),
            ("track-list/0/unknown", "string"),
            ("sid", "double"),
            ("pause", "string"),
            ("run", "string"),
        ] {
            assert!(
                !property_format_allowed(name, format),
                "{name}/{format} must be rejected"
            );
        }
    }

    #[test]
    fn property_writes_validate_names_and_values() {
        for (name, value) in [
            ("pause", serde_json::json!(true)),
            ("sub-visibility", serde_json::json!(false)),
            ("volume", serde_json::json!(130)),
            ("speed", serde_json::json!(0.25)),
            ("sid", serde_json::json!("2")),
            ("aid", serde_json::json!("no")),
            ("keep-open", serde_json::json!("always")),
        ] {
            assert!(
                settable_property_value_allowed(name, &value),
                "{name} should accept {value}"
            );
        }
        for (name, value) in [
            ("pause", serde_json::json!("yes")),
            ("volume", serde_json::json!(131)),
            ("speed", serde_json::json!(0)),
            ("sid", serde_json::json!({ "id": 2 })),
            ("aid", serde_json::json!("2;run")),
            ("keep-open", serde_json::json!("yes")),
            ("loadfile", serde_json::json!("C:/videos/movie.mkv")),
        ] {
            assert!(
                !settable_property_value_allowed(name, &value),
                "{name} accepted invalid value {value}"
            );
        }
    }

    #[test]
    fn fixed_mpv_config_does_not_accept_a_webview_window_handle() {
        let config = fixed_mpv_config().unwrap();
        assert!(!config.initial_options.contains_key("wid"));
        assert_eq!(config.observed_properties.len(), 6);
    }

    #[test]
    fn path_exists_sync_reports_missing_and_present_paths() {
        assert!(!path_exists_sync("C:\\definitely\\not\\a\\real\\path-9f3b2c\\file.mkv").unwrap());
        assert!(path_exists_sync(".").unwrap());
    }

    #[test]
    fn path_probes_are_scoped_to_media_config_and_current_sidecars() {
        let config = std::path::Path::new("/config");
        assert!(path_exists_request_allowed(
            "/config/settings.json",
            Some(config),
            None
        ));
        assert!(path_exists_request_allowed("/videos/movie.mkv", None, None));
        assert!(path_exists_request_allowed(
            "/videos/movie.srt",
            None,
            Some("/videos/movie.mkv")
        ));
        assert!(path_exists_request_allowed(
            "/videos/movie.fr.srt",
            None,
            Some("/videos/movie.mkv")
        ));
        assert!(path_exists_request_allowed(
            "/videos/movie.1.png",
            None,
            Some("/videos/movie.mkv")
        ));
        assert!(path_exists_request_allowed(
            "C:/videos/movie.2.PNG",
            None,
            Some("C:/videos/movie.mkv")
        ));
        assert!(path_exists_request_allowed(
            "movie.srt",
            None,
            Some("movie.mkv")
        ));
        assert!(path_exists_request_allowed(
            "movie.1.png",
            None,
            Some("movie.mkv")
        ));
        assert!(path_exists_request_allowed(
            "movie.srt",
            None,
            Some("movie")
        ));
        assert!(path_exists_request_allowed(
            "movie.1.png",
            None,
            Some("movie")
        ));

        for path in [
            "/etc/passwd",
            "/videos/other.1.png",
            "/other/movie.1.png",
            "/videos/movie.txt",
            "relative/file.txt",
            "/config/../secret",
        ] {
            assert!(
                !path_exists_request_allowed(path, Some(config), Some("/videos/movie.mkv")),
                "{path} must be rejected"
            );
        }
    }

    #[test]
    fn screenshot_destination_must_not_overwrite_an_existing_file() {
        let missing = std::env::temp_dir().join(format!(
            "libre-media-player-missing-{}.png",
            std::process::id()
        ));
        assert!(ensure_screenshot_destination_free(&missing.to_string_lossy()).is_ok());
        let existing = std::env::current_dir().unwrap();
        assert!(ensure_screenshot_destination_free(&existing.to_string_lossy()).is_err());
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
    fn find_video_arg_ignores_flags_even_with_a_video_extension() {
        let args = vec![
            "libre-media-player.exe".to_string(),
            "--fake.mp4".to_string(),
        ];
        assert_eq!(find_video_arg(&args), None);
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
