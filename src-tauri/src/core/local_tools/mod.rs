//! Detects and installs the local AI tools Jane works with: Ollama, the LM
//! Studio command-line daemon (llmster + `lms`) and the Hugging Face CLI.
//!
//! Every installer is the vendor's official one, run as the current user:
//!
//! | tool     | macOS                                  | Linux                     | Windows                     |
//! |----------|----------------------------------------|---------------------------|-----------------------------|
//! | Ollama   | Ollama-darwin.zip -> /Applications     | install.sh via pkexec     | install.ps1                 |
//! | LM Studio| lmstudio.ai/install.sh (llmster)       | lmstudio.ai/install.sh    | lmstudio.ai/install.ps1     |
//! | hf       | bundled `uv tool install huggingface_hub` (all platforms)                                  |
//!
//! Ollama's own macOS script ends with `sudo ln -s` into /usr/local/bin, which
//! cannot prompt from a GUI app, so on macOS the app bundle is installed
//! directly and the symlink skipped; Jane talks to Ollama over HTTP anyway.
//! `hf` goes through the `uv` Jane already ships, which fetches its own Python,
//! so it works on a Mac without Xcode tools and on Windows without Python.

pub mod commands;
pub mod engines;
pub mod scan;

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LocalTool {
    Ollama,
    Lmstudio,
    Splash,
    Hf,
    Tor,
}

impl LocalTool {
    pub const ALL: [LocalTool; 5] = [
        LocalTool::Ollama,
        LocalTool::Lmstudio,
        LocalTool::Splash,
        LocalTool::Hf,
        LocalTool::Tor,
    ];

    fn exe_name(self) -> &'static str {
        match self {
            LocalTool::Ollama => "ollama",
            LocalTool::Lmstudio => "lms",
            LocalTool::Splash => "splash",
            LocalTool::Hf => "hf",
            LocalTool::Tor => "tor",
        }
    }

    fn version_args(self) -> &'static [&'static str] {
        match self {
            LocalTool::Ollama => &["--version"],
            LocalTool::Lmstudio => &["version"],
            LocalTool::Splash => &["--version"],
            LocalTool::Hf => &["version"],
            LocalTool::Tor => &["--version"],
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct LocalToolStatus {
    pub id: LocalTool,
    pub installed: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    /// Whether Jane can install it on this OS without a terminal.
    pub can_install: bool,
    /// Whether the copy found is the one Jane installed itself (Splash:
    /// the official release in `~/.jane/splash`). Always false for tools the
    /// user installed some other way.
    pub managed: bool,
}

/// The official Splash release Jane installs (github.com/incoai/splash).
pub const SPLASH_VERSION: &str = "1.8.0";
/// SHA-256 of that release's macOS tarball, as its SHA256SUMS lists it.
pub const SPLASH_TARBALL_SHA256: &str =
    "b7c16546f663a8ba40270951248db0ee7c72ec482f644fa574cac30e80a9255a";

/// The official tarball of [`SPLASH_VERSION`]: Python, engine and kernels,
/// ready to run (the same file Homebrew's formula installs).
pub fn splash_tarball_url() -> String {
    format!(
        "https://github.com/incoai/splash/releases/download/{v}/splash-{v}-arm64-macos26.tar.gz",
        v = SPLASH_VERSION
    )
}

/// Where Jane keeps its own copy of Splash.
pub(crate) fn jane_splash_dir(home: &Path) -> PathBuf {
    home.join(".jane").join("splash")
}

/// Where Jane keeps its managed Tor Expert Bundle and state directory.
pub(crate) fn jane_tor_dir(home: &Path) -> PathBuf {
    home.join(".jane").join("tor")
}

/// Whether `path` (after resolving links) is inside Jane's own Tor copy.
pub(crate) fn is_jane_managed_tor(path: &Path, home: &Path) -> bool {
    let Ok(root) = jane_tor_dir(home).canonicalize() else {
        return false;
    };
    path.canonicalize().is_ok_and(|p| p.starts_with(&root))
}

/// Splash.app, when installed. Its GUI executable is never run as the CLI.
pub(crate) fn splash_app_bundle(home: &Path) -> Option<PathBuf> {
    [
        PathBuf::from("/Applications/Splash.app"),
        home.join("Applications").join("Splash.app"),
    ]
    .into_iter()
    .find(|p| p.is_dir())
}

/// Whether `path` (after resolving links) is inside Jane's own Splash copy.
pub(crate) fn is_jane_managed_splash(path: &Path, home: &Path) -> bool {
    let Ok(root) = jane_splash_dir(home).canonicalize() else {
        return false;
    };
    path.canonicalize().is_ok_and(|p| p.starts_with(&root))
}

fn with_exe(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    }
}

/// LM Studio's home folder: `~/.lmstudio`, unless the user moved it, in which
/// case `~/.lmstudio-home-pointer` holds the new location.
pub(crate) fn lmstudio_home(home: &Path) -> PathBuf {
    std::fs::read_to_string(home.join(".lmstudio-home-pointer"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".lmstudio"))
}

/// Well-known install locations, checked before PATH: an app started from the
/// Dock or Start menu does not inherit the PATH a shell profile sets up.
pub(crate) fn known_locations(tool: LocalTool, home: &Path) -> Vec<PathBuf> {
    let exe = with_exe(tool.exe_name());
    let mut out = Vec::new();
    match tool {
        LocalTool::Ollama => {
            if cfg!(target_os = "macos") {
                out.push(PathBuf::from("/Applications/Ollama.app/Contents/Resources/ollama"));
                out.push(home.join("Applications/Ollama.app/Contents/Resources/ollama"));
                out.push(PathBuf::from("/opt/homebrew/bin/ollama"));
            }
            if cfg!(windows) {
                if let Some(local) = std::env::var_os("LOCALAPPDATA") {
                    out.push(PathBuf::from(local).join("Programs").join("Ollama").join(&exe));
                }
            }
            if cfg!(unix) {
                out.push(PathBuf::from("/usr/local/bin").join(&exe));
                out.push(PathBuf::from("/usr/bin").join(&exe));
            }
        }
        LocalTool::Lmstudio => {
            out.push(lmstudio_home(home).join("bin").join(&exe));
            out.push(home.join(".lmstudio").join("bin").join(&exe));
            out.push(home.join(".cache").join("lm-studio").join("bin").join(&exe));
            if cfg!(windows) {
                if let Some(local) = std::env::var_os("LOCALAPPDATA") {
                    out.push(PathBuf::from(local).join("lm-studio").join("bin").join(&exe));
                }
            }
        }
        LocalTool::Splash => {
            // Only the `splash` CLI launcher: Jane's own copy first, so the
            // release Jane installed wins over an older one elsewhere. Splash.app's GUI
            // executable (Contents/MacOS/Splash) is not a CLI and is never run
            // with `--version` or `serve`; see `splash_app_bundle`.
            if cfg!(target_os = "macos") {
                out.push(jane_splash_dir(home).join("splash"));
                out.push(home.join(".local").join("bin").join("splash"));
                out.push(PathBuf::from("/opt/homebrew/bin/splash"));
                out.push(PathBuf::from("/usr/local/bin/splash"));
                out.push(PathBuf::from("/Applications/Splash.app/Contents/Resources/splash"));
                out.push(home.join("Applications/Splash.app/Contents/Resources/splash"));
            }
        }
        LocalTool::Hf => {
            if let Some(xdg_bin) = std::env::var_os("XDG_BIN_HOME").filter(|v| !v.is_empty()) {
                out.push(PathBuf::from(xdg_bin).join(&exe));
            }
            if let Some(xdg_data) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
                if let Some(parent) = PathBuf::from(xdg_data).parent() {
                    out.push(parent.join("bin").join(&exe));
                }
            }
            out.push(home.join(".local").join("bin").join(&exe));
            if cfg!(windows) {
                out.push(home.join(".hf-cli").join("venv").join("Scripts").join(&exe));
            } else {
                out.push(home.join(".hf-cli").join("venv").join("bin").join(&exe));
                out.push(PathBuf::from("/opt/homebrew/bin").join(&exe));
                out.push(PathBuf::from("/usr/local/bin").join(&exe));
            }
        }
        LocalTool::Tor => {
            // Jane's managed Tor Expert Bundle comes first so our SHA-256 verified
            // copy takes precedence over stale system binaries.
            out.push(jane_tor_dir(home).join("tor").join(&exe));
            out.push(jane_tor_dir(home).join(&exe));
            if cfg!(target_os = "macos") {
                out.push(PathBuf::from("/opt/homebrew/bin/tor"));
                out.push(PathBuf::from("/usr/local/bin/tor"));
                out.push(PathBuf::from(
                    "/Applications/Tor Browser.app/Contents/Resources/TorBrowser/Tor/tor",
                ));
                out.push(home.join(
                    "Applications/Tor Browser.app/Contents/Resources/TorBrowser/Tor/tor",
                ));
            }
            if cfg!(windows) {
                if let Some(local) = std::env::var_os("LOCALAPPDATA") {
                    out.push(
                        PathBuf::from(local)
                            .join("Tor Browser")
                            .join("Browser")
                            .join("TorBrowser")
                            .join("Tor")
                            .join(&exe),
                    );
                }
            }
            if cfg!(unix) {
                out.push(PathBuf::from("/usr/bin").join(&exe));
                out.push(PathBuf::from("/usr/local/bin").join(&exe));
            }
        }
    }
    out
}

fn search_path(exe: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(exe))
        .find(|candidate| candidate.is_file())
}

pub(crate) fn locate(tool: LocalTool, home: &Path) -> Option<PathBuf> {
    known_locations(tool, home)
        .into_iter()
        .find(|p| p.is_file())
        .or_else(|| search_path(&with_exe(tool.exe_name())))
}

/// First `x.y`, `x.y.z` or `x.y.z.w` (Tor's) in a tool's version output, preferring explicit
/// `version X.Y.Z` labels and ignoring numbers embedded inside identifiers
/// like `python3.10`.
pub(crate) fn parse_version(output: &str) -> Option<String> {
    static LABELED_RE: OnceLock<regex::Regex> = OnceLock::new();
    static BARE_RE: OnceLock<regex::Regex> = OnceLock::new();
    let labeled = LABELED_RE.get_or_init(|| {
        regex::Regex::new(r"(?i)\bversion(?:\s+is)?[:=\s]+v?(\d+\.\d+(?:\.\d+){0,2}(?:[-+][0-9A-Za-z.]+)?)")
            .expect("valid labeled version regex")
    });
    if let Some(caps) = labeled.captures(output) {
        if let Some(m) = caps.get(1) {
            return Some(m.as_str().to_string());
        }
    }
    let bare = BARE_RE.get_or_init(|| {
        regex::Regex::new(r"(?:^|[\sv:=])(\d+\.\d+(?:\.\d+){0,2}(?:[-+][0-9A-Za-z.]+)?)")
            .expect("valid bare version regex")
    });
    bare.captures(output)
        .and_then(|caps| caps.get(1))
        .map(|m| m.as_str().to_string())
}

pub(crate) fn can_install(tool: LocalTool) -> bool {
    if cfg!(any(target_os = "android", target_os = "ios")) {
        return false;
    }
    match tool {
        // The Linux script needs root; without pkexec there is no GUI prompt.
        LocalTool::Ollama if cfg!(target_os = "linux") => search_path("pkexec").is_some(),
        // Splash is Apple Silicon macOS only.
        LocalTool::Splash => cfg!(all(target_os = "macos", target_arch = "aarch64")),
        _ => true,
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn follows_a_moved_lmstudio_home() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(lmstudio_home(dir.path()), dir.path().join(".lmstudio"));
        std::fs::write(dir.path().join(".lmstudio-home-pointer"), "/Volumes/Big/lmstudio\n")
            .unwrap();
        assert_eq!(lmstudio_home(dir.path()), PathBuf::from("/Volumes/Big/lmstudio"));
    }
    use super::*;

    #[test]
    fn parses_versions_from_tool_output() {
        assert_eq!(parse_version("ollama version is 0.12.3").as_deref(), Some("0.12.3"));
        assert_eq!(
            parse_version("Warning: could not connect\nclient version is 0.13.0").as_deref(),
            Some("0.13.0")
        );
        assert_eq!(parse_version("huggingface_hub version: 1.2.3").as_deref(), Some("1.2.3"));
        assert_eq!(parse_version("CLI commit: abc").as_deref(), None);
    }

    #[test]
    fn looks_in_the_vendor_install_dirs() {
        let home = Path::new("/home/u");
        let lms = known_locations(LocalTool::Lmstudio, home);
        assert!(lms[0].ends_with(Path::new(".lmstudio/bin").join(with_exe("lms"))));
        // XDG_BIN_HOME / XDG_DATA_HOME, when set, come first; ~/.local/bin always follows.
        let hf = known_locations(LocalTool::Hf, home);
        assert!(hf.contains(&home.join(".local").join("bin").join(with_exe("hf"))));
    }

    #[test]
    fn splash_candidates_prefer_janes_checkout_and_skip_the_gui_binary() {
        let home = Path::new("/Users/u");
        let splash = known_locations(LocalTool::Splash, home);
        if cfg!(target_os = "macos") {
            assert_eq!(splash[0], home.join(".jane/splash/splash"));
        }
        assert!(splash.iter().all(|p| !p.ends_with("Contents/MacOS/Splash")));
    }

    #[test]
    fn recognises_janes_own_splash_checkout() {
        let dir = tempfile::tempdir().unwrap();
        let checkout = jane_splash_dir(dir.path());
        std::fs::create_dir_all(&checkout).unwrap();
        std::fs::write(checkout.join("splash"), b"").unwrap();
        let other = dir.path().join("splash");
        std::fs::write(&other, b"").unwrap();
        assert!(is_jane_managed_splash(&checkout.join("splash"), dir.path()));
        assert!(!is_jane_managed_splash(&other, dir.path()));
        #[cfg(unix)]
        {
            let link = dir.path().join("link-splash");
            std::os::unix::fs::symlink(checkout.join("splash"), &link).unwrap();
            assert!(is_jane_managed_splash(&link, dir.path()));
        }
    }

    #[test]
    fn finds_an_executable_in_a_known_location() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join(".lmstudio").join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join(with_exe("lms")), b"").unwrap();
        assert_eq!(locate(LocalTool::Lmstudio, dir.path()), Some(bin.join(with_exe("lms"))));
    }

    #[test]
    fn tor_candidates_prefer_janes_managed_bundle() {
        let home = Path::new("/Users/u");
        let tor = known_locations(LocalTool::Tor, home);
        assert_eq!(tor[0], home.join(".jane/tor/tor").join(with_exe("tor")));
        assert_eq!(parse_version("Tor version 0.4.8.12.").as_deref(), Some("0.4.8.12"));
    }

    #[test]
    fn recognises_janes_own_tor_bundle() {
        let dir = tempfile::tempdir().unwrap();
        let tor_bin_dir = jane_tor_dir(dir.path()).join("tor");
        std::fs::create_dir_all(&tor_bin_dir).unwrap();
        let managed = tor_bin_dir.join(with_exe("tor"));
        std::fs::write(&managed, b"").unwrap();
        let other = dir.path().join(with_exe("tor"));
        std::fs::write(&other, b"").unwrap();
        assert!(is_jane_managed_tor(&managed, dir.path()));
        assert!(!is_jane_managed_tor(&other, dir.path()));
    }
}
