use super::{can_install, lmstudio_home, locate, parse_version, LocalTool, LocalToolStatus};
use serde::Serialize;
use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Runtime, WebviewWindow};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

/// Event carrying installer output, one line (or one progress-bar redraw) each.
pub const INSTALL_EVENT: &str = "local-tool-install";

#[derive(Clone, Serialize)]
struct InstallEvent {
    id: LocalTool,
    line: String,
}

static INSTALLING: Mutex<Option<HashSet<LocalTool>>> = Mutex::new(None);
static SPLASH_CHILD_PID: Mutex<Option<u32>> = Mutex::new(None);

/// Releases `tool` from `INSTALLING` even if the install future is cancelled or panics.
struct InstallGuard(LocalTool);

impl Drop for InstallGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = INSTALLING.lock() {
            if let Some(set) = guard.as_mut() {
                set.remove(&self.0);
            }
        }
    }
}

fn require_main_window<R: Runtime>(window: &WebviewWindow<R>) -> Result<(), String> {
    if window.label() != "main" {
        return Err("This action is only allowed from the main window".into());
    }
    Ok(())
}

fn home() -> Result<PathBuf, String> {
    dirs::home_dir().ok_or_else(|| "Could not find the home folder".to_string())
}

/// The `uv` shipped next to Jane's executable (externalBin).
fn bundled_uv() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let name = if cfg!(windows) { "uv.exe" } else { "uv" };
    let direct = dir.join(name);
    if direct.is_file() {
        return Some(direct);
    }
    // In dev builds Tauri may keep the target-triple suffix on sidecars.
    std::fs::read_dir(dir).ok()?.flatten().find_map(|entry| {
        let fname = entry.file_name();
        let s = fname.to_string_lossy();
        let matches = if cfg!(windows) {
            s.starts_with("uv-") && s.ends_with(".exe")
        } else {
            s.starts_with("uv-")
        };
        (matches && entry.path().is_file()).then(|| entry.path())
    })
}

/// PATH for installer shells: puts system directories and existing PATH first
/// (so user-writable dirs can never hijack system binaries like `pkexec`,
/// `curl`, `ditto`, or `open`), then appends user tool directories.
fn installer_path(home: &Path) -> String {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if cfg!(unix) {
        dirs.extend([
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
            PathBuf::from("/usr/sbin"),
            PathBuf::from("/sbin"),
            PathBuf::from("/usr/local/bin"),
            PathBuf::from("/opt/homebrew/bin"),
        ]);
    }
    if let Some(current) = std::env::var_os("PATH") {
        for p in std::env::split_paths(&current) {
            if !dirs.contains(&p) {
                dirs.push(p);
            }
        }
    }
    let user_dirs = [
        lmstudio_home(home).join("bin"),
        home.join(".lmstudio").join("bin"),
        home.join(".local").join("bin"),
    ];
    for p in user_dirs {
        if !dirs.contains(&p) {
            dirs.push(p);
        }
    }
    std::env::join_paths(dirs)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| {
            std::env::var("PATH").unwrap_or_else(|_| {
                if cfg!(unix) {
                    "/usr/bin:/bin:/usr/sbin:/sbin".to_string()
                } else {
                    String::new()
                }
            })
        })
}

/// Removes AppImage mount-injected runtime variables when running inside an
/// AppImage so child Python/CLI tools (e.g. `uv`, `hf`, `ollama`) do not
/// load libraries or stdlib from `/tmp/.mount_Jane_*`.
fn strip_appimage_env(cmd: &mut Command) {
    if std::env::var_os("APPIMAGE").is_some() {
        for var in [
            "PYTHONHOME",
            "PYTHONPATH",
            "LD_LIBRARY_PATH",
            "APPDIR",
            "APPIMAGE",
            "OWD",
        ] {
            cmd.env_remove(var);
        }
    }
}

async fn tool_version(tool: LocalTool, path: &Path) -> Option<String> {
    let mut cmd = Command::new(path);
    strip_appimage_env(&mut cmd);
    cmd.args(tool.version_args())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let out = tokio::time::timeout(Duration::from_secs(5), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    if let Some(v) = parse_version(&stdout) {
        return Some(v);
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    parse_version(&stderr)
}

async fn probe_tool(tool: LocalTool, home: &Path) -> LocalToolStatus {
    let path = locate(tool, home);
    let version = match &path {
        Some(p) => tool_version(tool, p).await,
        None => None,
    };
    LocalToolStatus {
        id: tool,
        installed: path.is_some(),
        path: path.map(|p| p.to_string_lossy().into_owned()),
        version,
        can_install: can_install(tool),
    }
}

#[tauri::command]
pub async fn detect_local_tools() -> Result<Vec<LocalToolStatus>, String> {
    let home = home()?;
    let (ollama, lmstudio, splash, hf) = tokio::join!(
        probe_tool(LocalTool::Ollama, &home),
        probe_tool(LocalTool::Lmstudio, &home),
        probe_tool(LocalTool::Splash, &home),
        probe_tool(LocalTool::Hf, &home),
    );
    Ok(vec![ollama, lmstudio, splash, hf])
}

/// The command that installs `tool`, and starts it where it is a server.
fn install_command(tool: LocalTool, home: &Path) -> Result<Command, String> {
    match tool {
        LocalTool::Hf => {
            let uv = bundled_uv().ok_or("Jane's bundled uv was not found")?;
            let mut cmd = Command::new(uv);
            strip_appimage_env(&mut cmd);
            cmd.env("UV_TOOL_BIN_DIR", home.join(".local").join("bin"))
                .args(["tool", "install", "--force", "huggingface_hub"]);
            Ok(cmd)
        }
        _ if cfg!(windows) => {
            let mut cmd = Command::new("powershell.exe");
            let script = match tool {
                LocalTool::Ollama => "irm https://ollama.com/install.ps1 | iex",
                _ => {
                    let lms = lmstudio_home(home).join("bin").join("lms.exe");
                    cmd.env("JANE_LMS_BIN", &lms);
                    "irm https://lmstudio.ai/install.ps1 | iex; & $env:JANE_LMS_BIN daemon up; & $env:JANE_LMS_BIN server start"
                }
            };
            cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script]);
            Ok(cmd)
        }
        LocalTool::Ollama if cfg!(target_os = "macos") => {
            let script = r#"set -euo pipefail
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
echo "Downloading Ollama for macOS..."
/usr/bin/curl -fL --progress-bar -o "$T/Ollama.zip" https://ollama.com/download/Ollama-darwin.zip
/usr/bin/ditto -x -k "$T/Ollama.zip" "$T"
if [ ! -d "$T/Ollama.app" ]; then
  echo "Downloaded archive did not contain Ollama.app" >&2
  exit 1
fi
echo "Verifying Ollama.app code signature..."
/usr/bin/codesign --verify --deep --strict "$T/Ollama.app"
DEST=/Applications
if [ ! -w "$DEST" ]; then DEST="$HOME/Applications"; mkdir -p "$DEST"; fi
/usr/bin/pkill -x Ollama 2>/dev/null || true
for _ in 1 2 3 4 5 6 7 8 9 10; do
  /usr/bin/pgrep -x Ollama >/dev/null 2>&1 || break
  sleep 0.3
done
rm -rf "$DEST/Ollama.app"
mv "$T/Ollama.app" "$DEST/"
echo "Installed to $DEST/Ollama.app, starting it..."
/usr/bin/open -a "$DEST/Ollama.app" --args hidden
"#;
            let mut cmd = Command::new("/bin/bash");
            cmd.args(["-c", script]);
            Ok(cmd)
        }
        LocalTool::Ollama => {
            // Linux: the official script installs a systemd service as root.
            // Use the absolute path to pkexec when present so PATH cannot hijack it.
            let pkexec = if Path::new("/usr/bin/pkexec").is_file() {
                "/usr/bin/pkexec"
            } else {
                "pkexec"
            };
            let mut cmd = Command::new(pkexec);
            cmd.args([
                "/bin/sh",
                "-c",
                "curl -fsSL https://ollama.com/install.sh | sh",
            ]);
            Ok(cmd)
        }
        LocalTool::Splash if cfg!(target_os = "macos") => {
            let script = r#"set -euo pipefail
SPLASH_REPO="https://github.com/4l0ne4ever/splashLogprob.git"
SPLASH_TAG="v1.7.7-logprobs.1"
SPLASH_DIR="$HOME/.jane/splash"
BIN_DIR="$HOME/.local/bin"

if ! command -v git >/dev/null 2>&1; then
  echo "git is required to install Splash ($SPLASH_TAG). Install Xcode Command Line Tools first (xcode-select --install)." >&2
  exit 1
fi

mkdir -p "$HOME/.jane" "$BIN_DIR"
if [ -d "$SPLASH_DIR/.git" ]; then
  echo "Updating Splash repository to $SPLASH_TAG..."
  git -C "$SPLASH_DIR" fetch --tags --force origin
  git -C "$SPLASH_DIR" checkout --force "$SPLASH_TAG"
else
  echo "Cloning Splash ($SPLASH_TAG) from $SPLASH_REPO..."
  rm -rf "$SPLASH_DIR"
  git clone --depth 1 --branch "$SPLASH_TAG" "$SPLASH_REPO" "$SPLASH_DIR"
fi

echo "Building Splash $SPLASH_TAG (Python venv + Metal kernels + engine)..."
make -C "$SPLASH_DIR" install-environment all
chmod +x "$SPLASH_DIR/splash"
ln -sf "$SPLASH_DIR/splash" "$BIN_DIR/splash"
echo "Installed Splash $SPLASH_TAG to $BIN_DIR/splash"
"#;
            let mut cmd = Command::new("/bin/bash");
            cmd.args(["-c", script]);
            Ok(cmd)
        }
        LocalTool::Splash => Err("Splash is only supported on Apple Silicon macOS".into()),
        LocalTool::Lmstudio => {
            let script = r#"set -euo pipefail
curl -fsSL https://lmstudio.ai/install.sh | bash
LMS="$HOME/.lmstudio/bin/lms"
[ -x "$LMS" ] || LMS="$HOME/.cache/lm-studio/bin/lms"
"$LMS" daemon up
"$LMS" server start
"#;
            let mut cmd = Command::new("/bin/bash");
            cmd.args(["-c", script]);
            Ok(cmd)
        }
    }
}

/// Splits installer output on newlines and on the carriage returns progress
/// bars redraw with, so each redraw arrives as its own line.
fn split_output(buf: &mut String, chunk: &str) -> Vec<String> {
    buf.push_str(chunk);
    let mut lines = Vec::new();
    while let Some(i) = buf.find(['\n', '\r']) {
        let line: String = buf.drain(..=i).collect();
        let line = line.trim_end_matches(['\n', '\r']).trim().to_string();
        if !line.is_empty() {
            lines.push(line);
        }
    }
    lines
}

/// Decodes valid UTF-8 from `pending`, retaining any incomplete trailing
/// multi-byte sequence for the next read.
fn decode_utf8_incremental(pending: &mut Vec<u8>) -> String {
    let mut out = String::new();
    loop {
        match std::str::from_utf8(pending) {
            Ok(valid) => {
                out.push_str(valid);
                pending.clear();
                break;
            }
            Err(err) => {
                let valid_up_to = err.valid_up_to();
                if valid_up_to > 0 {
                    out.push_str(
                        std::str::from_utf8(&pending[..valid_up_to]).unwrap_or_default(),
                    );
                }
                match err.error_len() {
                    Some(invalid_len) => {
                        out.push('\u{FFFD}');
                        pending.drain(..valid_up_to + invalid_len);
                    }
                    None => {
                        // Incomplete multi-byte sequence at end of chunk: keep for next read.
                        pending.drain(..valid_up_to);
                        break;
                    }
                }
            }
        }
    }
    out
}

async fn pump<R: tokio::io::AsyncRead + Unpin, Rt: Runtime>(
    mut reader: R,
    app: AppHandle<Rt>,
    id: LocalTool,
) -> Vec<String> {
    let mut chunk = [0u8; 4096];
    let mut pending_bytes = Vec::new();
    let mut buf = String::new();
    let mut tail: VecDeque<String> = VecDeque::with_capacity(21);
    let mut emit_line = |line: String| {
        if !line.contains('%') {
            log::info!("local tools [{id:?}] {line}");
        }
        let _ = app.emit(INSTALL_EVENT, InstallEvent { id, line: line.clone() });
        tail.push_back(line);
        if tail.len() > 20 {
            tail.pop_front();
        }
    };
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                pending_bytes.extend_from_slice(&chunk[..n]);
                let decoded = decode_utf8_incremental(&mut pending_bytes);
                for line in split_output(&mut buf, &decoded) {
                    emit_line(line);
                }
            }
        }
    }
    if !pending_bytes.is_empty() {
        buf.push_str(&String::from_utf8_lossy(&pending_bytes));
    }
    let final_line = buf.trim().to_string();
    if !final_line.is_empty() {
        emit_line(final_line);
    }
    tail.into_iter().collect()
}

#[tauri::command]
pub async fn install_local_tool<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    tool: LocalTool,
) -> Result<(), String> {
    require_main_window(&window)?;
    if !can_install(tool) {
        return Err("This tool cannot be installed automatically on this system".into());
    }
    {
        let mut guard = INSTALLING.lock().map_err(|e| e.to_string())?;
        let set = guard.get_or_insert_with(HashSet::new);
        if !set.insert(tool) {
            return Err("Already installing".into());
        }
    }
    let _guard = InstallGuard(tool);
    log::info!("local tools: installing {tool:?}");
    let result = run_install(&app, tool).await;
    match &result {
        Ok(()) => log::info!("local tools: {tool:?} installer finished"),
        Err(e) => log::warn!("local tools: {tool:?} install failed: {e}"),
    }
    result
}

async fn run_install<R: Runtime>(app: &AppHandle<R>, tool: LocalTool) -> Result<(), String> {
    let home = home()?;
    let mut cmd = install_command(tool, &home)?;
    strip_appimage_env(&mut cmd);
    cmd.env("PATH", installer_path(&home))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let mut child = cmd.spawn().map_err(|e| format!("Could not start the installer: {e}"))?;
    let out = pump(child.stdout.take().expect("piped"), app.clone(), tool);
    let err = pump(child.stderr.take().expect("piped"), app.clone(), tool);
    // Downloads plus a Python/venv set-up stay well under this on any link
    // fast enough to then download models.
    let waited = tokio::time::timeout(Duration::from_secs(30 * 60), async {
        let (_, err_tail, status) = tokio::join!(out, err, child.wait());
        (err_tail, status)
    })
    .await
    .map_err(|_| "The installer took more than 30 minutes and was stopped".to_string())?;
    let (err_tail, status) = waited;
    let status = status.map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        let detail = err_tail.last().cloned().unwrap_or_default();
        Err(format!(
            "The installer exited with {}{}",
            status.code().map(|c| format!("code {c}")).unwrap_or_else(|| "a signal".into()),
            if detail.is_empty() { String::new() } else { format!(": {detail}") }
        ))
    }
}

/// Starts an installed runtime's server (Ollama's app, LM Studio's daemon).
#[tauri::command]
pub async fn start_local_tool<R: Runtime>(
    window: WebviewWindow<R>,
    tool: LocalTool,
) -> Result<(), String> {
    require_main_window(&window)?;
    let home = home()?;
    let path = locate(tool, &home).ok_or("Not installed")?;
    let mut cmd = match tool {
        LocalTool::Hf => return Ok(()),
        LocalTool::Ollama if cfg!(target_os = "macos") => {
            // .../Ollama.app/Contents/Resources/ollama -> .../Ollama.app
            let app = path
                .ancestors()
                .find(|p| p.extension().is_some_and(|e| e == "app"))
                .map(Path::to_path_buf);
            let mut cmd = Command::new("/usr/bin/open");
            match app {
                Some(app) => cmd.arg("-a").arg(app).args(["--args", "hidden"]),
                None => cmd.args(["-a", "Ollama", "--args", "hidden"]),
            };
            cmd
        }
        LocalTool::Ollama if cfg!(windows) => {
            let tray = path.with_file_name("ollama app.exe");
            if tray.is_file() {
                Command::new(tray)
            } else {
                let mut cmd = Command::new(&path);
                cmd.arg("serve");
                cmd
            }
        }
        LocalTool::Ollama => {
            let mut cmd = Command::new(&path);
            cmd.arg("serve");
            cmd
        }
        LocalTool::Splash if cfg!(target_os = "macos") => {
            if let Some(app) = path
                .ancestors()
                .find(|p| p.extension().is_some_and(|e| e == "app"))
                .map(Path::to_path_buf)
            {
                let mut cmd = Command::new("/usr/bin/open");
                cmd.arg("-a").arg(app);
                cmd
            } else if Path::new("/Applications/Splash.app").is_dir() {
                let mut cmd = Command::new("/usr/bin/open");
                cmd.args(["-a", "/Applications/Splash.app"]);
                cmd
            } else {
                return Err("Pick a model to start `splash serve`, or install Splash.app".into());
            }
        }
        LocalTool::Splash => return Err("Splash is only supported on Apple Silicon macOS".into()),
        LocalTool::Lmstudio => {
            // `server start` boots the daemon first when it is not up.
            let mut cmd = Command::new(&path);
            cmd.args(["server", "start"]);
            cmd
        }
    };
    strip_appimage_env(&mut cmd);
    cmd.env("PATH", installer_path(&home))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    log::info!("local tools: starting {tool:?}");
    let mut child = cmd.spawn().map_err(|e| format!("Could not start: {e}"))?;
    // Short-lived launchers (open, lms) exit on their own; verify they succeed.
    // A long-running `ollama serve` is reaped in a background task so it never
    // becomes a zombie if it exits while Jane is still open.
    if !matches!(tool, LocalTool::Ollama) || cfg!(target_os = "macos") {
        let status = tokio::time::timeout(Duration::from_secs(60), child.wait())
            .await
            .map_err(|_| "Timed out waiting for the runtime to start".to_string())?
            .map_err(|e| format!("Failed waiting for runtime launcher: {e}"))?;
        if !status.success() {
            return Err(format!(
                "Runtime launcher exited with {}",
                status
                    .code()
                    .map(|c| format!("code {c}"))
                    .unwrap_or_else(|| "a signal".into())
            ));
        }
    } else {
        tokio::spawn(async move {
            let _ = child.wait().await;
        });
    }
    Ok(())
}

/// Starts `splash serve --model <model> [--port <port>]` in the background.
#[tauri::command]
pub async fn serve_splash_model<R: Runtime>(
    window: WebviewWindow<R>,
    model: String,
    port: Option<u16>,
) -> Result<(), String> {
    require_main_window(&window)?;
    let trimmed = model.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err("Invalid Splash model identifier".into());
    }
    let home = home()?;
    let path = locate(LocalTool::Splash, &home).ok_or("Splash CLI is not installed")?;
    let mut cmd = Command::new(&path);
    cmd.arg("serve").arg("--model").arg(trimmed);
    if let Some(p) = port {
        cmd.arg("--port").arg(p.to_string());
    }
    strip_appimage_env(&mut cmd);
    cmd.env("PATH", installer_path(&home))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    log::info!("local tools: starting splash serve for {trimmed}");
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not start splash serve: {e}"))?;
    let pid = child.id();
    if let Ok(mut guard) = SPLASH_CHILD_PID.lock() {
        *guard = pid;
    }
    tokio::spawn(async move {
        let _ = child.wait().await;
        if let Ok(mut guard) = SPLASH_CHILD_PID.lock() {
            if *guard == pid {
                *guard = None;
            }
        }
    });
    Ok(())
}

/// Stops a running local runtime without removing any downloaded models.
#[tauri::command]
pub async fn stop_local_tool<R: Runtime>(
    window: WebviewWindow<R>,
    tool: LocalTool,
) -> Result<(), String> {
    require_main_window(&window)?;
    if matches!(tool, LocalTool::Hf) {
        return Err("hf is a CLI, not a background runtime".into());
    }
    let home = home()?;
    log::info!("local tools: stopping {tool:?}");

    match tool {
        LocalTool::Hf => unreachable!(),
        LocalTool::Lmstudio => {
            let path = locate(LocalTool::Lmstudio, &home)
                .ok_or("LM Studio CLI is not installed")?;
            let mut cmd = Command::new(&path);
            strip_appimage_env(&mut cmd);
            cmd.args(["server", "stop"])
                .env("PATH", installer_path(&home))
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            #[cfg(windows)]
            cmd.creation_flags(0x0800_0000);
            let out = tokio::time::timeout(Duration::from_secs(30), cmd.output())
                .await
                .map_err(|_| "Timed out stopping LM Studio server".to_string())?
                .map_err(|e| format!("Could not run lms server stop: {e}"))?;
            if !out.status.success() {
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                return Err(if err.is_empty() {
                    "LM Studio failed to stop server".into()
                } else {
                    err
                });
            }
        }
        LocalTool::Ollama => {
            #[cfg(target_os = "macos")]
            {
                let _ = Command::new("/usr/bin/osascript")
                    .args(["-e", "quit app \"Ollama\""])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .await;
                let _ = Command::new("/usr/bin/pkill")
                    .args(["-x", "ollama"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .await;
            }
            #[cfg(all(unix, not(target_os = "macos")))]
            {
                let _ = Command::new("pkill")
                    .args(["-x", "ollama"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .await;
            }
            #[cfg(windows)]
            {
                for image in ["ollama.exe", "ollama app.exe"] {
                    let mut cmd = Command::new("taskkill");
                    cmd.args(["/IM", image, "/F"])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .creation_flags(0x0800_0000);
                    let _ = cmd.status().await;
                }
            }
        }
        LocalTool::Splash => {
            #[cfg(target_os = "macos")]
            {
                let tracked_pid = SPLASH_CHILD_PID.lock().ok().and_then(|mut g| g.take());
                if let Some(pid) = tracked_pid {
                    let _ = Command::new("/bin/kill")
                        .args(["-TERM", &pid.to_string()])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status()
                        .await;
                }
                let _ = Command::new("/usr/bin/osascript")
                    .args(["-e", "quit app \"Splash\""])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .await;
                let _ = Command::new("/usr/bin/pkill")
                    .args(["-f", "splash.*serve"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .await;
            }
            #[cfg(not(target_os = "macos"))]
            {
                return Err("Splash is only supported on Apple Silicon macOS".into());
            }
        }
    }

    Ok(())
}

/// Unloads a loaded LM Studio model from memory without deleting its files on disk.
#[tauri::command]
pub async fn unload_lmstudio_model<R: Runtime>(
    window: WebviewWindow<R>,
    model_key: String,
) -> Result<(), String> {
    require_main_window(&window)?;
    validate_model_key(&model_key)?;
    let home = home()?;
    let path = locate(LocalTool::Lmstudio, &home).ok_or("LM Studio CLI is not installed")?;
    let mut cmd = Command::new(&path);
    strip_appimage_env(&mut cmd);
    cmd.args(["unload", model_key.as_str()])
        .env("PATH", installer_path(&home))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    log::info!("local tools: unloading LM Studio model {model_key}");
    let out = tokio::time::timeout(Duration::from_secs(20), cmd.output())
        .await
        .map_err(|_| "LM Studio did not answer".to_string())?
        .map_err(|e| format!("Could not run lms unload: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            "LM Studio failed to unload model".into()
        } else {
            err
        });
    }
    Ok(())
}

/// LM Studio's model folder: `downloadsFolder` from its settings, else the default.
fn lmstudio_models_root(home: &Path) -> PathBuf {
    let lm_home = lmstudio_home(home);
    std::fs::read_to_string(lm_home.join("settings.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| {
            v["downloadsFolder"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        })
        .filter(|p| p.is_absolute() && p.parent().is_some() && p != home)
        .unwrap_or_else(|| lm_home.join("models"))
}

/// Validates a model key coming from the frontend before passing it to `lms`.
pub(crate) fn validate_model_key(model_key: &str) -> Result<(), String> {
    if model_key.is_empty() || model_key.starts_with('-') {
        return Err("Invalid model key".into());
    }
    Ok(())
}

/// Where the `lms ls --json` entry for `key` lives under `root`, plus its
/// relative component depth. Rejects anything that would resolve outside `root`.
pub(crate) fn lmstudio_model_path(ls_json: &str, key: &str, root: &Path) -> Result<(PathBuf, usize), String> {
    let entries: Vec<serde_json::Value> =
        serde_json::from_str(ls_json).map_err(|e| format!("Unexpected `lms ls` output: {e}"))?;
    let entry = entries
        .iter()
        .find(|e| e["modelKey"].as_str() == Some(key))
        .ok_or_else(|| format!("LM Studio does not list {key}"))?;
    let rel = Path::new(entry["path"].as_str().ok_or("LM Studio gave no path for the model")?);
    let safe = rel.components().all(|c| matches!(c, std::path::Component::Normal(_)));
    let depth = rel.components().count();
    if !safe || depth < 2 {
        return Err(format!("Refusing to delete {}", rel.display()));
    }
    Ok((root.join(rel), depth))
}

/// Deletes a model LM Studio downloaded. LM Studio's CLI has no delete
/// command, so Jane removes the files, confined to LM Studio's model folder.
#[tauri::command]
pub async fn delete_lmstudio_model<R: Runtime>(
    window: WebviewWindow<R>,
    model_key: String,
) -> Result<(), String> {
    require_main_window(&window)?;
    validate_model_key(&model_key)?;
    let home = home()?;
    let lms = locate(LocalTool::Lmstudio, &home).ok_or("LM Studio CLI is not installed")?;
    let path_env = installer_path(&home);
    let run = |args: &[&str]| {
        let mut cmd = Command::new(&lms);
        cmd.args(args)
            .env("PATH", &path_env)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000);
        cmd
    };
    // Verify the model exists in `lms ls --json` before invoking `lms unload`.
    let out = tokio::time::timeout(Duration::from_secs(30), run(&["ls", "--json"]).output())
        .await
        .map_err(|_| "LM Studio did not answer".to_string())?
        .map_err(|e| format!("Could not run lms: {e}"))?;
    if !out.status.success() {
        return Err("LM Studio failed to list installed models".into());
    }
    let root_raw = lmstudio_models_root(&home);
    let (target_raw, rel_depth) =
        lmstudio_model_path(&String::from_utf8_lossy(&out.stdout), &model_key, &root_raw)?;

    // A loaded model keeps its file open on Windows; unload it first.
    let _ = tokio::time::timeout(
        Duration::from_secs(20),
        run(&["unload", model_key.as_str()]).output(),
    )
    .await;

    let key_for_log = model_key.clone();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let root = root_raw
            .canonicalize()
            .map_err(|e| format!("LM Studio model folder: {e}"))?;
        let target = target_raw
            .canonicalize()
            .map_err(|e| format!("Model file: {e}"))?;
        if !target.starts_with(&root) || target == root {
            return Err("Refusing to delete outside LM Studio's model folder".into());
        }
        log::info!(
            "local tools: deleting LM Studio model {key_for_log} at {}",
            target.display()
        );
        if target.is_dir() {
            // MLX models are folders.
            std::fs::remove_dir_all(&target).map_err(|e| format!("Could not delete: {e}"))?;
        } else {
            std::fs::remove_file(&target).map_err(|e| format!("Could not delete: {e}"))?;
            // Drop the repo folder only when nested (publisher/repo/file), with no
            // subdirectories and no other weight files remaining.
            if rel_depth >= 3 {
                if let Some(dir) = target.parent().filter(|d| *d != root && d.starts_with(&root)) {
                    let keep_dir = std::fs::read_dir(dir)
                        .map(|rd| {
                            rd.flatten().any(|e| {
                                if e.file_type().map(|t| t.is_dir()).unwrap_or(true) {
                                    return true;
                                }
                                let name = e.file_name().to_string_lossy().to_lowercase();
                                (name.ends_with(".gguf") || name.ends_with(".safetensors"))
                                    && !name.starts_with("mmproj")
                            })
                        })
                        .unwrap_or(true);
                    if !keep_dir {
                        let _ = std::fs::remove_dir_all(dir);
                    }
                }
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Delete task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lmstudio_model_path_stays_inside_the_model_folder() {
        let root = Path::new("/m");
        let ls = r#"[{"modelKey":"nomic","path":"nomic-ai/nomic-GGUF/nomic.Q4_K_M.gguf"},
                     {"modelKey":"evil","path":"../../etc/passwd"},
                     {"modelKey":"abs","path":"/etc/passwd"},
                     {"modelKey":"shallow","path":"nomic-ai"}]"#;
        assert_eq!(
            lmstudio_model_path(ls, "nomic", root).unwrap(),
            (root.join("nomic-ai/nomic-GGUF/nomic.Q4_K_M.gguf"), 3)
        );
        assert!(lmstudio_model_path(ls, "evil", root).is_err());
        assert!(lmstudio_model_path(ls, "abs", root).is_err());
        assert!(lmstudio_model_path(ls, "shallow", root).is_err());
        assert!(lmstudio_model_path(ls, "missing", root).is_err());
    }

    #[test]
    fn rejects_flag_like_or_empty_model_keys() {
        assert!(validate_model_key("").is_err());
        assert!(validate_model_key("--all").is_err());
        assert!(validate_model_key("-a").is_err());
        assert!(validate_model_key("qwen/qwen3-8b").is_ok());
    }

    #[test]
    fn installer_path_places_system_dirs_before_user_dirs() {
        let home = Path::new("/tmp/test-home");
        let path = installer_path(home);
        let parts: Vec<PathBuf> = std::env::split_paths(&path).collect();
        if cfg!(unix) {
            let sys_idx = parts.iter().position(|p| p == Path::new("/usr/bin")).unwrap();
            let user_idx = parts
                .iter()
                .position(|p| p == &home.join(".local").join("bin"))
                .unwrap();
            assert!(sys_idx < user_idx);
        }
    }

    #[test]
    fn lmstudio_models_root_ignores_empty_or_root_downloads_folder() {
        let dir = tempfile::tempdir().unwrap();
        let lm_home = dir.path().join(".lmstudio");
        std::fs::create_dir_all(&lm_home).unwrap();
        std::fs::write(lm_home.join("settings.json"), r#"{"downloadsFolder": ""}"#).unwrap();
        assert_eq!(lmstudio_models_root(dir.path()), lm_home.join("models"));
        std::fs::write(lm_home.join("settings.json"), r#"{"downloadsFolder": "/"}"#).unwrap();
        assert_eq!(lmstudio_models_root(dir.path()), lm_home.join("models"));
    }

    #[test]
    fn parse_version_ignores_python_path_in_crash_output() {
        let crash = "Python path configuration:\n  PYTHONHOME = '/tmp/.mount_Jane_abc/usr'\n  sys.path = ['/tmp/.mount_Jane_abc/usr/lib/python3.10']\nFatal Python error";
        assert_eq!(parse_version(crash), None);
        assert_eq!(parse_version("hf version 2.6.0"), Some("2.6.0".into()));
        assert_eq!(
            parse_version("ollama version is 0.5.4"),
            Some("0.5.4".into())
        );
        assert_eq!(
            parse_version("splash 1.7.7-logprobs.1"),
            Some("1.7.7-logprobs.1".into())
        );
    }

    #[test]
    fn decodes_split_multibyte_utf8_across_chunks() {
        // "Đang tải" -> 'Đ' is [0xC4, 0x90]
        let bytes = "Đang tải".as_bytes();
        let mut pending = vec![bytes[0]];
        assert_eq!(decode_utf8_incremental(&mut pending), "");
        assert_eq!(pending.len(), 1);
        pending.extend_from_slice(&bytes[1..]);
        assert_eq!(decode_utf8_incremental(&mut pending), "Đang tải");
        assert!(pending.is_empty());
    }

    #[test]
    fn splits_progress_redraws_and_lines() {
        let mut buf = String::new();
        assert_eq!(
            split_output(&mut buf, "Downloading\n###  10.0%\r"),
            vec!["Downloading", "###  10.0%"]
        );
        assert_eq!(split_output(&mut buf, "####  2"), Vec::<String>::new());
        assert_eq!(split_output(&mut buf, "0.0%\r\n"), vec!["####  20.0%"]);
        assert!(buf.is_empty());
    }
}
