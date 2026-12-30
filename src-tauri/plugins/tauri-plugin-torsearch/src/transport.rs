//! Fail-closed Tor SOCKS5h HTTP transport with per-host circuit isolation,
//! manual per-hop redirect vetting, anti-SSRF, streaming wire+decompressed
//! byte caps, and binary payload rejection.

use std::io::Read;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use flate2::read::{DeflateDecoder, GzDecoder, ZlibDecoder};
use futures_util::StreamExt;
use rand::RngCore;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, ACCEPT_ENCODING, ACCEPT_LANGUAGE, CONTENT_ENCODING, CONTENT_TYPE, LOCATION, USER_AGENT};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use url::Url;

use crate::blocklist::{Blocklist, BLOCKED_MESSAGE};
use crate::sanitize::vet_outgoing_url;

pub const DEFAULT_TOR_DAEMON_PORT: u16 = 9050;
pub const DEFAULT_TOR_BROWSER_PORT: u16 = 9150;
pub const MAX_REDIRECTS: usize = 5;
pub const MAX_WIRE_BYTES: usize = 1_048_576; // 1 MiB raw wire cap
pub const MAX_DECODED_BYTES: usize = 2_097_152; // 2 MiB decompressed cap
pub const REQUEST_TIMEOUT_SECS: u64 = 45;
const PROBE_TIMEOUT_MS: u64 = 800;

/// Uniform Tor Browser User-Agent (no Jane version or OS fingerprint).
const TOR_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; rv:128.0) Gecko/20100101 Firefox/128.0";

/// Ephemeral per-process salt for `IsolateSOCKSAuth` per-host circuit isolation.
fn session_salt() -> &'static str {
    static SALT: OnceLock<String> = OnceLock::new();
    SALT.get_or_init(|| {
        let mut bytes = [0u8; 8];
        rand::thread_rng().fill_bytes(&mut bytes);
        hex::encode(bytes)
    })
}

/// Deterministic per-(session, host) SOCKS5 credentials so Tor assigns each
/// target host its own isolated circuit via `IsolateSOCKSAuth`.
pub fn circuit_isolation_credentials(host: &str) -> (String, String) {
    let username = format!("jane-{}", session_salt());
    let digest = Sha256::digest(host.to_ascii_lowercase().as_bytes());
    let password = hex::encode(&digest[..8]);
    (username, password)
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ProxySource {
    Daemon,
    Browser,
    Custom,
    None,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TorConnectionStatus {
    pub connected: bool,
    pub proxy_url: String,
    pub source: ProxySource,
    pub latency_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Normalizes a user-provided SOCKS proxy string to `socks5h://host:port` so
/// remote DNS (`ATYP = 0x03`) is ALWAYS enforced, even if the user typed
/// `socks5://127.0.0.1:9050` or `127.0.0.1:9050`.
pub fn normalize_socks5h_proxy(raw: &str) -> Result<(String, String, u16), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("SOCKS5 proxy address is empty".into());
    }
    let with_scheme = if trimmed.contains("://") {
        let (scheme, rest) = trimmed
            .split_once("://")
            .ok_or_else(|| format!("Invalid SOCKS proxy URL: {trimmed}"))?;
        if !matches!(
            scheme.to_ascii_lowercase().as_str(),
            "socks5" | "socks5h"
        ) {
            return Err(format!(
                "Tor proxy must use socks5:// or socks5h://, got '{scheme}://'"
            ));
        }
        format!("socks5h://{rest}")
    } else {
        format!("socks5h://{trimmed}")
    };

    let parsed = Url::parse(&with_scheme)
        .map_err(|e| format!("Invalid Tor SOCKS5 proxy '{trimmed}': {e}"))?;
    let host = parsed
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| format!("Tor SOCKS5 proxy '{trimmed}' has no host"))?
        .to_string();
    let port = parsed
        .port()
        .ok_or_else(|| format!("Tor SOCKS5 proxy '{trimmed}' must specify a port (e.g. 9050)"))?;
    if !is_local_proxy_host(&host) {
        return Err(format!(
            "Tor SOCKS5 proxy '{trimmed}' must be on this machine or your local network \
             (localhost, 127.0.0.1, 10.x, 172.16-31.x, 192.168.x): SOCKS is unencrypted, so a proxy \
             across the internet would see every address and page in the clear."
        ));
    }
    let normalized = format!("socks5h://{host}:{port}");
    Ok((normalized, host, port))
}

/// Whether a SOCKS proxy host is local: `localhost`, a loopback address, or a
/// private-network one. A hostname other than `localhost` is refused too: it
/// would be resolved by the system resolver, which can point it anywhere.
fn is_local_proxy_host(host: &str) -> bool {
    let h = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if h == "localhost" {
        return true;
    }
    match h.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => v4.is_loopback() || v4.is_private(),
        Ok(IpAddr::V6(v6)) => {
            v6.is_loopback()
                || (v6.segments()[0] & 0xfe00) == 0xfc00
                || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback() || v4.is_private())
        }
        Err(_) => false,
    }
}

/// Fast SOCKS5 greeting handshake (`VER=5, NMETHODS=2, [NO_AUTH, USER_PASS]`) to
/// verify a real SOCKS5 proxy is listening on `host:port`.
async fn probe_socks5_port(host: &str, port: u16) -> Result<u64, String> {
    let start = Instant::now();
    let addr = format!("{host}:{port}");
    let mut stream = tokio::time::timeout(
        Duration::from_millis(PROBE_TIMEOUT_MS),
        tokio::net::TcpStream::connect(&addr),
    )
    .await
    .map_err(|_| format!("Timed out connecting to {addr}"))?
    .map_err(|e| format!("Could not connect to {addr}: {e}"))?;

    // Offer NO AUTH (0x00) and USERNAME/PASSWORD (0x02)
    tokio::time::timeout(
        Duration::from_millis(PROBE_TIMEOUT_MS),
        stream.write_all(&[0x05, 0x02, 0x00, 0x02]),
    )
    .await
    .map_err(|_| format!("Timed out writing SOCKS5 greeting to {addr}"))?
    .map_err(|e| format!("SOCKS5 greeting write failed on {addr}: {e}"))?;

    let mut reply = [0u8; 2];
    tokio::time::timeout(
        Duration::from_millis(PROBE_TIMEOUT_MS),
        stream.read_exact(&mut reply),
    )
    .await
    .map_err(|_| format!("Timed out reading SOCKS5 greeting reply from {addr}"))?
    .map_err(|e| format!("SOCKS5 greeting read failed on {addr}: {e}"))?;

    if reply[0] != 0x05 || reply[1] == 0xFF {
        return Err(format!(
            "Service on {addr} did not accept SOCKS5 handshake (reply: {:02x} {:02x})",
            reply[0], reply[1]
        ));
    }
    Ok(start.elapsed().as_millis() as u64)
}

/// The reply Tor's SOCKS port gives a plain HTTP request. Any SOCKS proxy
/// answers the greeting; only Tor answers this, so a different proxy that
/// happens to sit on 9050 (an SSH tunnel, a VPN client) is never used as if it
/// were Tor: through it, clearweb pages would see that proxy's exit, and
/// anything it logs would tie the traffic to the user. It is no defence against
/// a local program that imitates the answer on purpose.
const TOR_HTTP_REPLY: &str = "Tor is not an HTTP Proxy";

/// Confirms the SOCKS port at `host:port` is Tor's, by the answer above.
async fn verify_is_tor(host: &str, port: u16) -> Result<(), String> {
    let addr = format!("{host}:{port}");
    let check = async {
        let mut stream = tokio::net::TcpStream::connect(&addr)
            .await
            .map_err(|e| format!("Could not connect to {addr}: {e}"))?;
        stream
            .write_all(b"GET / HTTP/1.0\r\n\r\n")
            .await
            .map_err(|e| format!("Could not write to {addr}: {e}"))?;
        let mut buf = Vec::with_capacity(1024);
        let mut chunk = [0u8; 512];
        while buf.len() < 4096 {
            match stream.read(&mut chunk).await {
                Ok(0) => break,
                Ok(n) => {
                    buf.extend_from_slice(&chunk[..n]);
                    if String::from_utf8_lossy(&buf).contains(TOR_HTTP_REPLY) {
                        return Ok(());
                    }
                }
                Err(_) => break,
            }
        }
        Err(format!(
            "The SOCKS proxy on {addr} is not Tor (it did not answer as Tor does). Refusing to use it."
        ))
    };
    tokio::time::timeout(Duration::from_millis(PROBE_TIMEOUT_MS * 3), check)
        .await
        .map_err(|_| format!("Timed out checking that {addr} is Tor"))?
}

/// A SOCKS5 proxy that answers and is Tor, with its greeting latency.
async fn probe_tor(host: &str, port: u16) -> Result<u64, String> {
    let latency = probe_socks5_port(host, port).await?;
    verify_is_tor(host, port).await?;
    Ok(latency)
}

/// Resolve the active Tor SOCKS5h proxy (user custom or auto-probe 9050 -> 9150).
/// Fails closed if no Tor SOCKS5 proxy answers, or the one that answers is not Tor.
pub async fn resolve_socks5h_proxy(
    custom_proxy: Option<&str>,
) -> Result<(String, ProxySource, u64), String> {
    if let Some(raw) = custom_proxy.map(str::trim).filter(|s| !s.is_empty()) {
        let (url, host, port) = normalize_socks5h_proxy(raw)?;
        let latency = probe_tor(&host, port).await.map_err(|e| {
            format!("Custom Tor SOCKS5 proxy {url} is unreachable ({e}). Refusing to connect directly.")
        })?;
        return Ok((url, ProxySource::Custom, latency));
    }

    let mut not_tor: Vec<String> = Vec::new();
    match probe_tor("127.0.0.1", DEFAULT_TOR_DAEMON_PORT).await {
        Ok(latency) => {
            return Ok((
                format!("socks5h://127.0.0.1:{DEFAULT_TOR_DAEMON_PORT}"),
                ProxySource::Daemon,
                latency,
            ))
        }
        Err(e) if e.contains("is not Tor") => not_tor.push(e),
        Err(_) => {}
    }
    match probe_tor("127.0.0.1", DEFAULT_TOR_BROWSER_PORT).await {
        Ok(latency) => {
            return Ok((
                format!("socks5h://127.0.0.1:{DEFAULT_TOR_BROWSER_PORT}"),
                ProxySource::Browser,
                latency,
            ))
        }
        Err(e) if e.contains("is not Tor") => not_tor.push(e),
        Err(_) => {}
    }
    if !not_tor.is_empty() {
        return Err(not_tor.join(" "));
    }

    Err(format!(
        "Tor SOCKS5 proxy is not running on 127.0.0.1:{DEFAULT_TOR_DAEMON_PORT} or 127.0.0.1:{DEFAULT_TOR_BROWSER_PORT}. \
         Start Tor in Settings -> Tor / Deep Web or Engines (refusing direct connection)."
    ))
}

/// Check Tor SOCKS5h connectivity for the Settings UI test button.
pub async fn check_connection(custom_proxy: Option<&str>) -> TorConnectionStatus {
    match resolve_socks5h_proxy(custom_proxy).await {
        Ok((proxy_url, source, latency_ms)) => TorConnectionStatus {
            connected: true,
            proxy_url,
            source,
            latency_ms,
            message: None,
        },
        Err(message) => TorConnectionStatus {
            connected: false,
            proxy_url: custom_proxy
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_default(),
            source: ProxySource::None,
            latency_ms: 0,
            message: Some(message),
        },
    }
}

/// Public IP check (identical to websearch's SSRF guard).
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            !(v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                || v4.is_documentation()
                || o[0] == 0
                || (o[0] == 100 && (o[1] & 0xc0) == 64))
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public_ip(IpAddr::V4(v4));
            }
            let s = v6.segments();
            let embedded = |hi: u16, lo: u16| {
                Ipv4Addr::new((hi >> 8) as u8, hi as u8, (lo >> 8) as u8, lo as u8)
            };
            if s[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
                return is_public_ip(IpAddr::V4(embedded(s[6], s[7])));
            }
            if s[0] == 0x2002 {
                return is_public_ip(IpAddr::V4(embedded(s[1], s[2])));
            }
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (s[0] & 0xfe00) == 0xfc00
                || (s[0] & 0xffc0) == 0xfe80
                || (s[0] & 0xffc0) == 0xfec0)
        }
    }
}

/// Validates a target URL for Tor fetch/redirect.
/// Enforces:
/// - `http://` or `https://` only, no userinfo
/// - Never localhost, `.local`, `.internal`, private/loopback/link-local/CGNAT IPs
/// - Valid 56-char base32 v3 `.onion` (rejects deprecated 16-char v2 `.onion`)
/// - Clearweb hosts rejected unless `allow_clearweb` is true (user-only setting)
pub fn vet_tor_target(url: &Url, allow_clearweb: bool) -> Result<String, String> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!(
            "Refusing non-http(s) URL over Tor: '{}'",
            url.scheme()
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Refusing URL containing embedded credentials".into());
    }
    let host_raw = url
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| format!("URL has no host: {url}"))?;
    let host = host_raw.trim_end_matches('.').to_ascii_lowercase();

    // Hard SSRF blocklist for local/private hostnames.
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host.ends_with(".home.arpa")
    {
        return Err(format!(
            "Refusing local/private target '{host}' (SSRF protection)"
        ));
    }

    // Hard SSRF blocklist for IP literals.
    let literal = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = literal.parse::<IpAddr>() {
        if !is_public_ip(ip) {
            return Err(format!(
                "Refusing local or private IP target '{ip}' (SSRF protection)"
            ));
        }
        if !allow_clearweb {
            return Err(
                "Refusing clearweb IP address in Onion-only mode (enable 'Allow Clearweb over Tor' in Settings to fetch non-.onion targets over Tor)."
                    .into(),
            );
        }
        return Ok(host);
    }

    if let Some(prefix) = host.strip_suffix(".onion") {
        // Rightmost label before `.onion` is the onion address; subdomains are valid.
        let addr_label = prefix.rsplit('.').next().unwrap_or("");
        let is_base32 = |s: &str| {
            s.bytes()
                .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
        };
        if addr_label.len() == 16 && is_base32(addr_label) {
            return Err(
                "v2 .onion addresses (16 characters) are deprecated and no longer supported by the Tor network."
                    .into(),
            );
        }
        if addr_label.len() != 56 || !is_base32(addr_label) {
            return Err(format!(
                "Invalid v3 .onion address '{host}': expected a 56-character base32 onion hostname."
            ));
        }
        return Ok(host);
    }

    if !allow_clearweb {
        return Err(format!(
            "Refusing clearweb host '{host}' in Onion-only mode (enable 'Allow Clearweb over Tor' in Settings to fetch non-.onion URLs over Tor)."
        ));
    }

    Ok(host)
}

/// Build an isolated, stateless, no-env-proxy reqwest client pinned to a
/// `socks5h://` proxy with per-host `IsolateSOCKSAuth` credentials.
pub fn build_tor_client(socks5h_url: &str, target_host: &str, timeout_secs: u64) -> Result<reqwest::Client, String> {
    let (user, pass) = circuit_isolation_credentials(target_host);
    let proxy = reqwest::Proxy::all(socks5h_url)
        .map_err(|e| format!("Invalid Tor SOCKS5h proxy '{socks5h_url}': {e}"))?
        .basic_auth(&user, &pass);

    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, HeaderValue::from_static(TOR_USER_AGENT));
    headers.insert(
        ACCEPT,
        HeaderValue::from_static("text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8"),
    );
    headers.insert(ACCEPT_LANGUAGE, HeaderValue::from_static("en-US,en;q=0.5"));
    headers.insert(ACCEPT_ENCODING, HeaderValue::from_static("gzip, deflate"));

    // CRITICAL: `.no_proxy()` MUST come BEFORE `.proxy(proxy)`.
    // Calling `.no_proxy()` clears system/env proxies (`HTTP_PROXY`, `ALL_PROXY`,
    // etc.); adding `.proxy(proxy)` afterwards ensures ONLY Tor SOCKS5h is used.
    reqwest::Client::builder()
        .no_proxy()
        .proxy(proxy)
        .default_headers(headers)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| format!("Failed to build Tor HTTP client: {e}"))
}

/// A media type or encoding a server sent, fit to name in an error. Errors
/// reach the model outside the untrusted-data envelope, so nothing a server
/// writes may appear in one as prose: a value that is not shaped like
/// `application/pdf` or `br` is only called unrecognized.
fn quotable(value: &str) -> &str {
    let token = value.split(';').next().unwrap_or("").trim();
    let word = |s: &str, max: usize| {
        !s.is_empty() && s.len() <= max && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'-'))
    };
    let known = match token.split_once('/') {
        Some((kind, sub)) => {
            matches!(
                kind.to_ascii_lowercase().as_str(),
                "application" | "audio" | "font" | "image" | "model" | "multipart" | "video"
            ) && word(sub, 24)
        }
        None => word(token, 8),
    };
    if known {
        token
    } else {
        "unrecognized"
    }
}

fn is_disallowed_content_type(ct: &str) -> bool {
    let mime = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if mime.is_empty() {
        return false;
    }
    if mime.starts_with("text/") {
        return false;
    }
    if matches!(
        mime.as_str(),
        "application/xhtml+xml"
            | "application/xml"
            | "application/json"
            | "application/ld+json"
            | "application/rss+xml"
            | "application/atom+xml"
            | "application/javascript"
            | "application/x-javascript"
            | "application/x-www-form-urlencoded"
    ) {
        return false;
    }
    true
}

fn looks_like_binary(bytes: &[u8]) -> bool {
    let sample = &bytes[..bytes.len().min(512)];
    if sample.is_empty() {
        return false;
    }
    const MAGICS: &[&[u8]] = &[
        b"\x89PNG\r\n\x1a\n",
        b"%PDF-",
        b"PK\x03\x04",
        b"\x7FELF",
        b"MZ",
        b"GIF87a",
        b"GIF89a",
        b"\xFF\xD8\xFF",
        b"Rar!\x1a\x07",
        b"\x1F\x8B",
    ];
    if MAGICS.iter().any(|m| sample.starts_with(m)) {
        return true;
    }
    let nul_count = sample.iter().filter(|&&b| b == 0).count();
    nul_count * 20 > sample.len() // >5% NUL bytes
}

fn decode_bounded(
    raw: &[u8],
    content_encoding: &str,
    max_decoded: usize,
) -> Result<(Vec<u8>, bool), String> {
    let enc = content_encoding
        .split(',')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if enc.is_empty() || enc == "identity" {
        return Ok((raw.to_vec(), false));
    }
    let limit = (max_decoded + 1) as u64;
    let mut out = Vec::new();
    match enc.as_str() {
        "gzip" | "x-gzip" => {
            let mut dec = GzDecoder::new(raw).take(limit);
            dec.read_to_end(&mut out)
                .map_err(|e| format!("Failed to decompress gzip response: {e}"))?;
        }
        "deflate" => {
            let mut dec = ZlibDecoder::new(raw).take(limit);
            if dec.read_to_end(&mut out).is_err() {
                out.clear();
                let mut raw_dec = DeflateDecoder::new(raw).take(limit);
                raw_dec
                    .read_to_end(&mut out)
                    .map_err(|e| format!("Failed to decompress deflate response: {e}"))?;
            }
        }
        other => {
            return Err(format!("Unsupported Content-Encoding '{}'", quotable(other)));
        }
    }
    if out.len() > max_decoded {
        // High expansion ratio (>20x) hitting the 2 MiB ceiling -> decompression bomb.
        if !raw.is_empty() && out.len() / raw.len() >= 20 {
            return Err(
                "Refused response: suspected decompression bomb (expanded past the size limit)."
                    .into(),
            );
        }
        out.truncate(max_decoded);
        return Ok((out, true));
    }
    Ok((out, false))
}

#[derive(Debug, Clone)]
pub struct RawTorResponse {
    pub final_url: String,
    pub status: u16,
    pub content_type: String,
    pub body_text: String,
    pub truncated: bool,
}

/// Byte caps for one response: raw bytes off the wire, and after decoding.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub wire: usize,
    pub decoded: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            wire: MAX_WIRE_BYTES,
            decoded: MAX_DECODED_BYTES,
        }
    }
}

/// Perform a GET request strictly over Tor SOCKS5h with per-host circuit
/// isolation, manual per-hop redirect vetting (SSRF, onion-only, and the
/// abuse blocklist when one is given, all before connecting), streaming
/// wire+decompressed byte caps, and binary payload rejection.
pub async fn tor_get(
    url: &str,
    socks5h_url: &str,
    allow_clearweb: bool,
    timeout_secs: u64,
    blocklist: Option<&Blocklist>,
) -> Result<RawTorResponse, String> {
    tor_get_limited(url, socks5h_url, allow_clearweb, timeout_secs, blocklist, Limits::default()).await
}

/// [`tor_get`] with caller-chosen byte caps.
pub async fn tor_get_limited(
    url: &str,
    socks5h_url: &str,
    allow_clearweb: bool,
    timeout_secs: u64,
    blocklist: Option<&Blocklist>,
    limits: Limits,
) -> Result<RawTorResponse, String> {
    let mut current = Url::parse(url).map_err(|e| format!("Invalid URL '{url}': {e}"))?;
    let mut hops = 0usize;

    let (resp, final_url) = loop {
        let host = vet_tor_target(&current, allow_clearweb)?;
        vet_outgoing_url(&current)?;
        if blocklist.is_some_and(|b| b.is_blocked_host(&host)) {
            return Err(BLOCKED_MESSAGE.into());
        }

        let client = build_tor_client(socks5h_url, &host, timeout_secs)?;
        let resp = client
            .get(current.clone())
            .send()
            .await
            // Never the URL: it holds the search query, and this text is logged.
            .map_err(|e| format!("Tor request to {host} failed: {}", e.without_url()))?;

        if !resp.status().is_redirection() {
            break (resp, current);
        }
        hops += 1;
        if hops > MAX_REDIRECTS {
            return Err(format!("Too many redirects (>{MAX_REDIRECTS})"));
        }
        let location = resp
            .headers()
            .get(LOCATION)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| format!("Redirect without Location header from {host}"))?;
        current = current
            .join(location)
            .map_err(|e| format!("Invalid redirect Location from {host}: {e}"))?;
    };

    // Named in errors by host alone: after a redirect the path is the
    // server's text.
    let final_host = final_url.host_str().unwrap_or("the server").to_string();
    let status = resp.status().as_u16();
    let content_type = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let content_encoding = resp
        .headers()
        .get(CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    if is_disallowed_content_type(&content_type) {
        return Err(format!(
            "Refusing binary or unsupported Content-Type '{}' from {final_host}",
            quotable(&content_type)
        ));
    }

    // Stream raw wire bytes with a hard wire cap.
    let mut wire = Vec::new();
    let mut wire_truncated = false;
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("Error reading Tor response stream: {}", e.without_url()))?;
        let remaining = limits.wire.saturating_sub(wire.len());
        if chunk.len() > remaining {
            wire.extend_from_slice(&chunk[..remaining]);
            wire_truncated = true;
            break;
        }
        wire.extend_from_slice(&chunk);
    }

    let (decoded, decode_truncated) = if wire_truncated && !content_encoding.is_empty() && content_encoding != "identity" {
        // Truncated compressed stream cannot be cleanly decompressed; check if bomb.
        match decode_bounded(&wire, &content_encoding, limits.decoded) {
            Ok((d, t)) => (d, t || wire_truncated),
            Err(e) if e.contains("decompression bomb") => return Err(e),
            Err(_) => {
                return Err(format!(
                    "Compressed response from {final_host} exceeded the wire limit"
                ));
            }
        }
    } else {
        decode_bounded(&wire, &content_encoding, limits.decoded)?
    };

    if looks_like_binary(&decoded) {
        return Err(format!(
            "Refusing binary payload detected in response body from {final_host}"
        ));
    }

    let body_text = String::from_utf8_lossy(&decoded).into_owned();
    Ok(RawTorResponse {
        final_url: final_url.to_string(),
        status,
        content_type,
        body_text,
        truncated: wire_truncated || decode_truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_socks5_to_socks5h_for_remote_dns() {
        assert_eq!(
            normalize_socks5h_proxy("127.0.0.1:9050").unwrap().0,
            "socks5h://127.0.0.1:9050"
        );
        assert_eq!(
            normalize_socks5h_proxy("socks5://127.0.0.1:9150").unwrap().0,
            "socks5h://127.0.0.1:9150"
        );
        assert_eq!(
            normalize_socks5h_proxy("socks5h://127.0.0.1:9050").unwrap().0,
            "socks5h://127.0.0.1:9050"
        );
        assert!(normalize_socks5h_proxy("http://127.0.0.1:8080").is_err());
        assert!(normalize_socks5h_proxy("127.0.0.1").is_err());
    }

    #[test]
    fn vets_v3_onion_rejects_v2_and_blocks_ssrf() {
        let valid_v3 =
            "http://juhanurmihxlp77nkq76byazcldy2hlmovfu2epvl5ankdibsot4csyd.onion/search";
        assert!(vet_tor_target(&Url::parse(valid_v3).unwrap(), false).is_ok());
        assert!(vet_tor_target(&Url::parse(valid_v3).unwrap(), true).is_ok());

        // Deprecated 16-char v2 onion
        let v2 = "http://facebookcorewwwi.onion/";
        let err = vet_tor_target(&Url::parse(v2).unwrap(), true).unwrap_err();
        assert!(err.contains("v2 .onion"), "{err}");

        // Clearweb refused in onion-only mode, allowed when allow_clearweb=true
        let clear = Url::parse("https://example.com/test").unwrap();
        assert!(vet_tor_target(&clear, false).is_err());
        assert!(vet_tor_target(&clear, true).is_ok());

        // SSRF targets ALWAYS refused even with allow_clearweb=true
        for bad in [
            "http://127.0.0.1:1337/v1/models",
            "http://localhost:9050/",
            "http://foo.localhost/",
            "http://192.168.1.1/",
            "http://10.0.0.1/",
            "http://169.254.169.254/latest/meta-data/",
            "http://[::1]:1337/",
            "http://[::ffff:127.0.0.1]/",
            "http://[64:ff9b::7f00:1]/",
            "http://[2002:c0a8:101::1]/",
            "http://0.0.0.0:1337/",
            "file:///etc/passwd",
            "ftp://example.com/",
            "http://user:pass@juhanurmihxlp77nkq76byazcldy2hlmovfu2epvl5ankdibsot4csyd.onion/",
        ] {
            let u = Url::parse(bad).unwrap();
            assert!(
                vet_tor_target(&u, true).is_err(),
                "{bad} must be refused even when allow_clearweb=true"
            );
        }
    }

    #[test]
    fn circuit_isolation_credentials_differ_per_host() {
        let (u1, p1) = circuit_isolation_credentials("a.onion");
        let (u2, p2) = circuit_isolation_credentials("b.onion");
        assert_eq!(u1, u2);
        assert_ne!(p1, p2);
    }

    #[test]
    fn gzip_bomb_is_rejected_within_memory_cap() {
        use flate2::write::GzEncoder;
        use flate2::Compression;
        use std::io::Write;
        let mut enc = GzEncoder::new(Vec::new(), Compression::best());
        // 10 MiB of zeroes compresses to ~10 KiB.
        let chunk = vec![b'A'; 1024 * 1024];
        for _ in 0..10 {
            enc.write_all(&chunk).unwrap();
        }
        let compressed = enc.finish().unwrap();
        assert!(compressed.len() < 32 * 1024);
        let err = decode_bounded(&compressed, "gzip", MAX_DECODED_BYTES).unwrap_err();
        assert!(err.contains("decompression bomb"), "got: {err}");
    }

    #[test]
    fn binary_payloads_are_detected() {
        assert!(looks_like_binary(b"\x7FELF\x02\x01\x01\x00"));
        assert!(looks_like_binary(b"%PDF-1.7\n"));
        assert!(looks_like_binary(b"\x89PNG\r\n\x1a\n"));
        assert!(!looks_like_binary(b"<html><body>Hello world</body></html>"));
    }
}
