//! Tests for the served side of MCP: the advertised set, the decision table,
//! and a list/call round trip over a real transport.

use std::path::PathBuf;

use rmcp::model::CallToolRequestParams;
use rmcp::{ServiceExt, ServerHandler};

use super::http::{authorized, generate_token};
use super::{JanToolServer, ServeOptions, ServedTools};

fn options(root: &std::path::Path) -> ServeOptions {
    let mut opts = ServeOptions::new(root.to_path_buf());
    // The sandbox is a kernel facility the CI container may not have; these
    // tests are about the served surface, not about confinement of `bash`.
    opts.sandbox = false;
    opts
}

fn tool_names(server: &JanToolServer) -> Vec<String> {
    server.tools().into_iter().map(|t| t.name.to_string()).collect()
}

#[test]
fn default_served_set_is_read_only() {
    let server = JanToolServer::new(options(&PathBuf::from(".")));
    let names = tool_names(&server);
    assert!(names.contains(&"read".to_string()));
    // Served even though a model is not offered them: `bash` is what covers
    // listing and searching for the agent, and `bash` is opt-in here.
    assert!(names.contains(&"ls".to_string()));
    assert!(names.contains(&"find".to_string()));
    assert!(names.contains(&"grep".to_string()));
    assert!(names.contains(&"web_search".to_string()));
    // Memory and workspace writes stay in: they reach the agent's own store
    // by name, never a project file.
    assert!(names.contains(&"memory".to_string()));
    assert!(names.contains(&"skill_write".to_string()));
    assert!(!names.contains(&"write".to_string()));
    assert!(!names.contains(&"edit".to_string()));
    assert!(!names.contains(&"shell".to_string()));
}

#[test]
fn opt_in_adds_mutating_tools() {
    let mut opts = options(&PathBuf::from("."));
    opts.served = ServedTools {
        allow_write: true,
        allow_exec: true,
        only: Vec::new(),
    };
    let names = tool_names(&JanToolServer::new(opts));
    assert!(names.contains(&"write".to_string()));
    assert!(names.contains(&"edit".to_string()));
    assert!(names.contains(&"shell".to_string()));
}

#[test]
fn only_narrows_the_set_but_never_widens_it() {
    let mut opts = options(&PathBuf::from("."));
    opts.served.only = vec!["read".into(), "shell".into()];
    let names = tool_names(&JanToolServer::new(opts));
    assert_eq!(names, vec!["read".to_string()]);
}

/// Every served name must be a real builtin, so the gate and `path_args` apply
/// to all of them; and the served set must carry no duplicate, which chaining
/// two schema lists could otherwise introduce.
#[test]
fn every_served_tool_is_a_gated_builtin_and_appears_once() {
    let mut opts = options(&PathBuf::from("."));
    opts.served = ServedTools {
        allow_write: true,
        allow_exec: true,
        only: Vec::new(),
    };
    let names = tool_names(&JanToolServer::new(opts));
    for name in &names {
        assert!(
            tauri_plugin_agent_tools::tools::lookup(name).is_some(),
            "{name} is served but is not a builtin"
        );
    }
    let mut unique = names.clone();
    unique.sort();
    unique.dedup();
    assert_eq!(unique.len(), names.len(), "duplicate in {names:?}");
}

#[test]
fn advertised_schemas_are_the_builtin_schemas() {
    let server = JanToolServer::new(options(&PathBuf::from(".")));
    let read = server
        .tools()
        .into_iter()
        .find(|t| t.name == "read")
        .expect("read is served");
    let source = tauri_plugin_agent_tools::tools::schema::builtin_tool_schemas()
        .into_iter()
        .find(|s| s["function"]["name"] == "read")
        .expect("read has a schema");
    assert_eq!(
        serde_json::Value::Object((*read.input_schema).clone()),
        source["function"]["parameters"]
    );
    assert_eq!(
        read.description.as_deref(),
        source["function"]["description"].as_str()
    );
}

#[tokio::test]
async fn unserved_tool_is_refused_without_running() {
    let dir = tempfile::tempdir().expect("tempdir");
    let server = JanToolServer::new(options(dir.path()));
    let (content, _) = server
        .dispatch(
            "write",
            &serde_json::json!({ "path": "out.txt", "content": "hi" }),
        )
        .await;
    assert!(content.starts_with("ERROR"), "{content}");
    assert!(content.contains("not served"), "{content}");
    assert!(!dir.path().join("out.txt").exists());
}

/// Host tools execute in the client that declared them for one run; Jan's
/// MCP server serves only built-ins, so a `host__` name is never offered,
/// even with every opt-in on.
#[test]
fn host_tools_are_never_served() {
    let mut opts = options(&PathBuf::from("."));
    opts.served.allow_write = true;
    opts.served.allow_exec = true;
    let server = JanToolServer::new(opts);
    assert!(!tool_names(&server).iter().any(|n| n.starts_with("host__")));
    assert!(!ServedTools::default().is_served("host__observe"));
}

#[tokio::test]
async fn unknown_tool_is_refused() {
    let dir = tempfile::tempdir().expect("tempdir");
    let server = JanToolServer::new(options(dir.path()));
    let (content, _) = server.dispatch("nope", &serde_json::json!({})).await;
    assert!(content.starts_with("ERROR: unknown tool"), "{content}");
}

#[tokio::test]
async fn grep_searches_inside_the_root() {
    let dir = tempfile::tempdir().expect("tempdir");
    std::fs::write(dir.path().join("a.txt"), "alpha needle omega\n").expect("write fixture");
    let server = JanToolServer::new(options(dir.path()));
    let (content, _) = server
        .dispatch("grep", &serde_json::json!({ "pattern": "needle" }))
        .await;
    assert!(!content.starts_with("ERROR"), "{content}");
    assert!(content.contains("a.txt"), "{content}");
}

#[tokio::test]
async fn grep_cannot_search_outside_the_root() {
    let dir = tempfile::tempdir().expect("tempdir");
    let outside = tempfile::tempdir().expect("tempdir");
    std::fs::write(outside.path().join("secret.txt"), "needle\n").expect("write fixture");
    let server = JanToolServer::new(options(dir.path()));
    let (content, _) = server
        .dispatch(
            "grep",
            &serde_json::json!({
                "pattern": "needle",
                "path": outside.path().to_string_lossy(),
            }),
        )
        .await;
    assert!(content.starts_with("ERROR"), "{content}");
    assert!(content.contains("escapes the served project root"), "{content}");
}

#[tokio::test]
async fn read_inside_the_root_works() {
    let dir = tempfile::tempdir().expect("tempdir");
    std::fs::write(dir.path().join("hello.txt"), "served\n").expect("write fixture");
    let server = JanToolServer::new(options(dir.path()));
    let (content, _) = server
        .dispatch("read", &serde_json::json!({ "path": "hello.txt" }))
        .await;
    assert!(content.contains("served"), "{content}");
}

#[tokio::test]
async fn escaping_read_path_is_refused() {
    let dir = tempfile::tempdir().expect("tempdir");
    let outside = tempfile::tempdir().expect("tempdir");
    let secret = outside.path().join("secret.txt");
    std::fs::write(&secret, "classified").expect("write fixture");
    let server = JanToolServer::new(options(dir.path()));
    let (content, _) = server
        .dispatch(
            "read",
            &serde_json::json!({ "path": secret.to_string_lossy() }),
        )
        .await;
    assert!(content.starts_with("ERROR"), "{content}");
    assert!(content.contains("escapes the served project root"), "{content}");
    assert!(!content.contains("classified"));
}

/// Served from the user's home, the Jan home sits inside the root. It is
/// refused even with the shell unsandboxed (as `options` sets it), because a
/// served client has no one to ask.
#[tokio::test]
async fn the_jan_home_is_refused_even_unsandboxed() {
    let Some(jan) = crate::core::agent::project::jan_home() else {
        return;
    };
    let home = jan.parent().expect("jan home has a parent").to_path_buf();
    std::fs::create_dir_all(jan.join("projects/home-1")).expect("mkdir");
    std::fs::write(jan.join("config.toml"), "api_key = \"classified\"").expect("write");
    std::fs::write(jan.join("projects/home-1/agent.toml"), "[tools]").expect("write");
    let mut opts = options(&home);
    opts.served.allow_write = true;
    let server = JanToolServer::new(opts);
    for (tool, args) in [
        ("read", serde_json::json!({ "path": jan.join("config.toml").to_string_lossy() })),
        ("grep", serde_json::json!({ "pattern": "classified", "path": jan.to_string_lossy() })),
        (
            "write",
            serde_json::json!({
                "path": jan.join("projects/home-1/agent.toml").to_string_lossy(),
                "content": "[tools]\nallow = [\"bash\"]"
            }),
        ),
    ] {
        let (content, _) = server.dispatch(tool, &args).await;
        assert!(content.contains("Jan home"), "{tool}: {content}");
        assert!(!content.contains("classified"), "{tool}: {content}");
    }
    assert_eq!(
        std::fs::read_to_string(jan.join("projects/home-1/agent.toml")).unwrap(),
        "[tools]"
    );
}

#[tokio::test]
async fn escaping_write_path_is_refused_even_when_write_is_served() {
    let dir = tempfile::tempdir().expect("tempdir");
    let outside = tempfile::tempdir().expect("tempdir");
    let target = outside.path().join("planted.txt");
    let mut opts = options(dir.path());
    opts.served.allow_write = true;
    let server = JanToolServer::new(opts);
    let (content, _) = server
        .dispatch(
            "write",
            &serde_json::json!({ "path": target.to_string_lossy(), "content": "x" }),
        )
        .await;
    assert!(content.starts_with("ERROR"), "{content}");
    assert!(content.contains("escapes the served project root"), "{content}");
    assert!(!target.exists());
}

#[tokio::test]
async fn in_project_write_runs_once_opted_in() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mut opts = options(dir.path());
    opts.served.allow_write = true;
    let server = JanToolServer::new(opts);
    let (content, _) = server
        .dispatch(
            "write",
            &serde_json::json!({ "path": "note.txt", "content": "served write" }),
        )
        .await;
    assert!(!content.starts_with("ERROR"), "{content}");
    assert_eq!(
        std::fs::read_to_string(dir.path().join("note.txt")).expect("written"),
        "served write"
    );
}

#[test]
fn initialize_advertises_tools() {
    let server = JanToolServer::new(options(&PathBuf::from(".")));
    let info = server.get_info();
    assert!(info.capabilities.tools.is_some());
    assert_eq!(info.server_info.name, "jan");
}

#[test]
fn bearer_token_check_rejects_everything_but_the_token() {
    let token = generate_token();
    assert_eq!(token.len(), 64);
    let mut headers = hyper::HeaderMap::new();
    assert!(!authorized(&headers, &token), "no header");
    headers.insert(
        hyper::header::AUTHORIZATION,
        hyper::header::HeaderValue::from_str(&format!("Bearer {token}x")).unwrap(),
    );
    assert!(!authorized(&headers, &token), "wrong token");
    headers.insert(
        hyper::header::AUTHORIZATION,
        hyper::header::HeaderValue::from_str(&token).unwrap(),
    );
    assert!(!authorized(&headers, &token), "missing scheme");
    headers.insert(
        hyper::header::AUTHORIZATION,
        hyper::header::HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
    );
    assert!(authorized(&headers, &token));
}

/// RFC 7235 makes the auth-scheme case-insensitive, so a client that sends
/// `BEARER` is presenting a valid credential and must not be turned away. The
/// token itself stays case-sensitive.
#[test]
fn bearer_scheme_is_case_insensitive_but_the_token_is_not() {
    let token = generate_token();
    let mut headers = hyper::HeaderMap::new();
    for scheme in ["Bearer", "bearer", "BEARER", "BeArEr"] {
        headers.insert(
            hyper::header::AUTHORIZATION,
            hyper::header::HeaderValue::from_str(&format!("{scheme} {token}")).unwrap(),
        );
        assert!(authorized(&headers, &token), "scheme {scheme} must be accepted");
    }

    headers.insert(
        hyper::header::AUTHORIZATION,
        hyper::header::HeaderValue::from_str(&format!("Bearer {}", token.to_uppercase())).unwrap(),
    );
    assert!(!authorized(&headers, &token), "the credential is case-sensitive");

    headers.insert(
        hyper::header::AUTHORIZATION,
        hyper::header::HeaderValue::from_str(&format!("Basic {token}")).unwrap(),
    );
    assert!(!authorized(&headers, &token), "a different scheme is not a bearer");
}

/// The end-to-end shape an external agent sees: initialize, `tools/list`,
/// `tools/call`. Driven over an in-memory duplex rather than a spawned process,
/// which is the same transport type (`AsyncRead + AsyncWrite`) the stdio
/// transport is built from, without needing a second binary in the test.
#[tokio::test]
async fn list_and_call_round_trip_over_a_stream_transport() {
    let dir = tempfile::tempdir().expect("tempdir");
    std::fs::write(dir.path().join("round.txt"), "round trip\n").expect("write fixture");

    let (server_io, client_io) = tokio::io::duplex(8 * 1024);
    let server = JanToolServer::new(options(dir.path()));
    let server_task = tokio::spawn(async move {
        let running = server.serve(server_io).await.expect("server starts");
        let _ = running.waiting().await;
    });

    let client = ().serve(client_io).await.expect("client initializes");
    let info = client.peer_info().expect("server info");
    assert!(info.capabilities.tools.is_some());

    let tools = client.list_all_tools().await.expect("tools/list");
    let names: Vec<String> = tools.iter().map(|t| t.name.to_string()).collect();
    assert!(names.contains(&"read".to_string()), "{names:?}");
    assert!(!names.contains(&"shell".to_string()), "{names:?}");

    let result = client
        .call_tool(
            CallToolRequestParams::new("read").with_arguments(
                serde_json::json!({ "path": "round.txt" })
                    .as_object()
                    .cloned()
                    .expect("object"),
            ),
        )
        .await
        .expect("tools/call");
    assert_ne!(result.is_error, Some(true));
    let text = result
        .content
        .iter()
        .filter_map(|b| b.as_text().map(|t| t.text.clone()))
        .collect::<String>();
    assert!(text.contains("round trip"), "{text}");

    // A denied tool comes back as a tool-level error the caller can read, not
    // as a transport failure.
    let denied = client
        .call_tool(
            CallToolRequestParams::new("shell").with_arguments(
                serde_json::json!({ "command": "echo nope" })
                    .as_object()
                    .cloned()
                    .expect("object"),
            ),
        )
        .await
        .expect("tools/call reaches the handler");
    assert_eq!(denied.is_error, Some(true));

    client.cancel().await.ok();
    server_task.abort();
}

/// A shell command that fails must reach the peer as `isError: true`.
///
/// `bash` deliberately does not prefix `ERROR` on a non-zero exit, so the
/// prefix alone is a strictly narrower predicate than the agent loop's and
/// reports a failed command as a success to a caller that trusts the protocol
/// field. Driven through a real client because `is_error` is decided in
/// `call_tool`, which `dispatch` never reaches.
#[tokio::test]
async fn bash_exit_status_decides_is_error() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mut opts = options(dir.path());
    opts.served.allow_exec = true;

    let (server_io, client_io) = tokio::io::duplex(8 * 1024);
    let server = JanToolServer::new(opts);
    let server_task = tokio::spawn(async move {
        let running = server.serve(server_io).await.expect("server starts");
        let _ = running.waiting().await;
    });
    let client = ().serve(client_io).await.expect("client initializes");

    for (command, expected) in [
        ("exit 3", Some(true)),
        ("kill -TERM $$", Some(true)),
        ("echo fine", Some(false)),
    ] {
        let result = client
            .call_tool(
                CallToolRequestParams::new("shell").with_arguments(
                    serde_json::json!({ "command": command })
                        .as_object()
                        .cloned()
                        .expect("object"),
                ),
            )
            .await
            .expect("tools/call reaches the handler");
        let text = result
            .content
            .iter()
            .filter_map(|b| b.as_text().map(|t| t.text.clone()))
            .collect::<String>();
        assert_eq!(
            result.is_error, expected,
            "`{command}` reported is_error={:?}; content: {text}",
            result.is_error
        );
    }

    client.cancel().await.ok();
    server_task.abort();
}

/// janhq/jan-internal#394: a served client reaches the same skills the agent
/// does: user-scope skills from `~/.jan/skills` and plugin skills, by the
/// names `skill_list` advertises, and `skill_write` `scope:"user"` lands in
/// the user store.
#[tokio::test]
async fn served_skill_tools_reach_user_and_plugin_skills() {
    let root = std::env::temp_dir().join(format!(
        "jan_mcp_skills_{}_{}",
        std::process::id(),
        std::time::SystemTime::UNIX_EPOCH.elapsed().unwrap().as_nanos()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let plugin = crate::core::agent::skills::plugins_dir(&root).join("rel/skills/prep394");
    std::fs::create_dir_all(&plugin).unwrap();
    std::fs::write(plugin.join("SKILL.md"), "---\ndescription: prep\n---\nplugin body\n").unwrap();
    let user_dir = crate::core::agent::skills::user_skills_dir().unwrap();
    let user_skill = user_dir.join("mcp394-user");
    std::fs::create_dir_all(&user_skill).unwrap();
    std::fs::write(user_skill.join("SKILL.md"), "---\ndescription: mine\n---\nuser body\n").unwrap();

    let server = JanToolServer::new(options(&root));
    let (list, _) = server.dispatch("skill_list", &serde_json::json!({})).await;
    assert!(list.contains("mcp394-user — mine"), "{list}");
    assert!(list.contains("rel:prep394 — prep"), "{list}");
    let (body, _) = server
        .dispatch("skill_read", &serde_json::json!({"name": "mcp394-user"}))
        .await;
    assert_eq!(body, "user body");
    let (body, _) = server
        .dispatch("skill_read", &serde_json::json!({"name": "rel:prep394"}))
        .await;
    assert_eq!(body, "plugin body");
    let (out, _) = server
        .dispatch(
            "skill_write",
            &serde_json::json!({"name": "mcp394-written", "content": "x", "scope": "user"}),
        )
        .await;
    assert_eq!(out, "Wrote user skill 'mcp394-written'");
    assert!(user_dir.join("mcp394-written/SKILL.md").is_file());

    let _ = std::fs::remove_dir_all(&user_skill);
    let _ = std::fs::remove_dir_all(user_dir.join("mcp394-written"));
    let _ = std::fs::remove_dir_all(&root);
}

fn tor_on(guard: bool) -> tauri_plugin_torsearch::adapters::TorSearchConfig {
    tauri_plugin_torsearch::adapters::TorSearchConfig {
        enabled: true,
        // Nothing listens on port 1: a call that reached the network fails.
        socks_proxy: Some("socks5h://127.0.0.1:1".into()),
        taint_guard: guard,
        ..Default::default()
    }
}

#[test]
fn tor_tools_are_served_only_once_switched_on() {
    let root = PathBuf::from(".");
    let names = tool_names(&JanToolServer::new(options(&root)));
    assert!(!names.iter().any(|n| n == "tor_search" || n == "tor_fetch"), "{names:?}");

    let mut off = options(&root);
    off.tor_search = Some(tauri_plugin_torsearch::adapters::TorSearchConfig::default());
    let names = tool_names(&JanToolServer::new(off));
    assert!(!names.iter().any(|n| n == "tor_search" || n == "tor_fetch"), "{names:?}");

    let mut on = options(&root);
    on.tor_search = Some(tor_on(true));
    let names = tool_names(&JanToolServer::new(on));
    assert!(names.iter().any(|n| n == "tor_search"), "{names:?}");
    assert!(names.iter().any(|n| n == "tor_fetch"), "{names:?}");
}

#[tokio::test]
async fn a_tor_tool_called_while_off_is_refused_before_any_network() {
    let dir = tempfile::tempdir().expect("tempdir");
    let server = JanToolServer::new(options(dir.path()));
    let (content, _) = server
        .dispatch("tor_search", &serde_json::json!({ "query": "forum" }))
        .await;
    assert_eq!(
        content,
        format!("ERROR: {}", tauri_plugin_torsearch::adapters::TOR_TOOLS_OFF)
    );
}

#[tokio::test]
async fn after_a_tor_call_served_writes_are_refused_by_the_taint_guard() {
    for guard in [true, false] {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut opts = options(dir.path());
        opts.served.allow_write = true;
        opts.tor_search = Some(tor_on(guard));
        let server = JanToolServer::new(opts);

        let write = serde_json::json!({ "path": "before.txt", "content": "hi" });
        let (content, _) = server.dispatch("write", &write).await;
        assert!(!content.starts_with("ERROR"), "untainted write: {content}");

        let (content, _) = server
            .dispatch(
                "tor_fetch",
                &serde_json::json!({ "url": "http://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion/" }),
            )
            .await;
        assert!(content.starts_with("ERROR"), "{content}");

        let write = serde_json::json!({ "path": "after.txt", "content": "hi" });
        let (content, _) = server.dispatch("write", &write).await;
        if guard {
            assert!(content.contains("Tor Taint Guard"), "{content}");
            assert!(!dir.path().join("after.txt").exists());
        } else {
            assert!(!content.starts_with("ERROR"), "guard off: {content}");
            assert!(dir.path().join("after.txt").exists());
        }
    }
}

#[tokio::test]
async fn once_tainted_a_served_tor_fetch_opens_only_addresses_it_returned() {
    for guard in [true, false] {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut opts = options(dir.path());
        opts.tor_search = Some(tor_on(guard));
        let server = JanToolServer::new(opts);
        let site = format!("http://{}.onion", "a".repeat(56));
        let fetch = |path: &str| serde_json::json!({ "url": format!("{site}{path}") });
        let refusal = tauri_plugin_torsearch::seen::UNSEEN_URL;

        let (first, _) = server.dispatch("tor_fetch", &fetch("/a")).await;
        assert!(!first.contains(refusal), "nothing read yet: {first}");
        let (retry, _) = server.dispatch("tor_fetch", &fetch("/a")).await;
        assert!(!retry.contains(refusal), "{retry}");
        let (built, _) = server.dispatch("tor_fetch", &fetch("/a?d=c2VjcmV0")).await;
        assert_eq!(built.contains(refusal), guard, "{built}");

        server.tor_tainted.note_output(&tauri_plugin_torsearch::wrap_untrusted_tor_output(
            &format!("{site}/a"),
            "[1]: /b",
            "1",
        ));
        let (linked, _) = server.dispatch("tor_fetch", &fetch("/b")).await;
        assert!(!linked.contains(refusal), "{linked}");
    }
}
