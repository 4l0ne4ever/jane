//! Optional abuse blocklist: Ahmia's published list of child-sexual-abuse
//! hidden services plus the user's own entries.
//!
//! Ahmia publishes no addresses, only the MD5 of each banned hostname
//! (`md5("<56 chars>.onion")`, lowercase hex, one per line), so the list can
//! be held and checked without ever holding a link. The user's own entries are
//! hashed the same way before matching. A host is looked up by its normalized
//! root: an `.onion` address is cut to its last two labels, so a prefix
//! (`www.`, `cdn.`, `a.b.`) never slips past, and a clearweb host is checked at
//! every parent domain, so an entry for `example.com` covers its subdomains.
//!
//! Checked before every connection a Tor tool makes (the first request and
//! every redirect hop), on every search result, and on every `.onion` address
//! in returned text, which is redacted.
//!
//! The list itself is fetched only through Tor, from Ahmia's `.onion` address,
//! so updating it never shows the user's IP to Ahmia or their network.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use md5::{Digest, Md5};
use regex::Regex;
use url::Url;

/// Where Ahmia serves the raw hash list, over its hidden service.
pub const AHMIA_BANNED_URL: &str =
    "http://juhanurmihxlp77nkq76byazcldy2hlmovfu2epvl5ankdibsot4csyd.onion/blacklist/banned/";

/// A downloaded list older than this is refreshed before use (the old one is
/// kept and used if the refresh fails).
pub const LIST_MAX_AGE: Duration = Duration::from_secs(7 * 24 * 3600);

/// Fewer entries than this means a truncated or substituted download, not the
/// real list (about 60,000 entries in 2026): it is refused, not installed.
pub const MIN_AHMIA_ENTRIES: usize = 10_000;

/// Byte caps for the list download (the list is about 2 MB of text).
pub const LIST_MAX_WIRE_BYTES: usize = 16 * 1024 * 1024;
pub const LIST_MAX_DECODED_BYTES: usize = 16 * 1024 * 1024;

pub type HostHash = [u8; 16];

/// The refusal a blocked address gets. The address itself is not repeated.
pub const BLOCKED_MESSAGE: &str =
    "Refusing this address: it is on the abuse blocklist (Ahmia's list of child sexual abuse sites, or your own list).";

/// The text a blocked `.onion` address in returned content is replaced with.
pub const REDACTED: &str = "[blocked .onion address]";

/// The user's blocklist settings, as the host passes them on each call.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BlocklistConfig {
    /// Whether any blocking happens. Hosts default it on; `Default` is off so
    /// a bare config in tests and tools stays inert.
    pub enabled: bool,
    /// The user's own entries: `.onion` or clearweb hosts, URLs, or MD5 hashes.
    pub custom: Vec<String>,
    /// Where the downloaded Ahmia list lives. `None` uses
    /// [`default_list_path`].
    pub list_path: Option<PathBuf>,
}

/// `~/.jane/tor/blocklist/ahmia-banned.txt`, shared by the desktop app and the
/// `jan` CLI so one download serves both.
pub fn default_list_path() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .or_else(|| std::env::var_os("USERPROFILE").filter(|h| !h.is_empty()))?;
    Some(
        PathBuf::from(home)
            .join(".jane")
            .join("tor")
            .join("blocklist")
            .join("ahmia-banned.txt"),
    )
}

pub fn md5_of(text: &str) -> HostHash {
    let mut hasher = Md5::new();
    hasher.update(text.as_bytes());
    hasher.finalize().into()
}

/// A host as it is looked up: lowercase, without port, brackets or trailing
/// dots, and for `.onion` cut to `<address>.onion`. Accepts a bare host or a
/// URL. `None` for something with no host at all.
pub fn normalize_host(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    let host = if trimmed.contains("://") {
        Url::parse(trimmed).ok()?.host_str()?.to_string()
    } else {
        // `host`, `host:port` or `host/path`: parse it as an http URL.
        Url::parse(&format!("http://{trimmed}")).ok()?.host_str()?.to_string()
    };
    let host = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    if host == "onion" || host.ends_with(".onion") {
        let labels: Vec<&str> = host.split('.').filter(|l| !l.is_empty()).collect();
        if labels.len() < 2 {
            return None;
        }
        return Some(labels[labels.len() - 2..].join("."));
    }
    Some(host)
}

/// The names a host is checked under: its `.onion` root, or a clearweb host
/// and each parent domain down to two labels (`a.b.example.com`,
/// `b.example.com`, `example.com`). An IP literal is checked as itself.
fn lookup_names(host: &str) -> Vec<String> {
    let Some(norm) = normalize_host(host) else {
        return Vec::new();
    };
    if norm.ends_with(".onion") || norm.parse::<std::net::IpAddr>().is_ok() {
        return vec![norm];
    }
    let labels: Vec<&str> = norm.split('.').collect();
    if labels.len() < 2 {
        return vec![norm];
    }
    (0..=labels.len() - 2).map(|i| labels[i..].join(".")).collect()
}

/// One of the user's entries as the hash it matches: 32 hex characters are
/// taken as an MD5 already (Ahmia's format), anything else as a host or URL.
pub fn parse_custom_entry(entry: &str) -> Result<HostHash, String> {
    let trimmed = entry.trim();
    if trimmed.len() == 32 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        let mut out = [0u8; 16];
        hex::decode_to_slice(trimmed.to_ascii_lowercase(), &mut out)
            .map_err(|e| format!("Invalid MD5 entry: {e}"))?;
        return Ok(out);
    }
    let host = normalize_host(trimmed)
        .ok_or_else(|| format!("'{trimmed}' is neither a host, a URL nor a 32-character MD5"))?;
    if !host.contains('.') && host.parse::<std::net::IpAddr>().is_err() {
        return Err(format!("'{trimmed}' is not a full domain (e.g. example.com or <address>.onion)"));
    }
    Ok(md5_of(&host))
}

/// Ahmia's list, parsed strictly: every line is 32 hex characters (blank lines
/// and a trailing `\r` are tolerated). A single other line, or fewer than
/// [`MIN_AHMIA_ENTRIES`] entries, refuses the whole file: a list that is not
/// exactly Ahmia's must never silently stand in for it.
pub fn parse_ahmia_list(text: &str) -> Result<HashSet<HostHash>, String> {
    let mut out = HashSet::new();
    for (n, line) in text.lines().enumerate() {
        let line = line.trim_end_matches('\r').trim();
        if line.is_empty() {
            continue;
        }
        if line.len() != 32 || !line.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!(
                "The blocklist is not in Ahmia's format (line {} is not a 32-character MD5).",
                n + 1
            ));
        }
        let mut hash = [0u8; 16];
        hex::decode_to_slice(line.to_ascii_lowercase(), &mut hash)
            .map_err(|e| format!("Invalid blocklist line {}: {e}", n + 1))?;
        out.insert(hash);
    }
    if out.len() < MIN_AHMIA_ENTRIES {
        return Err(format!(
            "The blocklist has only {} entries (expected at least {MIN_AHMIA_ENTRIES}): refusing a truncated or substituted list.",
            out.len()
        ));
    }
    Ok(out)
}

/// The effective blocklist for one call.
#[derive(Debug, Clone, Default)]
pub struct Blocklist {
    ahmia: Arc<HashSet<HostHash>>,
    custom: HashSet<HostHash>,
    /// The one host Ahmia's list does not apply to (see [`Self::for_engine`]).
    engine: Option<String>,
}

impl Blocklist {
    pub fn new(ahmia: Arc<HashSet<HostHash>>, custom: &[String]) -> Self {
        // An entry that does not parse was refused when the user added it; one
        // edited into a config file by hand is skipped, not fatal.
        let custom = custom
            .iter()
            .filter_map(|e| parse_custom_entry(e).ok())
            .collect();
        Self { ahmia, custom, engine: None }
    }

    /// The same list with the search engine at `url` let through, for the search
    /// request alone. Ahmia lists the engines that index everything, so with it
    /// on they could not be asked at all; what they answer is still filtered by
    /// the full list. The user's own entries apply to an engine too.
    pub fn for_engine(&self, url: &str) -> Self {
        let engine = Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_ascii_lowercase));
        Self { engine, ..self.clone() }
    }

    pub fn ahmia_len(&self) -> usize {
        self.ahmia.len()
    }

    /// Whether `host` (or a URL) is blocked under any of its lookup names.
    pub fn is_blocked_host(&self, host: &str) -> bool {
        let is_engine = self.engine.as_deref().is_some_and(|e| e.eq_ignore_ascii_case(host));
        lookup_names(host).iter().any(|name| {
            let hash = md5_of(name);
            self.custom.contains(&hash) || (!is_engine && self.ahmia.contains(&hash))
        })
    }

    /// Whether the URL's host is blocked. A URL that does not parse is not.
    pub fn is_blocked_url(&self, url: &str) -> bool {
        Url::parse(url.trim())
            .ok()
            .and_then(|u| u.host_str().map(str::to_string))
            .is_some_and(|h| self.is_blocked_host(&h))
    }

    /// Whether `url` names a blocked `.onion` address anywhere, percent-encoded
    /// or not.
    pub fn mentions_blocked(&self, url: &str) -> bool {
        let decoded: String = url::form_urlencoded::parse(url.as_bytes())
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join("&");
        [url, decoded.as_str()].iter().any(|t| self.redact(t) != **t)
    }

    /// `text` with every blocked `.onion` address (any subdomain, any case)
    /// replaced by [`REDACTED`], so a page cannot hand the model a banned link
    /// to follow or repeat.
    pub fn redact(&self, text: &str) -> String {
        static ONION_RE: OnceLock<Regex> = OnceLock::new();
        let re = ONION_RE.get_or_init(|| {
            Regex::new(r"(?i)\b(?:[a-z0-9-]+\.)*[a-z2-7]{56}\.onion\b").expect("valid onion regex")
        });
        re.replace_all(text, |caps: &regex::Captures| {
            if self.is_blocked_host(&caps[0]) {
                REDACTED.to_string()
            } else {
                caps[0].to_string()
            }
        })
        .into_owned()
    }
}

/// A parsed list with the file and modification time it was read from.
type CachedList = Option<(PathBuf, SystemTime, Arc<HashSet<HostHash>>)>;

/// The parsed list per file, reloaded only when the file changes.
fn cache() -> &'static Mutex<CachedList> {
    static CACHE: OnceLock<Mutex<CachedList>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

/// Facts about the downloaded list, for a settings screen.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct BlocklistStatus {
    pub path: String,
    pub present: bool,
    pub entries: usize,
    /// Seconds since the Unix epoch of the last successful download.
    pub updated_at: Option<u64>,
    pub stale: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn modified(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).and_then(|m| m.modified()).ok()
}

fn is_stale(mtime: SystemTime) -> bool {
    SystemTime::now()
        .duration_since(mtime)
        .map(|age| age > LIST_MAX_AGE)
        .unwrap_or(false)
}

/// Loads and parses the list at `path`, from the cache when the file has not
/// changed since it was last read.
pub fn load_list(path: &Path) -> Result<Arc<HashSet<HostHash>>, String> {
    let mtime = modified(path).ok_or_else(|| "The abuse blocklist has not been downloaded yet.".to_string())?;
    if let Ok(guard) = cache().lock() {
        if let Some((p, t, set)) = guard.as_ref() {
            if p == path && *t == mtime {
                return Ok(set.clone());
            }
        }
    }
    let text = std::fs::read_to_string(path)
        .map_err(|e| format!("Could not read the abuse blocklist {}: {e}", path.display()))?;
    let set = Arc::new(parse_ahmia_list(&text)?);
    if let Ok(mut guard) = cache().lock() {
        *guard = Some((path.to_path_buf(), mtime, set.clone()));
    }
    Ok(set)
}

pub fn status(path: &Path) -> BlocklistStatus {
    let mtime = modified(path);
    let (entries, error) = match mtime.map(|_| load_list(path)) {
        Some(Ok(set)) => (set.len(), None),
        Some(Err(e)) => (0, Some(e)),
        None => (0, None),
    };
    BlocklistStatus {
        path: path.display().to_string(),
        present: mtime.is_some(),
        entries,
        updated_at: mtime
            .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map(|d| d.as_secs()),
        stale: mtime.is_some_and(is_stale),
        error,
    }
}

/// Writes a verified list to `path` atomically (a sibling temp file renamed
/// over it), readable only by the user.
pub fn install_list(path: &Path, text: &str) -> Result<usize, String> {
    let set = parse_ahmia_list(text)?;
    let dir = path
        .parent()
        .ok_or_else(|| format!("No directory for {}", path.display()))?;
    std::fs::create_dir_all(dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    let tmp = dir.join(format!(".ahmia-banned.{}.tmp", std::process::id()));
    std::fs::write(&tmp, text).map_err(|e| format!("Could not write {}: {e}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Could not install {}: {e}", path.display())
    })?;
    if let Ok(mut guard) = cache().lock() {
        if let Some(mtime) = modified(path) {
            *guard = Some((path.to_path_buf(), mtime, Arc::new(set.clone())));
        }
    }
    Ok(set.len())
}

/// One download at a time, so parallel tool calls on first use share it.
fn update_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// After a failed refresh of a list that is merely old, how long calls go on
/// with the old one before trying again. Without it, every call while Ahmia is
/// down would wait out the download's timeout first.
const RETRY_AFTER: Duration = Duration::from_secs(3600);

fn last_failure() -> &'static Mutex<Option<(PathBuf, Instant)>> {
    static LAST: OnceLock<Mutex<Option<(PathBuf, Instant)>>> = OnceLock::new();
    LAST.get_or_init(|| Mutex::new(None))
}

fn failed_recently(path: &Path) -> bool {
    last_failure()
        .lock()
        .is_ok_and(|l| l.as_ref().is_some_and(|(p, at)| p == path && at.elapsed() < RETRY_AFTER))
}

/// Whether the list at `path` has to be downloaded before a call can go on.
fn needs_download(path: &Path) -> bool {
    match modified(path) {
        None => true,
        Some(mtime) => load_list(path).is_err() || (is_stale(mtime) && !failed_recently(path)),
    }
}

/// Downloads Ahmia's list through Tor (its `.onion` address only, never
/// clearnet) and installs it at `path` if it verifies.
pub async fn update_list(socks5h_url: &str, path: &Path) -> Result<usize, String> {
    let _one = update_lock().lock().await;
    download_list(socks5h_url, path).await
}

async fn download_list(socks5h_url: &str, path: &Path) -> Result<usize, String> {
    let resp = crate::transport::tor_get_limited(
        AHMIA_BANNED_URL,
        socks5h_url,
        false,
        120,
        None,
        crate::transport::Limits {
            wire: LIST_MAX_WIRE_BYTES,
            decoded: LIST_MAX_DECODED_BYTES,
        },
    )
    .await?;
    if resp.status >= 400 {
        return Err(format!("Ahmia (.onion) returned HTTP {} for the blocklist", resp.status));
    }
    if resp.truncated {
        return Err("The blocklist download was cut short; nothing was changed.".into());
    }
    install_list(path, &resp.body_text)
}

/// The blocklist one call checks against, or `None` when the user turned it
/// off. A missing list is downloaded through Tor first; if that fails the call
/// is refused (the user asked for blocking, so no blocking means no access). A
/// list past [`LIST_MAX_AGE`] is refreshed, and kept if the refresh fails.
pub async fn resolve(config: &BlocklistConfig, socks5h_url: &str) -> Result<Option<Blocklist>, String> {
    if !config.enabled {
        return Ok(None);
    }
    let path = config
        .list_path
        .clone()
        .or_else(default_list_path)
        .ok_or_else(|| "No home directory to keep the abuse blocklist in.".to_string())?;
    if needs_download(&path) {
        let _one = update_lock().lock().await;
        // Another call may have finished the download while this one waited.
        let outcome = if needs_download(&path) {
            download_list(socks5h_url, &path).await.map(|_| ())
        } else {
            Ok(())
        };
        if let Err(e) = outcome {
            match load_list(&path) {
                Ok(_) => {
                    log::warn!("tor blocklist: refresh failed, using the previous list: {e}");
                    if let Ok(mut last) = last_failure().lock() {
                        *last = Some((path.clone(), Instant::now()));
                    }
                }
                Err(_) => {
                    return Err(format!(
                        "The abuse blocklist is on but could not be downloaded through Tor ({e}). \
                         Refusing to browse without it: update it in Settings -> Tor / Deep Web, or turn it off there."
                    ))
                }
            }
        }
    }
    let ahmia = load_list(&path)?;
    Ok(Some(Blocklist::new(ahmia, &config.custom)))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) const ONION_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion";
    pub(crate) const ONION_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.onion";

    /// A syntactically valid Ahmia-format list holding `banned` plus enough
    /// filler hashes to pass [`MIN_AHMIA_ENTRIES`].
    pub(crate) fn list_with(banned: &[&str]) -> String {
        let mut lines: Vec<String> = banned.iter().map(|h| hex::encode(md5_of(h))).collect();
        for i in 0..MIN_AHMIA_ENTRIES {
            lines.push(hex::encode(md5_of(&format!("filler-{i}"))));
        }
        lines.join("\n") + "\n"
    }

    #[test]
    fn md5_matches_ahmias_published_scheme() {
        // The example Ahmia's page and `echo -n x.onion | md5sum` agree on.
        assert_eq!(hex::encode(md5_of("abcdefghijklmnop.onion")), "c50b9578b6357a561909ff29331ad7ad");
    }

    #[test]
    fn hosts_normalize_to_their_onion_root() {
        for input in [
            ONION_A.to_string(),
            ONION_A.to_uppercase(),
            format!("{ONION_A}."),
            format!("www.{ONION_A}"),
            format!("a.b.cdn.{ONION_A}"),
            format!("http://{ONION_A}/path?q=1"),
            format!("https://user@WWW.{}:8443/x", ONION_A.to_uppercase()),
            format!("{ONION_A}:80"),
            format!("{ONION_A}/page"),
        ] {
            assert_eq!(normalize_host(&input).as_deref(), Some(ONION_A), "{input}");
        }
        assert_eq!(normalize_host("Sub.Example.COM.").as_deref(), Some("sub.example.com"));
        assert_eq!(normalize_host(""), None);
        assert_eq!(normalize_host("   "), None);
    }

    #[test]
    fn a_blocked_onion_is_caught_under_every_spelling() {
        let list = Arc::new(parse_ahmia_list(&list_with(&[ONION_A])).unwrap());
        let bl = Blocklist::new(list, &[]);
        for spelled in [
            ONION_A.to_string(),
            ONION_A.to_uppercase(),
            format!("{ONION_A}."),
            format!("www.{ONION_A}"),
            format!("x.y.z.{ONION_A}"),
        ] {
            assert!(bl.is_blocked_host(&spelled), "{spelled}");
            assert!(bl.is_blocked_url(&format!("http://{spelled}/a")), "{spelled}");
            assert!(bl.is_blocked_url(&format!("https://{spelled}:443/a")), "{spelled}");
        }
        assert!(!bl.is_blocked_host(ONION_B));
        assert!(!bl.is_blocked_url("not a url"));
        // Not fooled by the banned address appearing in a path or query.
        assert!(!bl.is_blocked_url(&format!("http://{ONION_B}/{ONION_A}?u={ONION_A}")));
    }

    #[test]
    fn custom_entries_take_hosts_urls_and_hashes() {
        let empty = Arc::new(HashSet::new());
        let hash_b = hex::encode(md5_of(ONION_B));
        let bl = Blocklist::new(
            empty,
            &[
                format!("https://www.{ONION_A}/x"),
                hash_b.to_uppercase(),
                "Example.com".into(),
                "  ".into(),
                "garbage entry with spaces".into(),
            ],
        );
        assert!(bl.is_blocked_host(ONION_A));
        assert!(bl.is_blocked_host(ONION_B));
        // A clearweb entry covers its subdomains, not its siblings or lookalikes.
        assert!(bl.is_blocked_host("example.com"));
        assert!(bl.is_blocked_host("deep.sub.example.com"));
        assert!(!bl.is_blocked_host("example.org"));
        assert!(!bl.is_blocked_host("notexample.com"));
        assert!(!bl.is_blocked_host("example.com.evil.net"));
    }

    #[test]
    fn custom_entries_are_validated() {
        assert!(parse_custom_entry(ONION_A).is_ok());
        assert!(parse_custom_entry("0123456789abcdef0123456789ABCDEF").is_ok());
        assert!(parse_custom_entry("example.com").is_ok());
        assert!(parse_custom_entry("").is_err());
        assert!(parse_custom_entry("localhost").is_err());
        assert!(parse_custom_entry("has spaces in it").is_err());
        assert_eq!(parse_custom_entry(&format!("www.{ONION_A}")).unwrap(), md5_of(ONION_A));
    }

    #[test]
    fn the_list_parser_refuses_anything_but_ahmias_format() {
        assert!(parse_ahmia_list(&list_with(&[])).is_ok());
        // CRLF and blank lines are tolerated.
        assert!(parse_ahmia_list(&list_with(&[]).replace('\n', "\r\n\n")).is_ok());
        // Too short: a truncated or substituted download.
        assert!(parse_ahmia_list("c50b9578b6357a561909ff29331ad7ad\n").is_err());
        assert!(parse_ahmia_list("").is_err());
        // One bad line anywhere refuses the whole file.
        for bad in ["<html>", "c50b9578b6357a561909ff29331ad7a", "c50b9578b6357a561909ff29331ad7adX", "zz0b9578b6357a561909ff29331ad7ad"] {
            let text = format!("{}{bad}\n", list_with(&[]));
            assert!(parse_ahmia_list(&text).is_err(), "{bad}");
        }
    }

    #[test]
    fn returned_text_has_blocked_onions_redacted() {
        let list = Arc::new(parse_ahmia_list(&list_with(&[ONION_A])).unwrap());
        let bl = Blocklist::new(list, &[]);
        let text = format!(
            "see http://www.{} and {} but also {ONION_B}/ok",
            ONION_A.to_uppercase(),
            ONION_A
        );
        let out = bl.redact(&text);
        assert!(!out.to_ascii_lowercase().contains(ONION_A), "{out}");
        assert_eq!(out.matches(REDACTED).count(), 2, "{out}");
        assert!(out.contains(ONION_B), "{out}");
    }

    #[test]
    fn installing_is_atomic_verified_and_cached() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join("ahmia-banned.txt");
        assert!(!status(&path).present);
        assert!(load_list(&path).is_err());
        // A bad download changes nothing.
        assert!(install_list(&path, "<html>blocked</html>").is_err());
        assert!(!path.exists());
        let n = install_list(&path, &list_with(&[ONION_A])).unwrap();
        assert_eq!(n, MIN_AHMIA_ENTRIES + 1);
        let s = status(&path);
        assert!(s.present && !s.stale && s.error.is_none());
        assert_eq!(s.entries, n);
        assert!(load_list(&path).unwrap().contains(&md5_of(ONION_A)));
        // A later bad download keeps the good list.
        assert!(install_list(&path, "short\n").is_err());
        assert!(load_list(&path).unwrap().contains(&md5_of(ONION_A)));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let leftovers: Vec<_> = std::fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[tokio::test]
    async fn switched_off_resolves_to_nothing_and_never_touches_the_network() {
        let cfg = BlocklistConfig::default();
        // A proxy that does not exist: any network use would error.
        assert!(resolve(&cfg, "socks5h://127.0.0.1:1").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn on_with_no_list_and_no_tor_refuses() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = BlocklistConfig {
            enabled: true,
            custom: vec![],
            list_path: Some(dir.path().join("ahmia-banned.txt")),
        };
        let err = resolve(&cfg, "socks5h://127.0.0.1:1").await.unwrap_err();
        assert!(err.contains("Refusing to browse without it"), "{err}");
    }

    #[tokio::test]
    async fn a_present_fresh_list_is_used_without_downloading() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ahmia-banned.txt");
        install_list(&path, &list_with(&[ONION_A])).unwrap();
        let cfg = BlocklistConfig {
            enabled: true,
            custom: vec![ONION_B.into()],
            list_path: Some(path),
        };
        let bl = resolve(&cfg, "socks5h://127.0.0.1:1").await.unwrap().unwrap();
        assert!(bl.is_blocked_host(ONION_A) && bl.is_blocked_host(ONION_B));
    }

    #[test]
    fn a_blocked_address_inside_another_url_is_noticed() {
        let bl = Blocklist::new(Arc::new(parse_ahmia_list(&list_with(&[ONION_A])).unwrap()), &[]);
        assert!(bl.mentions_blocked(&format!("http://{ONION_B}/go?u=http://{ONION_A}/x")));
        assert!(bl.mentions_blocked(&format!("http://{ONION_B}/go?u=http%3A%2F%2Fwww.{ONION_A}%2Fx")));
        assert!(!bl.mentions_blocked(&format!("http://{ONION_B}/go?u=http%3A%2F%2F{ONION_B}%2Fx+y")));
    }

    #[tokio::test]
    async fn an_old_list_is_used_and_not_retried_on_every_call_while_ahmia_is_down() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ahmia-banned.txt");
        install_list(&path, &list_with(&[ONION_A])).unwrap();
        let old = SystemTime::now() - LIST_MAX_AGE - Duration::from_secs(60);
        std::fs::File::options().write(true).open(&path).unwrap().set_modified(old).unwrap();
        assert!(needs_download(&path));
        let cfg = BlocklistConfig { enabled: true, custom: vec![], list_path: Some(path.clone()) };
        let bl = resolve(&cfg, "socks5h://127.0.0.1:1").await.unwrap().unwrap();
        assert!(bl.is_blocked_host(ONION_A));
        assert!(!needs_download(&path), "a failed refresh waits before the next try");
    }
}
