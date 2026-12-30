use super::{
    can_install, is_jane_managed_splash, is_jane_managed_tor, jane_splash_dir, jane_tor_dir,
    lmstudio_home, locate, parse_version, splash_app_bundle, splash_tarball_url, LocalTool,
    LocalToolStatus, SPLASH_TARBALL_SHA256, SPLASH_VERSION,
};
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

/// Apple Developer ID team that signs Ollama.app ("Infra Technologies, Inc").
const OLLAMA_TEAM_ID: &str = "3MU9H2V9Y9";

/// Installs the official Splash release in `$SPLASH_DIR`: the tarball its
/// Homebrew formula uses (Python, engine and Metal kernels, ready to run),
/// checked against the release's published SHA-256, plus the same `splash`
/// launcher the formula writes. Nothing is compiled, so neither Xcode nor a
/// system Python is needed. The old copy is replaced only once the new one
/// is unpacked, so a failed download leaves it working.
const SPLASH_INSTALL_SCRIPT: &str = r#"set -euo pipefail

if [ "$(/usr/bin/uname -m)" != "arm64" ]; then
  echo "Splash runs only on Macs with Apple Silicon." >&2
  exit 1
fi
OS="$(/usr/bin/sw_vers -productVersion)"
MAJOR="${OS%%.*}"
REST="${OS#*.}"
MINOR="${REST%%.*}"
[ "$REST" = "$OS" ] && MINOR=0
if [ "$MAJOR" -lt 26 ] || { [ "$MAJOR" -eq 26 ] && [ "$MINOR" -lt 4 ]; }; then
  echo "Splash $SPLASH_VERSION needs macOS 26.4 or newer; this Mac has macOS $OS." >&2
  exit 1
fi

T="$(/usr/bin/mktemp -d)"
trap '/bin/rm -rf "$T"' EXIT
echo "Downloading Splash $SPLASH_VERSION..."
/usr/bin/curl -fL --progress-bar -o "$T/splash.tar.gz" "$SPLASH_URL"
if ! echo "$SPLASH_SHA256  $T/splash.tar.gz" | /usr/bin/shasum -a 256 -c - >/dev/null 2>&1; then
  echo "The download does not match the checksum Splash published; nothing was changed." >&2
  exit 1
fi

echo "Unpacking..."
/bin/mkdir "$T/x"
/usr/bin/tar -xzf "$T/splash.tar.gz" -C "$T/x"
ROOT="$(/usr/bin/find "$T/x" -mindepth 1 -maxdepth 1 -type d | /usr/bin/head -n 1)"
if [ -z "$ROOT" ] || [ ! -x "$ROOT/python/bin/python3" ] || [ ! -f "$ROOT/install/launcher.py" ]; then
  echo "The Splash download is not laid out as expected; nothing was changed." >&2
  exit 1
fi

NEW="$SPLASH_DIR.new"
OLD="$SPLASH_DIR.old"
/bin/rm -rf "$NEW" "$OLD"
/bin/mkdir -p "$NEW"
/bin/mv "$ROOT" "$NEW/libexec"
/bin/cat > "$NEW/splash" <<LAUNCHER
#!/bin/bash
export PYTHONDONTWRITEBYTECODE=1
exec "$SPLASH_DIR/libexec/python/bin/python3" -s -u "$SPLASH_DIR/libexec/install/launcher.py" "\$@"
LAUNCHER
/bin/chmod 0755 "$NEW/splash"
if [ -e "$SPLASH_DIR" ]; then
  /bin/mv "$SPLASH_DIR" "$OLD"
fi
/bin/mv "$NEW" "$SPLASH_DIR"
/bin/rm -rf "$OLD"
"$SPLASH_DIR/splash" --version

# Put `splash` on PATH for the terminal too, without replacing a splash the
# user installed there themselves. Jane itself runs $SPLASH_DIR/splash.
LINK="$BIN_DIR/splash"
if [ ! -e "$LINK" ] && [ ! -L "$LINK" ]; then
  /bin/mkdir -p "$BIN_DIR"
  /bin/ln -s "$SPLASH_DIR/splash" "$LINK"
elif [ -L "$LINK" ] && [ "$(/usr/bin/readlink "$LINK")" = "$SPLASH_DIR/splash" ]; then
  :
else
  echo "Left your existing $LINK in place; Jane uses $SPLASH_DIR/splash."
fi
echo "Installed Splash $SPLASH_VERSION in $SPLASH_DIR"
"#;

/// The Tor Browser Developers signing key (Tor Project's published
/// fingerprint). Its subkeys sign every release's `sha256sums-signed-build.txt`.
const TOR_SIGNING_KEY_FPR: &str = "EF6E286DDA85EA2A4BA7DE684E2C6E8793298290";

/// Installs the official Tor Expert Bundle into `$TOR_DIR` (`~/.jane/tor`).
///
/// The current release comes from the Tor Project's per-platform update file
/// (`download-<platform>.json`: the combined `downloads.json` is deprecated
/// and never listed Expert Bundles), and the bundle from that release's
/// `dist.torproject.org` directory, over HTTPS only. Before anything is
/// unpacked its SHA-256 must match `sha256sums-signed-build.txt`; when GnuPG is
/// installed that file's signature must also verify against the pinned Tor
/// Browser Developers key, or nothing is installed. Without GnuPG the script
/// says so and relies on HTTPS plus the checksum. Falls back to Homebrew on
/// macOS only when the release metadata cannot be read at all.
const TOR_INSTALL_SCRIPT: &str = r#"set -euo pipefail

OS="$(/usr/bin/uname -s)"
ARCH="$(/usr/bin/uname -m)"
case "$OS:$ARCH" in
  Darwin:arm64)   PLATFORM="macos-aarch64"; META="macos" ;;
  Darwin:x86_64)  PLATFORM="macos-x86_64";  META="macos" ;;
  Linux:x86_64)   PLATFORM="linux-x86_64";  META="linux-x86_64" ;;
  Linux:aarch64)  PLATFORM="linux-aarch64"; META="linux-aarch64" ;;
  *)
    echo "Unsupported platform for automatic Tor Expert Bundle install: $OS/$ARCH" >&2
    exit 1
    ;;
esac

CURL="/usr/bin/curl --proto =https --tlsv1.2 -fsSL"
T="$(/usr/bin/mktemp -d)"
trap '/bin/rm -rf "$T"' EXIT

echo "Checking the current Tor release for $PLATFORM..."
META_URL="https://aus1.torproject.org/torbrowser/update_3/release/download-${META}.json"
VERSION=""
if $CURL "$META_URL" -o "$T/meta.json" 2>/dev/null; then
  VERSION="$(/usr/bin/sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$T/meta.json" | /usr/bin/head -n 1)"
fi
# A version is digits, dots and lowercase letters (16.0.4, 14.5a3); anything
# else would be pasted into a URL and a path, so it is refused.
case "$VERSION" in
  ""|*[!0-9a-z.]*|.*) VERSION="" ;;
esac

if [ -z "$VERSION" ]; then
  if [ "$OS" = "Darwin" ] && command -v brew >/dev/null 2>&1; then
    echo "Could not read the Tor Project release metadata; installing Tor via Homebrew..."
    brew install tor
    exit 0
  fi
  echo "Could not determine the current Tor release from $META_URL." >&2
  exit 1
fi

DIST="https://dist.torproject.org/torbrowser/$VERSION"
FILENAME="tor-expert-bundle-$PLATFORM-$VERSION.tar.gz"

echo "Downloading $FILENAME..."
/usr/bin/curl --proto =https --tlsv1.2 -fL --progress-bar -o "$T/$FILENAME" "$DIST/$FILENAME"

if ! $CURL "$DIST/sha256sums-signed-build.txt" -o "$T/sha256sums.txt"; then
  echo "Could not download the Tor Project checksum file; refusing an unverified binary." >&2
  exit 1
fi

if command -v gpg >/dev/null 2>&1; then
  echo "Verifying the checksum file's signature..."
  if ! $CURL "$DIST/sha256sums-signed-build.txt.asc" -o "$T/sha256sums.txt.asc"; then
    echo "Could not download the checksum file's signature; refusing an unverified binary." >&2
    exit 1
  fi
  export GNUPGHOME="$T/gnupg"
  /bin/mkdir -m 700 "$GNUPGHOME"
  if ! $CURL "https://keys.openpgp.org/vks/v1/by-fingerprint/$TOR_SIGNING_KEY_FPR" -o "$T/signing-key.asc"; then
    echo "Could not download the Tor Browser Developers signing key; refusing an unverified binary." >&2
    exit 1
  fi
  gpg --batch --quiet --import "$T/signing-key.asc" 2>/dev/null
  STATUS="$(gpg --batch --status-fd 1 --verify "$T/sha256sums.txt.asc" "$T/sha256sums.txt" 2>/dev/null || true)"
  # VALIDSIG's last field is the primary key's fingerprint: the signature must
  # come from the pinned key, not from any key that happens to verify.
  if ! printf '%s\n' "$STATUS" | /usr/bin/grep -Eq "^\[GNUPG:\] VALIDSIG .* $TOR_SIGNING_KEY_FPR\$"; then
    echo "The checksum file's signature did not verify against the Tor Browser Developers key; nothing was changed." >&2
    exit 1
  fi
  echo "Signature OK (Tor Browser Developers key $TOR_SIGNING_KEY_FPR)."
else
  echo "GnuPG (gpg) is not installed: verifying by HTTPS and SHA-256 only. Install GnuPG to also check the Tor Project's signature."
fi

echo "Verifying SHA-256 checksum..."
EXPECTED_HASH="$(/usr/bin/awk -v f="$FILENAME" '$2 == f || $2 == ("*" f) || $2 == ("./" f) { print $1; exit }' "$T/sha256sums.txt")"
if [ -z "$EXPECTED_HASH" ]; then
  echo "Checksum entry for $FILENAME not found; refusing an unverified binary." >&2
  exit 1
fi
if command -v shasum >/dev/null 2>&1; then
  ACTUAL_HASH="$(shasum -a 256 "$T/$FILENAME" | /usr/bin/awk '{print $1}')"
else
  ACTUAL_HASH="$(sha256sum "$T/$FILENAME" | /usr/bin/awk '{print $1}')"
fi
if [ "$ACTUAL_HASH" != "$EXPECTED_HASH" ]; then
  echo "SHA-256 mismatch for $FILENAME (expected $EXPECTED_HASH, got $ACTUAL_HASH); nothing was changed." >&2
  exit 1
fi

echo "Unpacking Tor Expert Bundle $VERSION..."
NEW="$TOR_DIR.new"
OLD="$TOR_DIR.old"
/bin/rm -rf "$NEW" "$OLD"
/bin/mkdir -p "$NEW"
/usr/bin/tar -xzf "$T/$FILENAME" -C "$NEW"

if [ ! -f "$NEW/tor/tor" ]; then
  echo "The Tor Expert Bundle archive did not contain tor/tor; nothing was changed." >&2
  /bin/rm -rf "$NEW"
  exit 1
fi

/bin/chmod 0755 "$NEW/tor/tor"
# The macOS bundle ships a `tor` whose header was edited after it was signed,
# and Apple Silicon kills such a program at launch. The archive has matched its
# published hash by now, so an ad-hoc signature vouches for nothing new.
if [ "$OS" = Darwin ] && ! /usr/bin/codesign --verify "$NEW/tor/tor" 2>/dev/null; then
  /usr/bin/codesign --force --sign - "$NEW/tor/tor"
fi
# Run it before it replaces a copy that works.
if ! "$NEW/tor/tor" --version; then
  echo "The downloaded Tor does not run on this computer; nothing was changed." >&2
  /bin/rm -rf "$NEW"
  exit 1
fi
if [ -e "$TOR_DIR" ]; then
  # Keep the existing Tor state (guards, consensus cache) across upgrades.
  if [ -d "$TOR_DIR/state" ]; then
    /bin/mv "$TOR_DIR/state" "$NEW/state"
  fi
  /bin/mv "$TOR_DIR" "$OLD"
fi
/bin/mv "$NEW" "$TOR_DIR"
/bin/rm -rf "$OLD"
echo "Installed Tor Expert Bundle $VERSION in $TOR_DIR"
"#;

/// The Windows counterpart of [`TOR_INSTALL_SCRIPT`]: the same release file,
/// URL and SHA-256 check, unpacked next to `$TOR_DIR` and swapped in only
/// once it holds `tor\tor.exe`. Windows has no GnuPG by default, so the
/// checksum over HTTPS is what verifies it.
const TOR_INSTALL_PS1: &str = r#"$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$meta = Invoke-RestMethod -Uri 'https://aus1.torproject.org/torbrowser/update_3/release/download-windows-x86_64.json'
$version = [string]$meta.version
if ($version -notmatch '^[0-9][0-9a-z.]*$') { throw 'Could not determine the current Tor release' }
$dist = "https://dist.torproject.org/torbrowser/$version"
$file = "tor-expert-bundle-windows-x86_64-$version.tar.gz"
$tmp = Join-Path $env:TEMP ("jane-tor-" + [guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  Invoke-WebRequest -UseBasicParsing -Uri "$dist/$file" -OutFile (Join-Path $tmp $file)
  $sums = (Invoke-WebRequest -UseBasicParsing -Uri "$dist/sha256sums-signed-build.txt").Content
  if ($sums -is [byte[]]) { $sums = [Text.Encoding]::ASCII.GetString($sums) }
  $line = $sums -split "`n" | Where-Object { ($_ -split '\s+')[1] -eq $file } | Select-Object -First 1
  if (-not $line) { throw "SHA-256 entry not found for $file" }
  $expected = ($line -split '\s+')[0].Trim().ToLowerInvariant()
  $actual = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp $file)).Hash.ToLowerInvariant()
  if ($actual -ne $expected) { throw "SHA-256 mismatch for $file; nothing was changed" }
  $new = "$env:TOR_DIR.new"
  if (Test-Path $new) { Remove-Item -Recurse -Force $new }
  New-Item -ItemType Directory -Path $new | Out-Null
  tar -xzf (Join-Path $tmp $file) -C $new
  if (-not (Test-Path (Join-Path $new 'tor\tor.exe'))) { throw 'The archive did not contain tor\tor.exe; nothing was changed' }
  if (Test-Path (Join-Path $env:TOR_DIR 'state')) { Move-Item (Join-Path $env:TOR_DIR 'state') (Join-Path $new 'state') }
  if (Test-Path $env:TOR_DIR) { Remove-Item -Recurse -Force $env:TOR_DIR }
  Move-Item $new $env:TOR_DIR
  & (Join-Path $env:TOR_DIR 'tor\tor.exe') --version
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}"#;

#[derive(Clone, Serialize)]
struct InstallEvent {
    id: LocalTool,
    line: String,
}

static INSTALLING: Mutex<Option<HashSet<LocalTool>>> = Mutex::new(None);
static SPLASH_CHILD_PID: Mutex<Option<u32>> = Mutex::new(None);
static TOR_CHILD_PID: Mutex<Option<u32>> = Mutex::new(None);

/// Stops any Jane-managed Tor daemon child on app shutdown so it never leaks
/// as an orphan process after Jane exits.
pub fn stop_managed_tor() {
    let pid = TOR_CHILD_PID
        .lock()
        .ok()
        .and_then(|mut guard| guard.take());
    let Some(pid) = pid else { return };
    log::info!("local tools: stopping Jane-managed Tor daemon (pid {pid}) on shutdown");
    #[cfg(unix)]
    {
        if let Ok(p) = libc::pid_t::try_from(pid) {
            unsafe {
                libc::kill(p, libc::SIGTERM);
            }
        }
    }
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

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

pub(super) fn require_main_window<R: Runtime>(window: &WebviewWindow<R>) -> Result<(), String> {
    if window.label() != "main" {
        return Err("This action is only allowed from the main window".into());
    }
    Ok(())
}

pub(super) fn home() -> Result<PathBuf, String> {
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
pub(super) fn installer_path(home: &Path) -> String {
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
pub(super) fn strip_appimage_env(cmd: &mut Command) {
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
    let managed = (matches!(tool, LocalTool::Splash)
        && path.as_deref().is_some_and(|p| is_jane_managed_splash(p, home)))
        || (matches!(tool, LocalTool::Tor)
            && path.as_deref().is_some_and(|p| is_jane_managed_tor(p, home)));
    // Splash.app without the CLI: installed, but its GUI binary is not probed.
    if path.is_none() && matches!(tool, LocalTool::Splash) {
        if let Some(app) = splash_app_bundle(home) {
            return LocalToolStatus {
                id: tool,
                installed: true,
                version: app_bundle_version(&app).await,
                path: Some(app.to_string_lossy().into_owned()),
                can_install: can_install(tool),
                managed: false,
            };
        }
    }
    LocalToolStatus {
        id: tool,
        installed: path.is_some(),
        path: path.map(|p| p.to_string_lossy().into_owned()),
        version,
        can_install: can_install(tool),
        managed,
    }
}

/// `CFBundleShortVersionString` of a macOS app bundle, read without launching it.
async fn app_bundle_version(app: &Path) -> Option<String> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let plist = app.join("Contents").join("Info.plist");
    let out = tokio::time::timeout(
        Duration::from_secs(5),
        Command::new("/usr/bin/plutil")
            .args(["-extract", "CFBundleShortVersionString", "raw", "-o", "-"])
            .arg(&plist)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !out.status.success() {
        return None;
    }
    let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!v.is_empty()).then_some(v)
}

#[tauri::command]
pub async fn detect_local_tools() -> Result<Vec<LocalToolStatus>, String> {
    let home = home()?;
    let (ollama, lmstudio, splash, hf, tor) = tokio::join!(
        probe_tool(LocalTool::Ollama, &home),
        probe_tool(LocalTool::Lmstudio, &home),
        probe_tool(LocalTool::Splash, &home),
        probe_tool(LocalTool::Hf, &home),
        probe_tool(LocalTool::Tor, &home),
    );
    Ok(vec![ollama, lmstudio, splash, hf, tor])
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
                LocalTool::Tor => {
                    cmd.env("TOR_DIR", jane_tor_dir(home));
                    TOR_INSTALL_PS1
                }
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
# A valid signature alone proves nothing (an ad-hoc signed app passes): require
# Apple's Developer ID chain *and* Ollama's own team.
if ! /usr/bin/codesign --verify --deep --strict \
    -R="anchor apple generic and certificate leaf[subject.OU] = \"$OLLAMA_TEAM_ID\"" \
    "$T/Ollama.app"; then
  echo "Ollama.app is not signed by Ollama's Apple Developer ID ($OLLAMA_TEAM_ID); not installing it." >&2
  exit 1
fi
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
            cmd.args(["-c", script]).env("OLLAMA_TEAM_ID", OLLAMA_TEAM_ID);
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
            let mut cmd = Command::new("/bin/bash");
            cmd.args(["-c", SPLASH_INSTALL_SCRIPT])
                .env("SPLASH_URL", splash_tarball_url())
                .env("SPLASH_VERSION", SPLASH_VERSION)
                .env("SPLASH_SHA256", SPLASH_TARBALL_SHA256)
                .env("SPLASH_DIR", jane_splash_dir(home))
                .env("BIN_DIR", home.join(".local").join("bin"));
            Ok(cmd)
        }
        LocalTool::Splash => Err("Splash is only supported on Apple Silicon macOS".into()),
        LocalTool::Tor => {
            let mut cmd = Command::new("/bin/bash");
            cmd.args(["-c", TOR_INSTALL_SCRIPT])
                .env("TOR_DIR", jane_tor_dir(home))
                .env("TOR_SIGNING_KEY_FPR", TOR_SIGNING_KEY_FPR);
            Ok(cmd)
        }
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
    // The port Jane's provider for this runtime talks to. LM Studio otherwise
    // reuses the port its server last ran on, which need not be the one Jane
    // probes, so the server would run while Jane shows it stopped.
    port: Option<u16>,
) -> Result<(), String> {
    require_main_window(&window)?;
    let home = home()?;
    if matches!(tool, LocalTool::Hf) {
        return Ok(());
    }
    // Splash.app counts as installed even without the CLI (see `probe_tool`).
    let path = locate(tool, &home);
    let splash_app = matches!(tool, LocalTool::Splash)
        .then(|| splash_app_bundle(&home))
        .flatten();
    if path.is_none() && splash_app.is_none() {
        return Err("Not installed".into());
    }
    let enclosing_app = |p: &Path| {
        p.ancestors()
            .find(|a| a.extension().is_some_and(|e| e == "app"))
            .map(Path::to_path_buf)
    };
    // A launcher (`open`, `lms`) exits by itself once the runtime is up; a
    // server we run directly (`ollama serve`) keeps running and is reaped.
    let mut long_running = false;
    let mut cmd = match tool {
        LocalTool::Hf => unreachable!(),
        LocalTool::Ollama if cfg!(target_os = "macos") => {
            let path = path.expect("checked above");
            // .../Ollama.app/Contents/Resources/ollama -> .../Ollama.app
            let app = enclosing_app(&path).or_else(|| {
                [
                    PathBuf::from("/Applications/Ollama.app"),
                    home.join("Applications").join("Ollama.app"),
                ]
                .into_iter()
                .find(|p| p.is_dir())
            });
            match app {
                Some(app) => {
                    let mut cmd = Command::new("/usr/bin/open");
                    cmd.arg("-a").arg(app).args(["--args", "hidden"]);
                    cmd
                }
                // CLI-only install (e.g. Homebrew without the app).
                None => {
                    long_running = true;
                    let mut cmd = Command::new(&path);
                    cmd.arg("serve");
                    cmd
                }
            }
        }
        LocalTool::Ollama if cfg!(windows) => {
            let path = path.expect("checked above");
            let tray = path.with_file_name("ollama app.exe");
            if tray.is_file() {
                Command::new(tray)
            } else {
                long_running = true;
                let mut cmd = Command::new(&path);
                cmd.arg("serve");
                cmd
            }
        }
        LocalTool::Ollama => {
            long_running = true;
            let mut cmd = Command::new(path.expect("checked above"));
            cmd.arg("serve");
            cmd
        }
        LocalTool::Splash if cfg!(target_os = "macos") => {
            let app = path.as_deref().and_then(enclosing_app).or(splash_app);
            match app {
                Some(app) => {
                    let mut cmd = Command::new("/usr/bin/open");
                    cmd.arg("-a").arg(app);
                    cmd
                }
                None => {
                    return Err(
                        "Splash serves one model at a time: pick a model below to start it".into(),
                    )
                }
            }
        }
        LocalTool::Splash => return Err("Splash is only supported on Apple Silicon macOS".into()),
        LocalTool::Lmstudio => {
            // `server start` boots the daemon first when it is not up.
            let mut cmd = Command::new(path.expect("checked above"));
            cmd.args(lmstudio_start_args(port));
            cmd
        }
        LocalTool::Tor => {
            let target_port = port.unwrap_or(9050);
            // If Tor is already listening on the target port (system Tor or
            // Tor Browser), treat start as a no-op success.
            if !local_port_free(target_port) {
                log::info!("local tools: Tor already listening on 127.0.0.1:{target_port}");
                return Ok(());
            }
            let tor_bin = path.expect("checked above");
            let state_dir = jane_tor_dir(&home).join("state");
            std::fs::create_dir_all(&state_dir)
                .map_err(|e| format!("Could not create Tor state dir: {e}"))?;
            let mut cmd = Command::new(&tor_bin);
            cmd.args([
                "--SocksPort",
                &format!("127.0.0.1:{target_port} IsolateSOCKSAuth"),
                "--DataDirectory",
            ])
            .arg(&state_dir)
            .args(["--ClientOnly", "1"]);
            let geoip = jane_tor_dir(&home).join("data").join("geoip");
            if geoip.is_file() {
                cmd.arg("--GeoIPFile").arg(geoip);
            }
            let geoip6 = jane_tor_dir(&home).join("data").join("geoip6");
            if geoip6.is_file() {
                cmd.arg("--GeoIPv6File").arg(geoip6);
            }
            strip_appimage_env(&mut cmd);
            cmd.env("PATH", installer_path(&home))
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            #[cfg(windows)]
            cmd.creation_flags(0x0800_0000);
            log::info!("local tools: starting Tor daemon on 127.0.0.1:{target_port}");
            let mut child = cmd
                .spawn()
                .map_err(|e| format!("Could not start Tor daemon: {e}"))?;
            let pid = child.id();
            match tokio::time::timeout(Duration::from_millis(1200), child.wait()).await {
                Ok(status) => {
                    let code = match status {
                        Ok(s) => s
                            .code()
                            .map(|c| format!("code {c}"))
                            .unwrap_or_else(|| "a signal".into()),
                        Err(e) => e.to_string(),
                    };
                    return Err(format!("Tor daemon exited right away ({code})"));
                }
                Err(_) => {
                    if let Ok(mut guard) = TOR_CHILD_PID.lock() {
                        *guard = pid;
                    }
                    tokio::spawn(async move {
                        let _ = child.wait().await;
                        if let Ok(mut guard) = TOR_CHILD_PID.lock() {
                            if *guard == pid {
                                *guard = None;
                            }
                        }
                    });
                    return Ok(());
                }
            }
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
    if long_running {
        // Reaped in the background so it never becomes a zombie if it exits
        // while Jane is still open.
        tokio::spawn(async move {
            let _ = child.wait().await;
        });
        return Ok(());
    }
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
    Ok(())
}

/// How far past the preferred port [`find_free_local_port`] looks.
const FREE_PORT_SPAN: u16 = 100;

/// Whether a local server could listen on `127.0.0.1:port`: nothing answers
/// there and the address binds. The connect catches a listener that binding
/// alone can miss (one on the wildcard address, which `SO_REUSEADDR` lets a
/// specific bind sit beside, and which `splash serve`'s own check refuses).
fn local_port_free(port: u16) -> bool {
    use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    if TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok() {
        return false;
    }
    TcpListener::bind(addr).is_ok()
}

/// `preferred`, or the first port after it (within [`FREE_PORT_SPAN`]) that
/// `free` accepts.
fn first_free_port(preferred: u16, free: impl Fn(u16) -> bool) -> Option<u16> {
    (0..=FREE_PORT_SPAN)
        .filter_map(|i| preferred.checked_add(i))
        .find(|&p| p != 0 && free(p))
}

/// The port a local runtime can be started on: `preferred` when nothing holds
/// it, else the next free one. Splash binds 8000 by default, a port Django,
/// uvicorn, vLLM and many Docker stacks also use.
/// The origins Jane's webview sends: `tauri://localhost` (macOS, Linux),
/// `http://tauri.localhost` (Windows), and the dev server in a debug build.
fn jane_origins() -> Vec<&'static str> {
    let mut origins = vec!["tauri://localhost", "http://tauri.localhost"];
    if cfg!(debug_assertions) {
        origins.push("http://localhost:1420");
    }
    origins
}

#[tauri::command]
pub async fn find_free_local_port<R: Runtime>(
    window: WebviewWindow<R>,
    preferred: u16,
) -> Result<u16, String> {
    require_main_window(&window)?;
    tokio::task::spawn_blocking(move || first_free_port(preferred, local_port_free))
        .await
        .map_err(|e| format!("Could not check ports: {e}"))?
        .ok_or_else(|| {
            format!(
                "No free port between {preferred} and {}",
                preferred.saturating_add(FREE_PORT_SPAN)
            )
        })
}

/// Starts `splash serve --model <model> [--port <port>]` in the background.
///
/// Fails (with Splash's own last error line) when `splash serve` exits within
/// the first seconds, e.g. an unknown model or a port already in use, instead
/// of reporting a start that never happened.
#[tauri::command]
pub async fn serve_splash_model<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    model: String,
    port: Option<u16>,
    // A GGUF file or MLX folder already on this machine, served in place
    // (`--model-dir`); `model` then only names it (`owner/repo`).
    model_dir: Option<String>,
    mmproj_path: Option<String>,
) -> Result<(), String> {
    require_main_window(&window)?;
    let trimmed = model.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err("Invalid Splash model identifier".into());
    }
    let home = home()?;
    let path = locate(LocalTool::Splash, &home).ok_or(
        "The splash command-line tool is not installed (Splash.app alone cannot serve a model)",
    )?;
    let jane_data = crate::core::app::commands::get_jan_data_folder_path(app);
    let local: Vec<PathBuf> = model_dir.iter().chain(mmproj_path.iter()).map(PathBuf::from).collect();
    if let Some(bad) = local
        .iter()
        .find(|p| !super::engines::source_allowed(&jane_data, p))
    {
        return Err(format!("{} is not a model Jane knows", bad.display()));
    }
    if mmproj_path.is_some() && model_dir.is_none() {
        return Err("A vision projector needs a local model".into());
    }
    let mut cmd = Command::new(&path);
    cmd.arg("serve").arg("--model").arg(trimmed);
    if let Some(dir) = &model_dir {
        cmd.arg("--model-dir").arg(dir);
    }
    if let Some(mmproj) = &mmproj_path {
        cmd.arg("--mmproj").arg(mmproj);
    }
    if let Some(p) = port {
        cmd.arg("--port").arg(p.to_string());
    }
    // Splash answers a webview only for the origins it is told to: without
    // Jane's own, every chat request from the app is refused.
    for origin in jane_origins() {
        cmd.arg("--allowed-origin").arg(origin);
    }
    strip_appimage_env(&mut cmd);
    cmd.env("PATH", installer_path(&home))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    match port {
        Some(p) => log::info!("local tools: starting splash serve for {trimmed} on port {p}"),
        None => log::info!("local tools: starting splash serve for {trimmed}"),
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not start splash serve: {e}"))?;
    let pid = child.id();
    let tail: std::sync::Arc<Mutex<VecDeque<String>>> = Default::default();
    if let Some(stderr) = child.stderr.take() {
        let tail = tail.clone();
        tokio::spawn(async move {
            use tokio::io::AsyncBufReadExt;
            let mut lines = tokio::io::BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                log::info!("splash serve: {line}");
                if let Ok(mut t) = tail.lock() {
                    t.push_back(line);
                    if t.len() > 20 {
                        t.pop_front();
                    }
                }
            }
        });
    }
    match tokio::time::timeout(Duration::from_secs(3), child.wait()).await {
        Ok(status) => {
            let detail = tail
                .lock()
                .ok()
                .and_then(|t| t.iter().rev().find(|l| !l.trim().is_empty()).cloned())
                .unwrap_or_default();
            // A click while this very model is still starting (Splash may be
            // fetching its weights for minutes) is no failure: it is running.
            if splash_already_serving(&detail, trimmed, port) {
                log::info!("local tools: splash is already starting {trimmed}");
                return Ok(());
            }
            let code = match status {
                Ok(s) => s
                    .code()
                    .map(|c| format!("code {c}"))
                    .unwrap_or_else(|| "a signal".into()),
                Err(e) => e.to_string(),
            };
            Err(if detail.is_empty() {
                format!("splash serve exited right away ({code})")
            } else {
                format!("splash serve exited right away ({code}): {detail}")
            })
        }
        Err(_) => {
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
    }
}

/// Where a Splash start is: its serve record's phase and the bytes of the
/// model's Hugging Face cache, which grow while Splash downloads it.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SplashStartStatus {
    /// `starting` (which downloads the model), `loading`, `warming`,
    /// `ready`, `recovering` or `failed`; None before Splash records one.
    pub phase: Option<String>,
    /// Whether the process the record names still runs.
    pub alive: bool,
    /// The failure a `failed` record words.
    pub failure: Option<String>,
    /// Warm-up steps done and of all, while `warming`.
    pub warmup: Option<(u64, u64)>,
    /// Bytes of `owner/repo` in the Hugging Face cache (blobs, partial ones
    /// included), when a repository was named.
    pub cached_bytes: Option<u64>,
}

/// Splash's serve records: `~/Library/Application Support/Splash/runtime`,
/// which `SPLASH_DATA_DIR` never moves.
fn splash_runtime_dir(home: &Path) -> PathBuf {
    home.join("Library/Application Support/Splash/runtime")
}

/// The models Splash has installed under a name, `owner/repo:VARIANT` (or
/// `owner/repo`), from `models/<owner>/<name>` in its data folder: each is a
/// link to the resolved install, whose `model.json` names it. Installs made
/// from a file path have no such entry, so another app's models stay out.
fn splash_installed_models_in(models: &Path) -> Vec<String> {
    let plain = |s: &str| {
        !s.is_empty()
            && !s.starts_with('.')
            && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    let mut found = Vec::new();
    let Ok(owners) = std::fs::read_dir(models) else { return found };
    for owner in owners.flatten() {
        let owner_name = owner.file_name().to_string_lossy().into_owned();
        if !plain(&owner_name) || !owner.path().is_dir() {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(owner.path()) else { continue };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let (repo, variant) = name.split_once(':').unwrap_or((name.as_str(), ""));
            if !plain(repo) || !(variant.is_empty() || plain(variant)) {
                continue;
            }
            // A link whose install is gone, or one without its model.json,
            // is not a model Splash can serve.
            let Ok(text) = std::fs::read_to_string(entry.path().join("model.json")) else {
                continue;
            };
            let expected = format!("{owner_name}/{name}");
            let named = serde_json::from_str::<serde_json::Value>(&text)
                .ok()
                .and_then(|v| v.get("model")?.as_str().map(str::to_string));
            if named.as_deref().is_none_or(|m| m == expected) {
                found.push(expected);
            }
        }
    }
    found.sort_by_key(|m| m.to_lowercase());
    found
}

/// The models Splash has already downloaded and installed (see
/// [`splash_installed_models_in`]), to start one without retyping its name.
#[tauri::command]
pub async fn splash_installed_models<R: Runtime>(window: WebviewWindow<R>) -> Result<Vec<String>, String> {
    require_main_window(&window)?;
    let home = home()?;
    tokio::task::spawn_blocking(move || {
        splash_installed_models_in(&home.join("Library/Application Support/Splash/models"))
    })
    .await
    .map_err(|e| format!("Reading Splash's models failed: {e}"))
}

/// A serve record (`{"pid":1,"phase":"warming","warmup":{…}}`) in
/// [`SplashStartStatus`]'s words, `alive` left to the caller.
fn parse_serve_record(text: &str) -> Option<(u32, SplashStartStatus)> {
    let v: serde_json::Value = serde_json::from_str(text).ok()?;
    let pid = u32::try_from(v.get("pid")?.as_u64()?).ok()?;
    let phase = v.get("phase").and_then(|p| p.as_str()).map(str::to_string);
    let failure = v.get("failure").map(|f| {
        f.get("message")
            .and_then(|m| m.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| f.to_string())
    });
    let warmup = v.get("warmup").and_then(|w| {
        Some((w.get("steps_done")?.as_u64()?, w.get("steps")?.as_u64()?))
    });
    Some((
        pid,
        SplashStartStatus { phase, alive: false, failure, warmup, cached_bytes: None },
    ))
}

/// Bytes of a repository's blobs in the Hugging Face cache, `.incomplete`
/// downloads included; None for a name that is not `owner/repo`.
fn hf_repo_cached_bytes(hub: &Path, repo_id: &str) -> Option<u64> {
    let (owner, repo) = repo_id.split_once('/')?;
    let plain = |s: &str| {
        !s.is_empty()
            && s != "."
            && s != ".."
            && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    if !plain(owner) || !plain(repo) {
        return None;
    }
    let blobs = hub.join(format!("models--{owner}--{repo}")).join("blobs");
    let Ok(read) = std::fs::read_dir(&blobs) else { return Some(0) };
    Some(
        read.flatten()
            .filter_map(|e| e.metadata().ok())
            .filter(|m| m.is_file())
            .map(|m| m.len())
            .sum(),
    )
}

fn pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let Ok(pid) = libc::pid_t::try_from(pid) else { return false };
        // Signal 0 checks without sending: EPERM still means it exists.
        let sent = unsafe { libc::kill(pid, 0) } == 0;
        sent || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        true
    }
}

/// How the Splash start on `port` goes (see [`SplashStartStatus`]), for a
/// progress bar while it downloads and loads `repo_id`.
#[tauri::command]
pub async fn splash_start_status<R: Runtime>(
    window: WebviewWindow<R>,
    port: u16,
    repo_id: Option<String>,
) -> Result<SplashStartStatus, String> {
    require_main_window(&window)?;
    let home = home()?;
    tokio::task::spawn_blocking(move || {
        let record = std::fs::read_to_string(splash_runtime_dir(&home).join(format!("serve-{port}.json")))
            .ok()
            .and_then(|t| parse_serve_record(&t));
        let mut status = match record {
            Some((pid, mut st)) => {
                st.alive = pid_alive(pid);
                st
            }
            None => SplashStartStatus {
                phase: None,
                alive: false,
                failure: None,
                warmup: None,
                cached_bytes: None,
            },
        };
        status.cached_bytes = repo_id
            .as_deref()
            .and_then(|r| hf_repo_cached_bytes(&super::scan::hf_hub_root(&home), r));
        status
    })
    .await
    .map_err(|e| format!("Reading Splash's state failed: {e}"))
}

/// Whether Splash refused to start because it already serves `model` (on
/// `port`, when one was asked for): `error: Splash is already serving (PID 1,
/// model owner/repo:Q, port 8001, host 127.0.0.1, phase starting); …`.
fn splash_already_serving(line: &str, model: &str, port: Option<u16>) -> bool {
    let Some(rest) = line.split("Splash is already serving (").nth(1) else {
        return false;
    };
    let fields = rest.split(')').next().unwrap_or_default();
    let field = |key: &str| {
        fields
            .split(", ")
            .find_map(|f| f.strip_prefix(key).map(str::trim))
    };
    field("model ") == Some(model)
        && port.is_none_or(|p| field("port ").and_then(|v| v.parse::<u16>().ok()) == Some(p))
}

/// How long a runtime gets to exit after a polite stop before Jane says so.
const STOP_GRACE: Duration = Duration::from_secs(10);

/// One running process: its pid and full command line.
#[cfg_attr(windows, allow(dead_code))]
#[derive(Debug, Clone)]
struct ProcInfo {
    pid: u32,
    args: String,
}

/// Every process of this machine Jane can see, with its full command line.
#[cfg(unix)]
async fn list_processes() -> Result<Vec<ProcInfo>, String> {
    let ps = if Path::new("/bin/ps").is_file() { "/bin/ps" } else { "/usr/bin/ps" };
    // -A: all processes (same meaning on macOS and procps); -ww: never cut
    // the command line short.
    let out = tokio::time::timeout(
        Duration::from_secs(10),
        Command::new(ps)
            .args(["-A", "-ww", "-o", "pid=,args="])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "Listing processes timed out".to_string())?
    .map_err(|e| format!("Could not list processes: {e}"))?;
    if !out.status.success() {
        return Err("Could not list processes".into());
    }
    Ok(parse_ps_output(&String::from_utf8_lossy(&out.stdout)))
}

#[cfg_attr(windows, allow(dead_code))]
fn parse_ps_output(text: &str) -> Vec<ProcInfo> {
    let me = std::process::id();
    text.lines()
        .filter_map(|line| {
            let line = line.trim_start();
            let (pid, args) = line.split_once(char::is_whitespace)?;
            let pid: u32 = pid.parse().ok()?;
            (pid != me).then(|| ProcInfo { pid, args: args.trim().to_string() })
        })
        .collect()
}

/// File name of a command line's executable (`/a/b/ollama serve` -> `ollama`).
#[cfg_attr(windows, allow(dead_code))]
fn exe_name(args: &str) -> &str {
    let argv0 = args.split_whitespace().next().unwrap_or("");
    argv0.rsplit('/').next().unwrap_or(argv0)
}

/// Ollama's server, its model runners, and Ollama.app's own process.
#[cfg_attr(windows, allow(dead_code))]
fn is_ollama_process(args: &str) -> bool {
    matches!(exe_name(args), "ollama" | "Ollama")
}

/// A Tor daemon started by Jane with `--DataDirectory` under `.jane/tor/state`.
#[cfg_attr(windows, allow(dead_code))]
fn is_jane_tor_process(args: &str) -> bool {
    exe_name(args) == "tor" && args.contains(".jane/tor/state")
}

/// A process of a running `splash serve`: the `install/launcher.py serve` it
/// starts as, the `python -m server.server` the launcher leaves running (it
/// outlives the launcher, so Jane is no longer its parent), the
/// `splash serve-native` engine that server runs, or Splash.app. The server
/// counts only when its Python is a Splash install's own. Matched on whole
/// arguments, so a shell or editor whose command line merely mentions
/// "splash" and "serve" is never touched.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_splash_process(args: &str) -> bool {
    let tokens: Vec<&str> = args.split_whitespace().collect();
    let launcher = tokens
        .iter()
        .position(|t| *t == "install/launcher.py" || t.ends_with("/install/launcher.py"));
    if let Some(i) = launcher {
        if tokens[i + 1..].contains(&"serve") {
            return true;
        }
    }
    let argv0 = tokens.first().copied().unwrap_or("");
    let in_splash_install = {
        let lower = argv0.to_ascii_lowercase();
        lower.contains("/splash/") || lower.contains("splash.app/")
    };
    let runs_server = tokens
        .windows(2)
        .any(|w| w[0] == "-m" && w[1] == "server.server");
    if in_splash_install && exe_name(args).starts_with("python") && runs_server {
        return true;
    }
    if exe_name(args) == "splash" && tokens.get(1) == Some(&"serve-native") {
        return true;
    }
    exe_name(args) == "Splash" && args.contains("Splash.app/Contents/MacOS/")
}

#[cfg(unix)]
async fn matching_pids(pred: fn(&str) -> bool) -> Result<Vec<u32>, String> {
    Ok(list_processes()
        .await?
        .into_iter()
        .filter(|p| pred(&p.args))
        .map(|p| p.pid)
        .collect())
}

#[cfg(unix)]
async fn signal(pids: &[u32], sig: &str) {
    if pids.is_empty() {
        return;
    }
    let mut cmd = Command::new("/bin/kill");
    cmd.arg(format!("-{sig}"));
    for pid in pids {
        cmd.arg(pid.to_string());
    }
    let _ = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await;
}

/// Asks every process `pred` matches to exit (TERM) and waits for them to.
/// Returns the pids still alive after `STOP_GRACE`.
#[cfg(unix)]
async fn terminate_and_wait(pred: fn(&str) -> bool) -> Result<Vec<u32>, String> {
    let pids = matching_pids(pred).await?;
    signal(&pids, "TERM").await;
    let until = tokio::time::Instant::now() + STOP_GRACE;
    loop {
        let left = matching_pids(pred).await?;
        if left.is_empty() || tokio::time::Instant::now() >= until {
            return Ok(left);
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
}

#[cfg(unix)]
async fn run_ok(program: &str, args: &[&str]) -> bool {
    tokio::time::timeout(
        Duration::from_secs(60),
        Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .status(),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .is_some_and(|s| s.success())
}

/// Stops Ollama run by a service manager that would otherwise restart it:
/// `brew services` on macOS, the system-wide systemd unit the official Linux
/// installer sets up (root only, so it goes through pkexec like the install).
#[cfg(unix)]
async fn stop_ollama_service() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if run_ok("/bin/launchctl", &["list", "homebrew.mxcl.ollama"]).await {
            let brew = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"]
                .into_iter()
                .find(|b| Path::new(b).is_file())
                .ok_or("Ollama runs as a Homebrew service, but brew was not found")?;
            if !run_ok(brew, &["services", "stop", "ollama"]).await {
                return Err("Could not stop the Homebrew service: run `brew services stop ollama`".into());
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let systemctl = ["/usr/bin/systemctl", "/bin/systemctl"]
            .into_iter()
            .find(|b| Path::new(b).is_file());
        if let Some(systemctl) = systemctl {
            if run_ok(systemctl, &["is-active", "--quiet", "ollama"]).await {
                if !Path::new("/usr/bin/pkexec").is_file() {
                    return Err("Ollama runs as a system service: stop it with `sudo systemctl stop ollama`".into());
                }
                if !run_ok("/usr/bin/pkexec", &[systemctl, "stop", "ollama"]).await {
                    return Err("Stopping Ollama's system service was cancelled or failed".into());
                }
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
async fn windows_image_running(image: &str) -> bool {
    let filter = format!("IMAGENAME eq {image}");
    let mut cmd = Command::new("tasklist");
    cmd.args(["/FI", filter.as_str(), "/NH", "/FO", "CSV"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(0x0800_0000);
    match cmd.output().await {
        Ok(out) => String::from_utf8_lossy(&out.stdout)
            .to_lowercase()
            .contains(&format!("\"{}\"", image.to_lowercase())),
        Err(_) => false,
    }
}

/// Stops a running local runtime without removing any downloaded models.
///
/// Succeeds only once the runtime's processes are gone; otherwise says what
/// is still running and why, rather than reporting a stop that did not happen.
#[tauri::command]
pub async fn stop_local_tool<R: Runtime>(
    window: WebviewWindow<R>,
    tool: LocalTool,
) -> Result<(), String> {
    require_main_window(&window)?;
    let home = home()?;
    log::info!("local tools: stopping {tool:?}");

    match tool {
        LocalTool::Hf => Err("hf is a CLI, not a background runtime".into()),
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
            Ok(())
        }
        LocalTool::Ollama => {
            #[cfg(unix)]
            {
                stop_ollama_service().await?;
                let left = terminate_and_wait(is_ollama_process).await?;
                if !left.is_empty() {
                    return Err(format!(
                        "Ollama is still running (pid {}). It may belong to another user or service.",
                        left.iter().map(u32::to_string).collect::<Vec<_>>().join(", ")
                    ));
                }
                Ok(())
            }
            #[cfg(windows)]
            {
                // The tray app first, or it starts the server again.
                for image in ["ollama app.exe", "ollama.exe"] {
                    let mut cmd = Command::new("taskkill");
                    cmd.args(["/IM", image, "/T", "/F"])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .creation_flags(0x0800_0000);
                    let _ = cmd.status().await;
                }
                let until = tokio::time::Instant::now() + STOP_GRACE;
                loop {
                    let mut running = Vec::new();
                    for image in ["ollama app.exe", "ollama.exe"] {
                        if windows_image_running(image).await {
                            running.push(image);
                        }
                    }
                    if running.is_empty() {
                        return Ok(());
                    }
                    if tokio::time::Instant::now() >= until {
                        return Err(format!(
                            "Ollama is still running ({}). It may run as a service or as another user.",
                            running.join(", ")
                        ));
                    }
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
            }
        }
        LocalTool::Splash => {
            #[cfg(target_os = "macos")]
            {
                let left = terminate_and_wait(is_splash_process).await?;
                if !left.is_empty() {
                    // `splash serve` can sit in a long Metal dispatch; it holds no
                    // state worth a graceful exit, so finish it.
                    signal(&left, "KILL").await;
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    let still = matching_pids(is_splash_process).await?;
                    if !still.is_empty() {
                        return Err(format!(
                            "Splash is still running (pid {})",
                            still.iter().map(u32::to_string).collect::<Vec<_>>().join(", ")
                        ));
                    }
                }
                if let Ok(mut g) = SPLASH_CHILD_PID.lock() {
                    *g = None;
                }
                Ok(())
            }
            #[cfg(not(target_os = "macos"))]
            {
                Err("Splash is only supported on Apple Silicon macOS".into())
            }
        }
        LocalTool::Tor => {
            stop_managed_tor();
            #[cfg(target_os = "macos")]
            {
                if run_ok("/bin/launchctl", &["list", "homebrew.mxcl.tor"]).await {
                    if let Some(brew) = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"]
                        .into_iter()
                        .find(|b| Path::new(b).is_file())
                    {
                        let _ = run_ok(brew, &["services", "stop", "tor"]).await;
                    }
                }
            }
            #[cfg(unix)]
            {
                let left = terminate_and_wait(is_jane_tor_process).await?;
                if !left.is_empty() {
                    signal(&left, "KILL").await;
                }
            }
            Ok(())
        }
    }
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
pub(crate) fn lmstudio_models_root(home: &Path) -> PathBuf {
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

/// `lms` arguments that start the server, on `port` when Jane names one.
fn lmstudio_start_args(port: Option<u16>) -> Vec<String> {
    let mut args = vec!["server".to_string(), "start".to_string()];
    if let Some(port) = port.filter(|p| *p > 0) {
        args.extend(["--port".to_string(), port.to_string()]);
    }
    args
}

/// What `scan_local_models` found, and whether it stopped early.
#[derive(Serialize)]
pub struct LocalModelScan {
    pub models: Vec<super::scan::FoundModel>,
    /// The scan hit its time/entry budget; some folders were not searched.
    pub truncated: bool,
}

/// Lists models already on this machine (other apps' folders, the Hugging
/// Face cache, the user's folders, plus any `extra_dirs` the user picked), so
/// they can be added to Jane without downloading them again.
#[tauri::command]
pub async fn scan_local_models<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    extra_dirs: Option<Vec<String>>,
) -> Result<LocalModelScan, String> {
    require_main_window(&window)?;
    let home = home()?;
    let jane_data = crate::core::app::commands::get_jan_data_folder_path(app);
    let extra: Vec<PathBuf> = extra_dirs
        .unwrap_or_default()
        .into_iter()
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_dir())
        .collect();
    let started = std::time::Instant::now();
    let (models, truncated) = tokio::task::spawn_blocking(move || {
        super::scan::scan_machine(&home, &jane_data, &extra)
    })
    .await
    .map_err(|e| format!("Model scan failed: {e}"))?;
    log::info!(
        "local tools: model scan found {} models in {:?}{}",
        models.len(),
        started.elapsed(),
        if truncated { " (stopped early)" } else { "" }
    );
    remember_found(&models);
    Ok(LocalModelScan { models, truncated })
}

/// Canonical model files/folders (and projectors) the last scan reported.
/// Only these may be granted by `allow_found_model`.
static LAST_SCAN: std::sync::Mutex<Option<std::collections::HashSet<PathBuf>>> =
    std::sync::Mutex::new(None);

fn remember_found(models: &[super::scan::FoundModel]) {
    let set = models
        .iter()
        .flat_map(|m| std::iter::once(&m.path).chain(m.mmproj_path.as_ref()))
        .filter_map(|p| Path::new(p).canonicalize().ok())
        .collect();
    *LAST_SCAN.lock().unwrap_or_else(|e| e.into_inner()) = Some(set);
}

/// Whether every path is one the last scan found (canonical comparison).
pub(super) fn found_by_last_scan(paths: &[&Path]) -> bool {
    let guard = LAST_SCAN.lock().unwrap_or_else(|e| e.into_inner());
    let Some(found) = guard.as_ref() else { return false };
    paths
        .iter()
        .all(|p| p.canonicalize().is_ok_and(|c| found.contains(&c)))
}

/// Lets the app read a model the scan found, as if the user had picked it in
/// a file dialog, so it can be imported in place. The read-only file commands
/// refuse paths outside the data folder the user never handed to Jane; a
/// scanned model was shown to the user and chosen by them, and Rust (not the
/// web view) knows what the scan found, so nothing else can be granted here.
#[tauri::command]
pub fn allow_found_model<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    path: String,
    mmproj_path: Option<String>,
) -> Result<(), String> {
    require_main_window(&window)?;
    let mut paths = vec![PathBuf::from(&path)];
    paths.extend(mmproj_path.map(PathBuf::from));
    let refs: Vec<&Path> = paths.iter().map(PathBuf::as_path).collect();
    if !found_by_last_scan(&refs) {
        return Err(format!("{path} was not found by the last model scan"));
    }
    let grants: Vec<PathBuf> = paths.iter().flat_map(|p| grant_targets(p)).collect();
    crate::core::filesystem::grants::record_picks(&app, &grants);
    Ok(())
}

/// What reading a found model needs granted. Grants compare symlink-resolved
/// paths, and a Hugging Face cache snapshot is a folder of links into
/// `../../blobs`: a grant on the folder alone would not cover the files the
/// engine reads through it. So a folder also grants the target of each file
/// directly in it (nothing deeper, nothing outside the model's own files).
pub(super) fn grant_targets(path: &Path) -> Vec<PathBuf> {
    let mut out = vec![path.to_path_buf()];
    // A split GGUF's later parts load through the first one.
    out.extend(super::scan::split_siblings(path).into_iter().filter(|p| p.is_file()));
    if path.is_dir() {
        if let Ok(read) = std::fs::read_dir(path) {
            for entry in read.flatten() {
                let child = entry.path();
                if child.is_file() {
                    if let Ok(target) = child.canonicalize() {
                        if !target.starts_with(path.canonicalize().unwrap_or_default()) {
                            out.push(target);
                        }
                    }
                }
            }
        }
    }
    out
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

    #[test]
    fn keeps_the_preferred_port_when_it_is_free() {
        assert_eq!(first_free_port(8000, |_| true), Some(8000));
    }

    #[test]
    fn moves_past_ports_another_app_holds() {
        assert_eq!(first_free_port(8000, |p| p > 8002), Some(8003));
        assert_eq!(first_free_port(8000, |_| false), None);
        // Never wraps past the last port or offers port 0.
        assert_eq!(first_free_port(u16::MAX - 1, |p| p == 0), None);
        assert_eq!(first_free_port(u16::MAX, |_| true), Some(u16::MAX));
    }

    #[test]
    fn a_listening_port_is_not_free() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(!local_port_free(port));
        drop(listener);
        assert!(local_port_free(port));
    }

    #[test]
    fn lmstudio_starts_on_the_port_jane_uses() {
        assert_eq!(lmstudio_start_args(None), vec!["server", "start"]);
        assert_eq!(lmstudio_start_args(Some(0)), vec!["server", "start"]);
        assert_eq!(
            lmstudio_start_args(Some(1234)),
            vec!["server", "start", "--port", "1234"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_model_folder_grants_its_files_targets() {
        let dir = tempfile::tempdir().unwrap();
        let blobs = dir.path().join("blobs");
        let snap = dir.path().join("snapshots/rev");
        std::fs::create_dir_all(&blobs).unwrap();
        std::fs::create_dir_all(&snap).unwrap();
        std::fs::write(blobs.join("aaa"), b"{}").unwrap();
        std::fs::write(blobs.join("unrelated"), b"x").unwrap();
        std::os::unix::fs::symlink(blobs.join("aaa"), snap.join("config.json")).unwrap();
        std::fs::write(snap.join("local.txt"), b"x").unwrap();
        std::fs::create_dir_all(snap.join("sub")).unwrap();

        let got = grant_targets(&snap);
        assert_eq!(got[0], snap);
        let aaa = blobs.join("aaa").canonicalize().unwrap();
        assert!(got.contains(&aaa), "{got:?}");
        // Files already inside the folder are covered by its grant; nothing
        // else in blobs is granted.
        assert_eq!(got.len(), 2, "{got:?}");
        // A file grants just itself.
        let file = blobs.join("unrelated");
        assert_eq!(grant_targets(&file), vec![file]);
        // The first part of a split model grants the parts beside it.
        for i in 1..=2 {
            std::fs::write(dir.path().join(format!("M-0000{i}-of-00002.gguf")), b"x").unwrap();
        }
        let first = dir.path().join("M-00001-of-00002.gguf");
        assert_eq!(
            grant_targets(&first),
            vec![first.clone(), dir.path().join("M-00002-of-00002.gguf")]
        );
    }

    #[test]
    fn only_paths_from_the_last_scan_can_be_granted() {
        let dir = tempfile::tempdir().unwrap();
        let model = dir.path().join("m.gguf");
        let other = dir.path().join("secret.txt");
        std::fs::write(&model, b"x").unwrap();
        std::fs::write(&other, b"x").unwrap();
        remember_found(&[crate::core::local_tools::scan::FoundModel {
            format: crate::core::local_tools::scan::FoundFormat::Gguf,
            source: crate::core::local_tools::scan::FoundSource::Folder,
            name: "m".into(),
            path: model.to_string_lossy().into_owned(),
            mmproj_path: None,
            size_bytes: 1,
            already_imported: false,
        }]);
        assert!(found_by_last_scan(&[&model]));
        // Through a `..` detour it is the same file.
        let detour = dir.path().join("sub/../m.gguf");
        std::fs::create_dir_all(dir.path().join("sub")).unwrap();
        assert!(found_by_last_scan(&[&detour]));
        assert!(!found_by_last_scan(&[&other]));
        assert!(!found_by_last_scan(&[&model, &other]));
        assert!(!found_by_last_scan(&[Path::new("/etc/passwd")]));
    }

    use super::*;

    #[test]
    #[cfg(unix)]
    fn lists_the_models_splash_installed_by_name() {
        let dir = tempfile::tempdir().unwrap();
        let models = dir.path();
        let install = |hash: &str, json: &str| {
            let d = models.join(".resolved").join(hash);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("model.json"), json).unwrap();
            d
        };
        std::fs::create_dir_all(models.join("Org")).unwrap();
        let a = install("a", r#"{"model":"Org/Big-GGUF:AD-IQ3_S"}"#);
        std::os::unix::fs::symlink(&a, models.join("Org/Big-GGUF:AD-IQ3_S")).unwrap();
        let b = install("b", r#"{"model":"Org/small-4bit"}"#);
        std::os::unix::fs::symlink(&b, models.join("Org/small-4bit")).unwrap();
        // A link to an install that is gone.
        std::os::unix::fs::symlink(models.join(".resolved/gone"), models.join("Org/Gone-GGUF:Q4")).unwrap();
        // An install by path is only a hashed selection.
        std::fs::create_dir_all(models.join(".selections")).unwrap();
        let c = install("c", r#"{"model":"/Users/x/model.gguf"}"#);
        std::os::unix::fs::symlink(&c, models.join(".selections/c")).unwrap();
        assert_eq!(
            splash_installed_models_in(models),
            vec!["Org/Big-GGUF:AD-IQ3_S".to_string(), "Org/small-4bit".to_string()]
        );
        assert!(splash_installed_models_in(&models.join("missing")).is_empty());
    }

    #[test]
    fn reads_splash_serve_records() {
        let (pid, st) = parse_serve_record(r#"{"pid":70125,"phase":"starting"}"#).unwrap();
        assert_eq!(pid, 70125);
        assert_eq!(st.phase.as_deref(), Some("starting"));
        let (_, st) =
            parse_serve_record(r#"{"pid":1,"phase":"warming","warmup":{"steps_done":2,"steps":5}}"#).unwrap();
        assert_eq!(st.warmup, Some((2, 5)));
        let (_, st) = parse_serve_record(
            r#"{"pid":1,"phase":"failed","failure":{"kind":"install","message":"download failed"}}"#,
        )
        .unwrap();
        assert_eq!(st.failure.as_deref(), Some("download failed"));
        assert!(parse_serve_record("{}").is_none());
        assert!(parse_serve_record("not json").is_none());
    }

    #[test]
    fn counts_a_repositorys_cached_blobs_partial_ones_included() {
        let dir = tempfile::tempdir().unwrap();
        let blobs = dir.path().join("models--org--Big-GGUF/blobs");
        std::fs::create_dir_all(&blobs).unwrap();
        std::fs::write(blobs.join("aaa"), vec![0u8; 300]).unwrap();
        std::fs::write(blobs.join("bbb.1234.incomplete"), vec![0u8; 50]).unwrap();
        assert_eq!(hf_repo_cached_bytes(dir.path(), "org/Big-GGUF"), Some(350));
        assert_eq!(hf_repo_cached_bytes(dir.path(), "org/Missing"), Some(0));
        assert_eq!(hf_repo_cached_bytes(dir.path(), "../etc"), None);
        assert_eq!(hf_repo_cached_bytes(dir.path(), "org/.."), None);
    }

    #[test]
    fn this_process_is_alive() {
        assert!(pid_alive(std::process::id()));
    }

    #[test]
    fn splash_already_serving_the_same_model_is_no_failure() {
        let line = "error: Splash is already serving (PID 70125, model AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF:AD-IQ3_S, port 8001, host 127.0.0.1, phase starting); stop it with Ctrl+C first, or serve on another --port";
        let m = "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF:AD-IQ3_S";
        assert!(splash_already_serving(line, m, Some(8001)));
        assert!(splash_already_serving(line, m, None));
        assert!(!splash_already_serving(line, m, Some(8002)));
        assert!(!splash_already_serving(line, "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF:AD-Q4_K_M", Some(8001)));
        assert!(!splash_already_serving("error: no single GGUF matches :X", m, Some(8001)));
    }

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
            parse_version("splash 1.8.0"),
            Some("1.8.0".into())
        );
    }

    #[test]
    fn matches_only_real_splash_serve_processes() {
        // Homebrew's wrapper and Jane's checkout both exec into launcher.py.
        assert!(is_splash_process(
            "/opt/homebrew/opt/splash/libexec/python/bin/python3 -s -u /opt/homebrew/opt/splash/libexec/install/launcher.py serve --model unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M"
        ));
        assert!(is_splash_process(
            "/Users/u/.jane/splash/.venv/bin/python -u /Users/u/.jane/splash/install/launcher.py serve --model mlx-community/Qwen3.8-27B-4bit --port 8000"
        ));
        assert!(is_splash_process("/Applications/Splash.app/Contents/MacOS/Splash"));
        // What the launcher leaves running once it has started the server.
        assert!(is_splash_process(
            "/Users/u/.jane/splash/libexec/python/bin/python3 -u -P -m server.server /Users/u/Library/Application Support/Splash/models/.resolved/abc --model jane/Qwen3.6-35B-A3B-UD-IQ3_XXS --port 8001"
        ));
        assert!(is_splash_process(
            "/opt/homebrew/Cellar/splash/1.8.0/libexec/python/bin/python3 -u -P -m server.server /x --model m"
        ));
        assert!(is_splash_process(
            "/Users/u/.jane/splash/libexec/engine/splash serve-native /Users/u/Library/Application Support/Splash/models/.resolved/abc auto auto"
        ));
        // Another project's `server.server`, or Splash's engine asked something else.
        assert!(!is_splash_process("/usr/bin/python3 -m server.server --port 8000"));
        assert!(!is_splash_process("/Users/u/venv/bin/python -m server.server"));
        assert!(!is_splash_process("/Users/u/.jane/splash/libexec/engine/splash --version"));
        assert!(!is_splash_process("/Users/u/.jane/splash/libexec/python/bin/python3 -m pip list"));
        // Mentions of splash and serve elsewhere are left alone.
        assert!(!is_splash_process("/bin/zsh -c ps ax | grep splash; echo serve"));
        assert!(!is_splash_process("vim splash_server.py"));
        assert!(!is_splash_process("python3 /x/install/launcher.py --version"));
        assert!(!is_splash_process("/usr/bin/python3 serve.py --name splash"));
    }

    #[test]
    fn matches_ollama_processes_by_executable_name() {
        assert!(is_ollama_process("/Applications/Ollama.app/Contents/MacOS/Ollama"));
        assert!(is_ollama_process("/Applications/Ollama.app/Contents/Resources/ollama serve"));
        assert!(is_ollama_process("/usr/local/bin/ollama runner --model /x/blobs/sha256-1"));
        assert!(!is_ollama_process("/bin/zsh -c ollama list"));
        assert!(!is_ollama_process("/usr/bin/tail -f /home/u/.ollama/logs/server.log"));
    }

    #[test]
    fn parses_ps_output_and_skips_self() {
        let me = std::process::id();
        let text = format!("  1 /sbin/launchd\n{me} /path/to/jane\n 4242 /usr/local/bin/ollama serve\ngarbage\n");
        let procs = parse_ps_output(&text);
        assert_eq!(procs.len(), 2);
        assert_eq!(procs[1].pid, 4242);
        assert_eq!(procs[1].args, "/usr/local/bin/ollama serve");
    }

    #[test]
    fn splash_install_script_verifies_the_download_before_replacing_anything() {
        let script = SPLASH_INSTALL_SCRIPT;
        let os_check = script.find("sw_vers -productVersion").unwrap();
        let download = script.find("curl -fL").unwrap();
        let checksum = script.find("shasum -a 256 -c").unwrap();
        let unpack = script.find("tar -xzf").unwrap();
        let replace = script.find(r#"/bin/mv "$NEW" "$SPLASH_DIR""#).unwrap();
        assert!(os_check < download && download < checksum && checksum < unpack && unpack < replace);
        // Nothing is built: no Xcode, git or system Python involved.
        assert!(!script.contains("git clone") && !script.contains("make ") && !script.contains("xcrun"));
        // Never replaces a splash the user put in ~/.local/bin themselves.
        assert!(!script.contains("ln -sf"));
    }

    #[test]
    fn splash_comes_from_the_official_release() {
        let url = splash_tarball_url();
        assert!(url.starts_with("https://github.com/incoai/splash/releases/download/"));
        assert!(url.contains(SPLASH_VERSION));
        assert_eq!(SPLASH_TARBALL_SHA256.len(), 64);
        assert!(SPLASH_TARBALL_SHA256.chars().all(|c| c.is_ascii_hexdigit()));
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
    #[test]
    fn splash_admits_the_webview_origins() {
        let origins = jane_origins();
        assert!(origins.contains(&"tauri://localhost"));
        assert!(origins.contains(&"http://tauri.localhost"));
    }

    #[test]
    fn tor_install_script_verifies_before_unpacking() {
        let script = TOR_INSTALL_SCRIPT;
        // The deprecated combined file lists only Tor Browser, never the bundle.
        assert!(!script.contains("downloads.json"));
        let at = |needle: &str| {
            script
                .find(needle)
                .unwrap_or_else(|| panic!("script lacks {needle:?}"))
        };
        let meta = at("release/download-${META}.json");
        let download = at(r#"-o "$T/$FILENAME" "$DIST/$FILENAME""#);
        let sums = at(r#""$DIST/sha256sums-signed-build.txt" -o"#);
        let signature = at("--verify");
        let checksum = at(r#"if [ "$ACTUAL_HASH" != "$EXPECTED_HASH" ]"#);
        let unpack = at("tar -xzf");
        let replace = at(r#"/bin/mv "$NEW" "$TOR_DIR""#);
        assert!(meta < download && download < sums && sums < signature);
        assert!(signature < checksum && checksum < unpack && unpack < replace);
        // Re-signed only once the hash matched, and run before it replaces
        // anything: the macOS bundle's own signature is broken.
        let resign = at("codesign --force --sign -");
        let runs = at(r#"if ! "$NEW/tor/tor" --version"#);
        assert!(checksum < resign && unpack < resign && resign < runs && runs < replace);
        // Every download is HTTPS-only, and the signer is the pinned key.
        assert!(script.contains("--proto =https"));
        assert!(script.contains(r#"VALIDSIG .* $TOR_SIGNING_KEY_FPR\$"#));
        assert_eq!(TOR_SIGNING_KEY_FPR.len(), 40);
        assert!(TOR_SIGNING_KEY_FPR.bytes().all(|b| b.is_ascii_hexdigit()));
    }

    #[test]
    fn tor_install_ps1_checks_the_hash_before_unpacking() {
        let ps1 = TOR_INSTALL_PS1;
        assert!(!ps1.contains("downloads.json"));
        let hash = ps1.find("if ($actual -ne $expected)").unwrap();
        let unpack = ps1.find("tar -xzf").unwrap();
        let swap = ps1.find("Move-Item $new $env:TOR_DIR").unwrap();
        assert!(ps1.contains("download-windows-x86_64.json"));
        assert!(hash < unpack && unpack < swap);
    }

    /// The version check is run as the script runs it: whatever the release
    /// file says, only a plain version string reaches the URL and the path.
    #[cfg(unix)]
    #[test]
    fn tor_install_script_refuses_a_hostile_version() {
        let start = TOR_INSTALL_SCRIPT.find(r#"case "$VERSION" in"#).unwrap();
        let end = start + TOR_INSTALL_SCRIPT[start..].find("esac").unwrap() + 4;
        let check = &TOR_INSTALL_SCRIPT[start..end];
        for (input, kept) in [
            ("16.0.4", true),
            ("14.5a3", true),
            ("", false),
            ("../../evil", false),
            ("16.0.4;rm -rf x", false),
            ("16.0.4/../x", false),
            (".hidden", false),
            ("16 0", false),
            ("$(id)", false),
            ("16.0.4\nx", false),
        ] {
            let out = std::process::Command::new("/bin/bash")
                .arg("-c")
                .arg(format!("{check}\nprintf %s \"$VERSION\""))
                .env("VERSION", input)
                .output()
                .unwrap();
            let got = String::from_utf8(out.stdout).unwrap();
            assert_eq!(got, if kept { input } else { "" }, "{input:?}");
        }
    }

    #[test]
    fn matches_only_jane_managed_tor_processes() {
        assert!(is_jane_tor_process(
            "/Users/u/.jane/tor/tor/tor --SocksPort 127.0.0.1:9050 IsolateSOCKSAuth --DataDirectory /Users/u/.jane/tor/state --ClientOnly 1"
        ));
        assert!(!is_jane_tor_process("/usr/bin/tor -f /etc/tor/torrc"));
        assert!(!is_jane_tor_process("/bin/zsh -c grep .jane/tor/state"));
    }

}
