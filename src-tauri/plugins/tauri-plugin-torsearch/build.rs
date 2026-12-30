const COMMANDS: &[&str] = &[
    "tor_search",
    "tor_fetch",
    "tor_check_connection",
    "tor_blocklist_status",
    "tor_blocklist_update",
    "tor_blocklist_check_entry",
];

fn main() {
    #[cfg(feature = "tauri")]
    tauri_plugin::Builder::new(COMMANDS).build();

    #[cfg(not(feature = "tauri"))]
    let _ = COMMANDS;
}
