use serde_json::Value;
use std::env;
use std::ffi::OsStr;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{Manager, State};
use tauri_plugin_dialog::DialogExt;

const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
const LOCALHOST_PREFIX: &str = "http://127.0.0.1:";

pub struct StartedBackend {
    pub url: String,
    pub child: Child,
}

/// Managed Tauri state holding the private localhost Bun backend process.
pub struct BackendState {
    backend_url: Mutex<Option<String>>,
    child: Arc<Mutex<Option<Child>>>,
}

impl BackendState {
    pub fn new(started: StartedBackend) -> Self {
        Self {
            backend_url: Mutex::new(Some(started.url)),
            child: Arc::new(Mutex::new(Some(started.child))),
        }
    }

    pub fn terminate(&self) {
        let mut guard = self.child.lock().unwrap_or_else(|err| err.into_inner());
        terminate_child(&mut guard);
    }
}

impl Drop for BackendState {
    fn drop(&mut self) {
        self.terminate();
    }
}

fn terminate_child(slot: &mut Option<Child>) {
    if let Some(mut child) = slot.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn find_in_path(program: &str) -> Option<PathBuf> {
    let paths = env::var_os("PATH")?;
    for dir in env::split_paths(&paths) {
        let candidate = dir.join(program);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Locate Bun: explicit override, PATH lookup, then `$HOME/.bun/bin/bun`.
pub fn locate_bun() -> Result<PathBuf, String> {
    if let Ok(explicit) = env::var("SORCHE_BUN_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let candidate = PathBuf::from(trimmed);
            if candidate.is_file() {
                return Ok(candidate);
            }
            return Err(format!(
                "SORCHE_BUN_BIN points to a missing file: {}",
                candidate.display()
            ));
        }
    }
    if let Some(found) = find_in_path("bun") {
        return Ok(found);
    }
    if let Some(home) = env::var_os("HOME") {
        let candidate = PathBuf::from(home).join(".bun").join("bin").join("bun");
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    Err(
        "bun is required to start the SOrche backend. Install Bun from https://bun.sh \
         and ensure it is on PATH or at $HOME/.bun/bin/bun, or set SORCHE_BUN_BIN."
            .to_string(),
    )
}

/// Locate the SOrche server entrypoint: explicit override, installed package path,
/// or the development repository fallback relative to cwd / executable.
pub fn locate_server_entry() -> Result<PathBuf, String> {
    if let Ok(explicit) = env::var("SORCHE_SERVER_ENTRY") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let candidate = PathBuf::from(trimmed);
            if candidate.is_file() {
                return Ok(candidate);
            }
            return Err(format!(
                "SORCHE_SERVER_ENTRY points to a missing file: {}",
                candidate.display()
            ));
        }
    }
    let installed = PathBuf::from("/opt/sorche/apps/server/src/index.ts");
    if installed.is_file() {
        return Ok(installed);
    }
    let relative = Path::new("apps").join("server").join("src").join("index.ts");
    if let Ok(cwd) = env::current_dir() {
        let candidate = cwd.join(&relative);
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    if let Ok(exe) = env::current_exe() {
        for ancestor in exe.ancestors() {
            let candidate = ancestor.join(&relative);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    Err(
        "Could not locate the SOrche server entrypoint. Set SORCHE_SERVER_ENTRY or \
         install the SOrche package under /opt/sorche."
            .to_string(),
    )
}

fn adjacent_web_dist(entry: &Path) -> Option<PathBuf> {
    // entry: <...>/apps/server/src/index.ts -> <...>/apps/web/dist
    let apps_dir = entry.parent()?.parent()?.parent()?;
    let candidate = apps_dir.join("web").join("dist");
    if candidate.is_dir() {
        Some(candidate)
    } else {
        None
    }
}

/// Convert `sorche-desktop` CLI arguments into SOrche server arguments.
pub fn backend_cli_args<I, S>(args: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let collected: Vec<String> = args
        .into_iter()
        .map(|arg| arg.as_ref().to_string_lossy().to_string())
        .collect();
    let mut project: Option<String> = None;
    let mut index = 0;
    while index < collected.len() {
        let arg = &collected[index];
        if arg == "--project" {
            if let Some(value) = collected.get(index + 1) {
                if !value.starts_with('-') {
                    project = Some(value.clone());
                    index += 2;
                    continue;
                }
            }
        } else if let Some(value) = arg.strip_prefix("--project=") {
            if !value.is_empty() {
                project = Some(value.to_string());
            }
        } else if !arg.starts_with('-') && project.is_none() {
            project = Some(arg.clone());
        }
        index += 1;
    }

    let mut out = Vec::new();
    match project {
        Some(dir) => {
            out.push("--project".to_string());
            out.push(dir);
        }
        None => out.push("--idle".to_string()),
    }
    out.push("--host".to_string());
    out.push("127.0.0.1".to_string());
    out.push("--port".to_string());
    out.push("0".to_string());
    out
}

fn is_loopback_backend_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix(LOCALHOST_PREFIX) else {
        return false;
    };
    let port_part = rest.split('/').next().unwrap_or("");
    if port_part.is_empty() || !port_part.chars().all(|ch| ch.is_ascii_digit()) {
        return false;
    }
    matches!(port_part.parse::<u16>(), Ok(port) if port > 0)
}

/// Parse one backend stdout line. Returns `Ok(None)` for non-JSON log noise,
/// `Ok(Some(url))` for a valid loopback startup line, and `Err` for a startup
/// JSON line that points at a non-loopback / invalid URL.
pub fn parse_startup_url(line: &str) -> Result<Option<String>, String> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let value: Value = match serde_json::from_str(trimmed) {
        Ok(value) => value,
        Err(_) => {
            let Some(start) = trimmed.find('{') else {
                return Ok(None);
            };
            let Some(end) = trimmed.rfind('}') else {
                return Ok(None);
            };
            if end <= start {
                return Ok(None);
            }
            match serde_json::from_str(&trimmed[start..=end]) {
                Ok(value) => value,
                Err(_) => return Ok(None),
            }
        }
    };
    let Some(object) = value.as_object() else {
        return Ok(None);
    };
    if object.get("ok").and_then(Value::as_bool) != Some(true) {
        return Ok(None);
    }
    let Some(url) = object.get("url").and_then(Value::as_str) else {
        return Err("Backend startup JSON is missing a string url".to_string());
    };
    if !is_loopback_backend_url(url) {
        return Err(format!(
            "Refusing non-loopback backend URL from startup JSON: {url}"
        ));
    }
    Ok(Some(url.to_string()))
}

/// Spawn Bun with piped stdio, wait up to 15s for the startup JSON line, then
/// keep draining stdout/stderr on background threads so the child never blocks.
pub fn start_backend() -> Result<StartedBackend, String> {
    let bun = locate_bun()?;
    let entry = locate_server_entry()?;
    let cli_args = backend_cli_args(env::args().skip(1));

    let mut command = Command::new(&bun);
    command.arg("run").arg(&entry).args(&cli_args);
    if let Some(web_dist) = adjacent_web_dist(&entry) {
        command.env("SORCHE_WEB_DIST", web_dist);
    }
    command.stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = command.spawn().map_err(|error| {
        format!(
            "Failed to start SOrche backend with {}: {error}",
            bun.display()
        )
    })?;
    let stdout = match child.stdout.take() {
        Some(stdout) => stdout,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Failed to capture backend stdout".to_string());
        }
    };
    let stderr = match child.stderr.take() {
        Some(stderr) => stderr,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Failed to capture backend stderr".to_string());
        }
    };

    let (line_tx, line_rx) = mpsc::channel::<String>();
    thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            match line {
                Ok(line) => {
                    // Keep draining after the startup consumer drops the receiver.
                    let _ = line_tx.send(line);
                }
                Err(_) => break,
            }
        }
    });
    thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines() {
            if line.is_err() {
                break;
            }
        }
    });

    let deadline = Instant::now() + STARTUP_TIMEOUT;
    let mut startup_url: Option<String> = None;
    let mut last_error: Option<String> = None;
    loop {
        let now = Instant::now();
        if now >= deadline {
            last_error = Some(format!(
                "Timed out after {}s waiting for SOrche backend startup JSON",
                STARTUP_TIMEOUT.as_secs()
            ));
            break;
        }
        let remaining = deadline.saturating_duration_since(now);
        match line_rx.recv_timeout(remaining) {
            Ok(line) => match parse_startup_url(&line) {
                Ok(Some(url)) => {
                    startup_url = Some(url);
                    break;
                }
                Ok(None) => continue,
                Err(error) => {
                    last_error = Some(error);
                    break;
                }
            },
            Err(RecvTimeoutError::Timeout) => {
                last_error = Some(format!(
                    "Timed out after {}s waiting for SOrche backend startup JSON",
                    STARTUP_TIMEOUT.as_secs()
                ));
                break;
            }
            Err(RecvTimeoutError::Disconnected) => {
                last_error = Some(
                    "SOrche backend exited before reporting its startup URL".to_string(),
                );
                break;
            }
        }
    }

    match startup_url {
        Some(url) => Ok(StartedBackend { url, child }),
        None => {
            let _ = child.kill();
            let _ = child.wait();
            Err(last_error
                .unwrap_or_else(|| "SOrche backend did not report a startup URL".to_string()))
        }
    }
}

#[tauri::command]
fn get_backend_url(state: State<'_, BackendState>) -> Result<String, String> {
    let guard = state
        .backend_url
        .lock()
        .map_err(|_| "Backend state lock poisoned".to_string())?;
    guard
        .clone()
        .ok_or_else(|| "SOrche backend is not running".to_string())
}

#[tauri::command]
async fn pick_project_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = mpsc::sync_channel::<Option<String>>(1);
    app.dialog()
        .file()
        .set_title("Open SOrche Project Folder")
        .pick_folder(move |folder_path| {
            let selected = folder_path.map(|path| path.to_string());
            let _ = tx.send(selected);
        });
    tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten())
        .await
        .map_err(|error| format!("Folder picker failed: {error}"))
}

pub fn run() {
    let started = match start_backend() {
        Ok(started) => started,
        Err(error) => {
            eprintln!("sorche-desktop: {error}");
            std::process::exit(1);
        }
    };
    let state = BackendState::new(started);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            get_backend_url,
            pick_project_folder
        ])
        .build(tauri::generate_context!())
        .expect("failed to build SOrche Studio");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<BackendState>() {
                state.terminate();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_startup_json() {
        let line = r#"{"ok":true,"url":"http://127.0.0.1:43991","port":43991}"#;
        assert_eq!(
            parse_startup_url(line).unwrap(),
            Some("http://127.0.0.1:43991".to_string())
        );
    }

    #[test]
    fn rejects_non_loopback_urls() {
        let wildcard = r#"{"ok":true,"url":"http://0.0.0.0:4310","port":4310}"#;
        assert!(parse_startup_url(wildcard).is_err());
        let remote = r#"{"ok":true,"url":"https://evil.example","port":443}"#;
        assert!(parse_startup_url(remote).is_err());
    }

    #[test]
    fn handles_pre_json_log_noise_cleanly() {
        assert_eq!(parse_startup_url("bun: starting SOrche backend...").unwrap(), None);
        assert_eq!(parse_startup_url("").unwrap(), None);
        assert_eq!(
            parse_startup_url(
                r#"[bun] ready {"ok":true,"url":"http://127.0.0.1:43991","port":43991}"#
            )
            .unwrap(),
            Some("http://127.0.0.1:43991".to_string())
        );
    }

    #[test]
    fn builds_backend_cli_args() {
        assert_eq!(
            backend_cli_args(Vec::<String>::new()),
            vec!["--idle", "--host", "127.0.0.1", "--port", "0"]
        );
        assert_eq!(
            backend_cli_args(["--project", "/tmp/demo"]),
            vec![
                "--project",
                "/tmp/demo",
                "--host",
                "127.0.0.1",
                "--port",
                "0"
            ]
        );
        assert_eq!(
            backend_cli_args(["/tmp/positional"]),
            vec![
                "--project",
                "/tmp/positional",
                "--host",
                "127.0.0.1",
                "--port",
                "0"
            ]
        );
    }
}
