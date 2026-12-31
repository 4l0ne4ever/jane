//! Native, uncensored Tor / Deep Web tools compiled into the agent core.
//!
//! Implements `tor_search` and `tor_fetch` as first-class built-in tools
//! backed by `tauri_plugin_torsearch`. All traffic fails closed through a
//! local Tor SOCKS5h proxy with per-host circuit isolation, zero cookies,
//! bounded decompression, anti-exfiltration vetting, and per-call nonce
//! untrusted-data framing. No safety or proxy switch, the abuse blocklist
//! included, can be set by the model.

use serde_json::Value;
use tauri_plugin_torsearch::adapters::{
    execute_tor_fetch, execute_tor_search_wrapped, TorSearchConfig,
};

/// Execute the `tor_search` built-in. Returns the nonce-wrapped untrusted
/// output string; errors start with `"ERROR: "` to match the other handlers.
/// With no host config, or one that leaves Tor off, it refuses before any
/// network access: the tools are opt-in.
pub async fn tor_search(args: &Value, config: Option<&TorSearchConfig>) -> String {
    let Some(query) = args.get("query").and_then(|v| v.as_str()).map(str::trim) else {
        return "ERROR: tor_search requires a 'query' string argument.".to_string();
    };
    if query.is_empty() {
        return "ERROR: tor_search 'query' must not be empty.".to_string();
    }
    let count = args.get("count").and_then(|v| v.as_u64());
    let cfg = config.cloned().unwrap_or_default();
    match execute_tor_search_wrapped(query, count, &cfg).await {
        Ok(response) => response.content,
        Err(e) => format!("ERROR: {e}"),
    }
}

/// Execute the `tor_fetch` built-in. Returns the nonce-wrapped untrusted
/// readable content string; errors start with `"ERROR: "`.
pub async fn tor_fetch(args: &Value, config: Option<&TorSearchConfig>) -> String {
    let Some(url) = args.get("url").and_then(|v| v.as_str()).map(str::trim) else {
        return "ERROR: tor_fetch requires a 'url' string argument.".to_string();
    };
    if url.is_empty() {
        return "ERROR: tor_fetch 'url' must not be empty.".to_string();
    }
    let cfg = config.cloned().unwrap_or_default();
    match execute_tor_fetch(url, &cfg).await {
        Ok(page) => page.content,
        Err(e) => format!("ERROR: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tauri_plugin_torsearch::adapters::TOR_TOOLS_OFF;

    /// Switched on, pointed at a port nothing listens on: any call that got as
    /// far as the network would fail with "unreachable", never succeed.
    fn on() -> TorSearchConfig {
        TorSearchConfig {
            enabled: true,
            socks_proxy: Some("socks5h://127.0.0.1:1".into()),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn tor_tools_are_off_without_a_config_or_when_disabled() {
        let off = TorSearchConfig::default();
        for cfg in [None, Some(&off)] {
            let search = tor_search(&json!({"query": "forum"}), cfg).await;
            assert_eq!(search, format!("ERROR: {TOR_TOOLS_OFF}"));
            let fetch = tor_fetch(
                &json!({"url": "http://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion/"}),
                cfg,
            )
            .await;
            assert_eq!(fetch, format!("ERROR: {TOR_TOOLS_OFF}"));
        }
    }

    #[tokio::test]
    async fn tor_search_requires_query() {
        let cfg = on();
        assert!(tor_search(&json!({}), Some(&cfg)).await.starts_with("ERROR:"));
        assert!(tor_search(&json!({"query": "   "}), Some(&cfg)).await.starts_with("ERROR:"));
        assert!(tor_search(&json!({"query": 42}), Some(&cfg)).await.starts_with("ERROR:"));
    }

    #[tokio::test]
    async fn tor_fetch_requires_url_and_blocks_ssrf() {
        let cfg = on();
        assert!(tor_fetch(&json!({}), Some(&cfg)).await.starts_with("ERROR:"));
        let ssrf = tor_fetch(&json!({"url": "http://127.0.0.1:8080/"}), Some(&cfg)).await;
        assert!(ssrf.starts_with("ERROR:") && ssrf.contains("SSRF"), "got: {ssrf}");
    }

    #[tokio::test]
    async fn tor_search_blocks_secret_exfiltration() {
        let cfg = on();
        let out = tor_search(
            &json!({"query": "sk-ant-api03-secretvalue1234567890"}),
            Some(&cfg),
        )
        .await;
        assert!(out.starts_with("ERROR:") && out.contains("exfiltration"), "got: {out}");
    }

    #[tokio::test]
    async fn extra_model_arguments_change_nothing() {
        // A model cannot widen the policy: unknown keys are ignored, so a
        // clearweb URL stays refused in Onion-only mode whatever it adds.
        let cfg = on();
        let out = tor_fetch(
            &json!({
                "url": "https://example.com/",
                "allow_clearweb": true,
                "socks_proxy": "",
                "force_direct": true,
                "content_filter": false
            }),
            Some(&cfg),
        )
        .await;
        assert!(out.starts_with("ERROR:") && out.contains("Onion-only"), "got: {out}");
    }

    #[tokio::test]
    async fn tor_fetch_fails_closed_when_proxy_unreachable() {
        let cfg = on();
        let out = tor_fetch(
            &json!({"url": "http://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion/"}),
            Some(&cfg),
        )
        .await;
        assert!(out.starts_with("ERROR:"), "got: {out}");
        assert!(out.contains("unreachable") || out.contains("Refusing"), "got: {out}");
    }
}
