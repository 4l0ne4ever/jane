use serde::Serialize;

use crate::adapters::{
    execute_tor_fetch, execute_tor_search_wrapped, TorFetchedPage, TorSearchConfig, TorSearchResponse,
};
use crate::blocklist::{self, BlocklistConfig, BlocklistStatus};
use crate::transport::{check_connection, resolve_socks5h_proxy, TorConnectionStatus};

#[derive(Debug, Clone, Serialize, thiserror::Error)]
#[error("TorSearchError: {message}")]
pub struct TorSearchError {
    pub message: String,
}

impl From<String> for TorSearchError {
    fn from(message: String) -> Self {
        Self { message }
    }
}

/// The blocklist settings a desktop call carries. Unset means on: a caller
/// that forgets to pass the setting gets the protected behavior, not the open
/// one.
fn blocklist_config(enabled: Option<bool>, custom: Option<Vec<String>>) -> BlocklistConfig {
    BlocklistConfig {
        enabled: enabled.unwrap_or(true),
        custom: custom.unwrap_or_default(),
        list_path: None,
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn tor_search(
    query: String,
    count: Option<u64>,
    engine: Option<String>,
    socks_proxy: Option<String>,
    endpoint: Option<String>,
    allow_clearweb: Option<bool>,
    blocklist: Option<bool>,
    blocklist_custom: Option<Vec<String>>,
) -> Result<TorSearchResponse, TorSearchError> {
    // The desktop advertises and routes these tools only while its Tor setting
    // is on (`torToolRoute`), so a call that reaches here is a switched-on one.
    let config = TorSearchConfig {
        enabled: true,
        engine,
        socks_proxy,
        endpoint,
        allow_clearweb: allow_clearweb.unwrap_or(false),
        taint_guard: true,
        blocklist: blocklist_config(blocklist, blocklist_custom),
    };
    execute_tor_search_wrapped(&query, count, &config)
        .await
        .map_err(TorSearchError::from)
}

#[tauri::command]
pub async fn tor_fetch(
    url: String,
    socks_proxy: Option<String>,
    allow_clearweb: Option<bool>,
    blocklist: Option<bool>,
    blocklist_custom: Option<Vec<String>>,
) -> Result<TorFetchedPage, TorSearchError> {
    let config = TorSearchConfig {
        enabled: true,
        engine: None,
        socks_proxy,
        endpoint: None,
        allow_clearweb: allow_clearweb.unwrap_or(false),
        taint_guard: true,
        blocklist: blocklist_config(blocklist, blocklist_custom),
    };
    execute_tor_fetch(&url, &config)
        .await
        .map_err(TorSearchError::from)
}

#[tauri::command]
pub async fn tor_check_connection(
    socks_proxy: Option<String>,
) -> Result<TorConnectionStatus, TorSearchError> {
    Ok(check_connection(socks_proxy.as_deref()).await)
}

fn list_path() -> Result<std::path::PathBuf, TorSearchError> {
    blocklist::default_list_path()
        .ok_or_else(|| TorSearchError::from("No home directory to keep the abuse blocklist in.".to_string()))
}

/// The downloaded Ahmia list: whether it is there, how many entries, how old.
#[tauri::command]
pub async fn tor_blocklist_status() -> Result<BlocklistStatus, TorSearchError> {
    Ok(blocklist::status(&list_path()?))
}

/// Downloads Ahmia's list again, through Tor only.
#[tauri::command]
pub async fn tor_blocklist_update(
    socks_proxy: Option<String>,
) -> Result<BlocklistStatus, TorSearchError> {
    let path = list_path()?;
    let (socks5h_url, _, _) = resolve_socks5h_proxy(socks_proxy.as_deref()).await?;
    blocklist::update_list(&socks5h_url, &path).await?;
    Ok(blocklist::status(&path))
}

/// Validates one of the user's own entries before it is saved, and returns
/// the form it is matched by (`<address>.onion`, a domain, or `md5:<hex>`).
#[tauri::command]
pub fn tor_blocklist_check_entry(entry: String) -> Result<String, TorSearchError> {
    let trimmed = entry.trim();
    blocklist::parse_custom_entry(trimmed)?;
    if trimmed.len() == 32 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Ok(format!("md5:{}", trimmed.to_ascii_lowercase()));
    }
    blocklist::normalize_host(trimmed)
        .ok_or_else(|| TorSearchError::from(format!("'{trimmed}' is not a valid entry")))
}
