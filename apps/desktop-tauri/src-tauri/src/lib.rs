use dartclip_local_api::{start_local_api, LocalApiConfig};
use serde::Serialize;
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::{Child, Command},
    sync::Mutex,
};
use tauri::{Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_updater::UpdaterExt;
use tokio::sync::oneshot;

struct LocalApiShutdown(Mutex<Option<oneshot::Sender<()>>>);
struct DartClipDataDir(PathBuf);

fn configure_path(bin_dir: &Path) -> Result<(), env::JoinPathsError> {
    let mut paths = vec![bin_dir.to_owned()];
    #[cfg(target_os = "macos")]
    paths.extend([
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ]);
    if let Some(inherited) = env::var_os("PATH") {
        paths.extend(env::split_paths(&inherited));
    }
    env::set_var("PATH", env::join_paths(paths)?);
    Ok(())
}

fn fonts_dir(app: &tauri::App) -> Option<PathBuf> {
    app.path()
        .resource_dir()
        .ok()
        .map(|dir| dir.join("fonts"))
        .filter(|dir| dir.is_dir())
        .or_else(|| {
            let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../worker/fonts");
            dir.is_dir().then_some(dir)
        })
}

fn desktop_platform() -> &'static str {
    match env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        os => os,
    }
}

fn init_script(base_url: &str, platform: &str, app_version: &str) -> String {
    let config = serde_json::json!({
        "apiBaseUrl": base_url,
        "platform": platform,
        "appVersion": app_version,
    });
    format!("if (window.top === window) {{ window.__DARTCLIP_DESKTOP__ = {config}; }}")
}

pub fn run() {
    let mut config = LocalApiConfig::default();
    fs::create_dir_all(&config.data_dir).expect("failed to create DartClip's data directory");
    fs::create_dir_all(&config.clips_dir).expect("failed to create DartClip's clips directory");
    config.data_dir = config
        .data_dir
        .canonicalize()
        .expect("failed to resolve DartClip's data directory");
    config.clips_dir = config
        .clips_dir
        .canonicalize()
        .expect("failed to resolve DartClip's clips directory");
    let data_dir = config.data_dir.clone();
    let bin_dir = config.data_dir.join("bin");
    fs::create_dir_all(&bin_dir).expect("failed to create DartClip's bin directory");
    // Set PATH before starting the Tauri runtime or any tool processes.
    configure_path(&bin_dir).expect("failed to configure PATH for DartClip's tools");

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            reveal_in_finder,
            open_folder,
            open_external_url,
            check_for_update,
            install_update
        ])
        .setup(move |app| {
            config.bind_addr = ([127, 0, 0, 1], 0).into();
            config.fonts_dir = fonts_dir(app);
            config.auto_install_tools = true;
            let running =
                tauri::async_runtime::block_on(start_local_api(config)).map_err(|err| {
                    io::Error::other(format!("failed to start DartClip's API: {err:#}"))
                })?;
            let app_version = app.package_info().version.to_string();
            let script = init_script(&running.base_url, desktop_platform(), &app_version);
            app.manage(LocalApiShutdown(Mutex::new(Some(running.shutdown))));
            app.manage(DartClipDataDir(data_dir));

            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("DartClip")
                .inner_size(1360.0, 860.0)
                .min_inner_size(1024.0, 680.0)
                .initialization_script(&script)
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to initialize DartClip");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            if let Some(shutdown) = app.try_state::<LocalApiShutdown>() {
                if let Some(sender) = shutdown
                    .0
                    .lock()
                    .unwrap_or_else(|err| err.into_inner())
                    .take()
                {
                    let _ = sender.send(());
                }
            }
        }
    });
}

#[derive(Serialize)]
struct NativeResult {
    ok: bool,
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateCheckResult {
    available: bool,
    current_version: String,
    version: Option<String>,
    body: Option<String>,
    date: Option<String>,
    error: Option<String>,
}

async fn pending_update(
    app: &tauri::AppHandle,
) -> tauri_plugin_updater::Result<Option<tauri_plugin_updater::Update>> {
    app.updater()?.check().await
}

#[tauri::command]
async fn check_for_update(app: tauri::AppHandle) -> UpdateCheckResult {
    let mut result = UpdateCheckResult {
        available: false,
        current_version: app.package_info().version.to_string(),
        version: None,
        body: None,
        date: None,
        error: None,
    };
    match pending_update(&app).await {
        Ok(Some(update)) => {
            result.available = true;
            result.version = Some(update.version);
            result.body = update.body;
            result.date = update.date.map(|date| date.to_string());
        }
        Ok(None) => {}
        Err(err) => result.error = Some(err.to_string()),
    }
    result
}

#[tauri::command]
async fn install_update(app: tauri::AppHandle) -> NativeResult {
    let result = match pending_update(&app).await {
        Ok(Some(update)) => match update.download_and_install(|_, _| {}, || {}).await {
            Ok(()) => app.restart(),
            Err(err) => Err(err),
        },
        Ok(None) => Ok(()),
        Err(err) => Err(err),
    };
    let error = result.err().map(|err| err.to_string());
    NativeResult {
        ok: error.is_none(),
        error,
    }
}

impl From<io::Result<Child>> for NativeResult {
    fn from(result: io::Result<Child>) -> Self {
        let error = result.err().map(|err| err.to_string());
        Self {
            ok: error.is_none(),
            error,
        }
    }
}

fn expand_home(path: &str, home: Option<&Path>) -> io::Result<PathBuf> {
    if path.is_empty() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "Path is empty"));
    }
    let mut components = Path::new(path).components();
    if components.next() == Some(std::path::Component::Normal("~".as_ref())) {
        let home = home.ok_or_else(|| {
            io::Error::new(io::ErrorKind::NotFound, "Home directory is unavailable")
        })?;
        return Ok(home.join(components.as_path()));
    }
    Ok(PathBuf::from(path))
}

fn resolve_path(path: &str) -> io::Result<PathBuf> {
    let home = env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from);
    std::path::absolute(expand_home(path, home.as_deref())?)
}

fn path_outside_data_dir() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "Path must be inside DartClip's data directory",
    )
}

fn normalize_path(path: &Path) -> io::Result<PathBuf> {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            std::path::Component::RootDir => normalized.push(component.as_os_str()),
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if !normalized.pop() {
                    return Err(path_outside_data_dir());
                }
            }
            std::path::Component::Normal(segment) => normalized.push(segment),
        }
    }
    Ok(normalized)
}

fn existing_data_path(path: &str, data_dir: &Path) -> io::Result<PathBuf> {
    let root = data_dir.canonicalize()?;
    let resolved = normalize_path(&resolve_path(path)?)?.canonicalize()?;
    if !resolved.starts_with(&root) {
        return Err(path_outside_data_dir());
    }
    Ok(resolved)
}

fn data_folder(path: &str, data_dir: &Path) -> io::Result<PathBuf> {
    let root = data_dir.canonicalize()?;
    let resolved = normalize_path(&resolve_path(path)?)?;
    if !resolved.starts_with(&root) {
        return Err(path_outside_data_dir());
    }
    let mut ancestor = resolved.as_path();
    while !ancestor.exists() {
        ancestor = ancestor.parent().ok_or_else(path_outside_data_dir)?;
    }
    if !ancestor.canonicalize()?.starts_with(&root) {
        return Err(path_outside_data_dir());
    }
    fs::create_dir_all(&resolved)?;
    let resolved = resolved.canonicalize()?;
    if !resolved.starts_with(&root) || !resolved.is_dir() {
        return Err(path_outside_data_dir());
    }
    Ok(resolved)
}

#[tauri::command]
fn reveal_in_finder(data_dir: tauri::State<'_, DartClipDataDir>, path: String) -> NativeResult {
    existing_data_path(&path, &data_dir.0)
        .and_then(|resolved| {
            fs::metadata(&resolved)?;
            #[cfg(target_os = "macos")]
            return Command::new("open").arg("-R").arg(&resolved).spawn();
            #[cfg(target_os = "windows")]
            return Command::new("explorer")
                .arg(format!("/select,{}", resolved.display()))
                .spawn();
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            Command::new("xdg-open")
                .arg(resolved.parent().unwrap_or(&resolved))
                .spawn()
        })
        .into()
}

#[tauri::command]
fn open_folder(data_dir: tauri::State<'_, DartClipDataDir>, path: String) -> NativeResult {
    data_folder(&path, &data_dir.0)
        .and_then(|resolved| {
            #[cfg(target_os = "macos")]
            let opener = "open";
            #[cfg(target_os = "windows")]
            let opener = "explorer";
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            let opener = "xdg-open";
            Command::new(opener).arg(&resolved).spawn()
        })
        .into()
}

fn validate_external_url(url: &str) -> io::Result<()> {
    let address = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"));
    if address.is_none_or(|rest| rest.is_empty() || rest.starts_with(['/', '?', '#']))
        || url
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || "\"'`\\<>".contains(c))
        || !Url::parse(url).is_ok_and(|parsed| {
            matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some()
        })
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Expected a valid HTTP(S) URL",
        ));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn open_url_windows(url: &str) -> io::Result<()> {
    use std::{
        ffi::{c_void, OsStr},
        os::windows::ffi::OsStrExt,
        ptr,
    };

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    const SW_SHOWNORMAL: i32 = 1;
    let operation: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
    let target: Vec<u16> = OsStr::new(url).encode_wide().chain(Some(0)).collect();
    // Pass the URL directly to ShellExecuteW to avoid cmd.exe shell parsing.
    let status = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            operation.as_ptr(),
            target.as_ptr(),
            ptr::null(),
            ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if status <= 32 {
        return Err(io::Error::other(format!(
            "Failed to open URL via ShellExecuteW (code {status})"
        )));
    }
    Ok(())
}

fn launch_external_url(url: &str) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg(url).spawn()?;
        Ok(())
    }
    #[cfg(target_os = "windows")]
    {
        open_url_windows(url)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Command::new("xdg-open").arg(url).spawn()?;
        Ok(())
    }
}

#[tauri::command]
fn open_external_url(url: String) -> NativeResult {
    let error = validate_external_url(&url)
        .and_then(|()| launch_external_url(&url))
        .err()
        .map(|err| err.to_string());
    NativeResult {
        ok: error.is_none(),
        error,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_only_a_standalone_home_component() {
        let home = Path::new("test-home");
        assert_eq!(expand_home("~", Some(home)).unwrap(), home);
        assert_eq!(
            expand_home("~/clips", Some(home)).unwrap(),
            home.join("clips")
        );
        assert_eq!(
            expand_home("~other/clips", None).unwrap(),
            Path::new("~other/clips")
        );
        assert!(expand_home("~/clips", None).is_err());
        assert!(expand_home("", Some(home)).is_err());
    }

    #[test]
    fn confines_native_paths_to_the_data_directory() {
        let temp = env::temp_dir().join(format!(
            "dartclip-shell-path-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let data = temp.join("DartClip");
        let outside = temp.join("outside");
        fs::create_dir_all(data.join("clips")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let data = data.canonicalize().unwrap();
        let outside = outside.canonicalize().unwrap();

        assert_eq!(
            existing_data_path(data.join("clips").to_str().unwrap(), &data).unwrap(),
            data.join("clips")
        );
        assert!(existing_data_path(outside.to_str().unwrap(), &data).is_err());

        let nested = data.join("exports/new");
        assert_eq!(
            data_folder(nested.to_str().unwrap(), &data).unwrap(),
            nested
        );
        let rejected = outside.join("new");
        assert!(data_folder(rejected.to_str().unwrap(), &data).is_err());
        assert!(!rejected.exists());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, data.join("escape")).unwrap();
            assert!(existing_data_path(data.join("escape").to_str().unwrap(), &data).is_err());
            assert!(data_folder(data.join("escape/new").to_str().unwrap(), &data).is_err());
            assert!(!outside.join("new").exists());
        }
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn validates_external_http_urls() {
        for url in [
            "https://www.youtube.com/watch?v=abc",
            "https://youtu.be/dQw4w9WgXcQ?t=42",
            "http://127.0.0.1:1234/path#anchor",
            "https://example.com/?x=1&y=2",
            "https://example.com/%20",
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&redirect_uri=https%3A%2F%2Fstudio.dartclip.app%2Fapi%2Fsocial%2Fyoutube%2Fcallback&response_type=code&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fyoutube.upload%20openid&state=xyz",
            "https://www.tiktok.com/v2/auth/authorize/?client_key=abc&scope=user.info.basic%2Cvideo.upload%2Cvideo.publish&response_type=code&redirect_uri=https%3A%2F%2Fstudio.dartclip.app%2Fapi%2Fsocial%2Ftiktok%2Fcallback&state=xyz&disable_auto_auth=1",
            "https://www.instagram.com/oauth/authorize?client_id=abc&redirect_uri=https%3A%2F%2Fstudio.dartclip.app%2Fapi%2Fsocial%2Finstagram%2Fcallback&response_type=code&scope=instagram_business_basic,instagram_business_content_publish&state=xyz",
            "https://www.facebook.com/dialog/oauth?client_id=abc&config_id=123&display=popup&override_default_response_type=true&redirect_uri=https%3A%2F%2Fstudio.dartclip.app%2Fapi%2Fsocial%2Finstagram%2Fcallback&response_type=code&state=xyz&prompt=login",
        ] {
            assert!(validate_external_url(url).is_ok(), "{url}");
        }
        for url in [
            "",
            "file:///tmp/x",
            "javascript:alert(1)",
            "mailto:test@example.com",
            "data:text/html,<h1>x</h1>",
            "https://",
            "https:///example.com",
            "https://?a=1",
            "https://#frag",
            "https://[invalid]",
            " https://example.com",
            "https://example.com ",
            "https://example.com/\n",
            "https://example.com/\r\n",
            "https://example.com/\0",
            "https://example.com/\t",
            "https://example.com/\"bad",
            "https://example.com/'bad",
            "https://example.com/`bad",
            "https://example.com/\\bad",
            "https://example.com/<bad>",
        ] {
            let err = validate_external_url(url).unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::InvalidInput, "{url:?}");
            assert_eq!(err.to_string(), "Expected a valid HTTP(S) URL", "{url:?}");
        }
    }

    #[test]
    fn initialization_script_embeds_json_without_interpolating_code() {
        let base_url = "http://127.0.0.1:34567";
        let platform = "darwin\"; alert(1); //\\\n";
        let app_version = "0.1.0";
        let script = init_script(base_url, platform, app_version);
        let payload = script
            .strip_prefix("if (window.top === window) { window.__DARTCLIP_DESKTOP__ = ")
            .and_then(|s| s.strip_suffix("; }"))
            .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(payload).unwrap(),
            serde_json::json!({
                "apiBaseUrl": base_url,
                "platform": platform,
                "appVersion": app_version,
            })
        );
    }
}
