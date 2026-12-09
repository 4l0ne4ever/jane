//! Running a model with another engine without a second copy of its weights.
//!
//! - **Where a model already is** ([`locate_model_copies`]): the Hugging Face
//!   cache, LM Studio's models folder, and Ollama's blobs (by digest), so a
//!   download can be skipped when the file is on this machine already.
//! - **LM Studio** reads any model under its models folder
//!   (`publisher/repo/file`): Jane hard-links the file there, or links it
//!   symbolically when the two folders sit on different volumes
//!   ([`link_model_into_lmstudio`]).
//! - **Ollama** keeps each layer as `blobs/sha256-<digest>` and creates a
//!   model from layers it already holds without uploading them: Jane
//!   hard-links the GGUF there under its digest and creates the model from it
//!   ([`link_gguf_into_ollama`]). Ollama hashes nothing again and copies
//!   nothing. Only where no link is possible (another volume, or an Ollama
//!   that keeps its models elsewhere) would it need a copy, which Jane makes
//!   only when the caller allows it.
//! - **Splash** serves a local file or folder with `--model-dir` (see
//!   `serve_splash_model`), linking to it.
//! - **llama.cpp / MLX** import a file in place (`allow_found_model`).
//!
//! A hard link keeps the data until its last name goes, so removing the model
//! from one engine leaves the others' working.
//!
//! Every source path must be one Jane already shows the user: a file Jane's
//! own models use, or one the last scan or lookup found. The web view cannot
//! hand Rust an arbitrary path to link or upload.

use super::commands::{found_by_last_scan, grant_targets, home, installer_path, require_main_window};
use super::scan::{gguf_tensor_count, hf_hub_root, imported_paths, ollama_models_root, split_siblings};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Runtime, WebviewWindow};

/// Where a copy of a model was found.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CopyStore {
    /// One of Jane's own models (llama.cpp), whatever id it was saved under.
    Jane,
    Huggingface,
    Lmstudio,
    Ollama,
}

#[derive(Debug, Clone, Serialize)]
pub struct ModelCopy {
    pub store: CopyStore,
    /// The file (GGUF) or folder (MLX), as the store names it.
    pub path: String,
    pub size_bytes: u64,
    /// For [`CopyStore::Jane`]: the id Jane keeps the model under.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
}

/// One Hub file (GGUF) or repository (MLX) to look for.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocateRequest {
    /// `owner/repo` on Hugging Face.
    pub repo_id: String,
    /// `gguf` or `mlx`.
    pub format: String,
    /// The GGUF's path in the repository (`Model-Q4_K_M.gguf`, or in a folder).
    pub file_name: Option<String>,
    /// The file's SHA-256, as the Hub lists it: finds it among Ollama's blobs.
    pub sha256: Option<String>,
    /// The file's size: a file of the same name but another size is not it.
    pub size_bytes: Option<u64>,
}

/// Canonical paths the last lookup reported; linking may start from them.
static LOCATED: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);

fn remember_located(copies: &[ModelCopy]) {
    let mut guard = LOCATED.lock().unwrap_or_else(|e| e.into_inner());
    let set = guard.get_or_insert_with(HashSet::new);
    set.extend(copies.iter().filter_map(|c| Path::new(&c.path).canonicalize().ok()));
}

fn located(path: &Path) -> bool {
    let guard = LOCATED.lock().unwrap_or_else(|e| e.into_inner());
    match (guard.as_ref(), path.canonicalize()) {
        (Some(set), Ok(c)) => set.contains(&c),
        _ => false,
    }
}

/// `owner/repo` split in two, when both are plain Hub names.
fn split_repo_id(repo_id: &str) -> Option<(&str, &str)> {
    let (owner, repo) = repo_id.split_once('/')?;
    let plain = |s: &str| {
        !s.is_empty()
            && s != "."
            && s != ".."
            && !s.contains("--")
            && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    (plain(owner) && plain(repo)).then_some((owner, repo))
}

/// A repository file path made only of plain names (no `..`, not absolute).
fn safe_relative(name: &str) -> Option<PathBuf> {
    let path = PathBuf::from(name);
    let ok = !name.is_empty() && path.components().all(|c| matches!(c, Component::Normal(_)));
    ok.then_some(path)
}

fn is_mlx_folder(dir: &Path) -> bool {
    dir.join("config.json").is_file()
        && std::fs::read_dir(dir).is_ok_and(|read| {
            read.flatten().any(|e| e.file_name().to_string_lossy().ends_with(".safetensors"))
        })
}

fn file_size(path: &Path) -> Option<u64> {
    std::fs::metadata(path).ok().filter(|m| m.is_file()).map(|m| m.len())
}

fn folder_size(dir: &Path) -> u64 {
    std::fs::read_dir(dir)
        .map(|read| read.flatten().filter_map(|e| file_size(&e.path())).sum())
        .unwrap_or(0)
}

/// Every copy of `req` in the Hugging Face cache, LM Studio's folder and
/// Ollama's blobs, the first copy of each file only.
pub(crate) fn locate_copies(
    req: &LocateRequest,
    hf_root: &Path,
    lmstudio_root: &Path,
    ollama_root: &Path,
) -> Vec<ModelCopy> {
    let Some((owner, repo)) = split_repo_id(&req.repo_id) else { return Vec::new() };
    let mlx = req.format == "mlx";
    let file = match (&req.file_name, mlx) {
        (_, true) => None,
        (Some(name), false) => match safe_relative(name) {
            Some(p) => Some(p),
            None => return Vec::new(),
        },
        (None, false) => return Vec::new(),
    };
    let size_ok = |len: u64| req.size_bytes.is_none_or(|want| want == len);
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |store: CopyStore, path: PathBuf, size_bytes: u64, out: &mut Vec<ModelCopy>| {
        let key = path.canonicalize().unwrap_or_else(|_| path.clone());
        if seen.insert(key) {
            out.push(ModelCopy {
                store,
                path: path.to_string_lossy().into_owned(),
                size_bytes,
                model_id: None,
            });
        }
    };

    // Hugging Face cache: models--owner--repo/snapshots/<commit>/<file>.
    let snapshots = hf_root.join(format!("models--{owner}--{repo}")).join("snapshots");
    if let Ok(read) = std::fs::read_dir(&snapshots) {
        let mut dirs: Vec<PathBuf> = read.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
        dirs.sort();
        for snap in dirs {
            match &file {
                Some(rel) => {
                    let path = snap.join(rel);
                    if let Some(len) = file_size(&path).filter(|l| size_ok(*l)) {
                        push(CopyStore::Huggingface, path, len, &mut out);
                    }
                }
                None if is_mlx_folder(&snap) => {
                    let len = folder_size(&snap);
                    push(CopyStore::Huggingface, snap, len, &mut out);
                }
                None => {}
            }
        }
    }

    // LM Studio: publisher/repo/<file>; a download may sit under another
    // publisher (lmstudio-community/...), so look in every publisher's folder
    // of the same repository name too.
    let mut repo_dirs = vec![lmstudio_root.join(owner).join(repo)];
    if let Ok(read) = std::fs::read_dir(lmstudio_root) {
        for publisher in read.flatten() {
            let dir = publisher.path().join(repo);
            if !repo_dirs.contains(&dir) {
                repo_dirs.push(dir);
            }
        }
    }
    for dir in repo_dirs {
        match &file {
            Some(rel) => {
                let base = rel.file_name().map(PathBuf::from).unwrap_or_else(|| rel.clone());
                for path in [dir.join(rel), dir.join(&base)] {
                    if let Some(len) = file_size(&path).filter(|l| size_ok(*l)) {
                        push(CopyStore::Lmstudio, path, len, &mut out);
                    }
                }
            }
            None if is_mlx_folder(&dir) => {
                let len = folder_size(&dir);
                push(CopyStore::Lmstudio, dir, len, &mut out);
            }
            None => {}
        }
    }

    // Ollama: a GGUF layer is blobs/sha256-<digest>.
    if let (false, Some(sha)) = (mlx, req.sha256.as_deref().and_then(valid_sha256)) {
        let path = ollama_root.join("blobs").join(format!("sha256-{sha}"));
        if let Some(len) = file_size(&path).filter(|l| size_ok(*l)) {
            push(CopyStore::Ollama, path, len, &mut out);
        }
    }
    out
}

/// Digests already computed, by file, size and modification time.
type DigestKey = (PathBuf, u64, std::time::SystemTime);
static DIGESTS: Mutex<Option<std::collections::HashMap<DigestKey, String>>> = Mutex::new(None);

/// The file's SHA-256, computed once per version of the file.
fn cached_sha256(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    let key = (path.to_path_buf(), meta.len(), meta.modified().ok()?);
    if let Some(hit) = DIGESTS.lock().ok()?.as_ref().and_then(|m| m.get(&key).cloned()) {
        return Some(hit);
    }
    let digest = sha256_file(path).ok()?;
    DIGESTS
        .lock()
        .ok()?
        .get_or_insert_with(Default::default)
        .insert(key, digest.clone());
    Some(digest)
}

/// Jane's own GGUF models holding exactly the file `req` names: Jane saves a
/// download as `model.gguf` under an id of its choosing (onboarding, an older
/// Hub listing), so only the bytes tell. A model of the same size is checked
/// against the Hub's SHA-256 when it lists one.
pub(crate) fn jane_copies(req: &LocateRequest, jane_data: &Path) -> Vec<ModelCopy> {
    let (Some(want), "gguf") = (req.size_bytes, req.format.as_str()) else { return Vec::new() };
    let root = jane_data.join("llamacpp").join("models");
    let mut out = Vec::new();
    for dir in super::scan::model_dirs(&root) {
        let Some(cfg) = super::scan::read_model_yml(&dir.join("model.yml"), jane_data) else { continue };
        let Some(len) = file_size(&cfg.model_path) else { continue };
        if len != want {
            continue;
        }
        if let Some(sha) = req.sha256.as_deref().and_then(valid_sha256) {
            if cached_sha256(&cfg.model_path).as_deref() != Some(sha.as_str()) {
                continue;
            }
        }
        let Ok(rel) = dir.strip_prefix(&root) else { continue };
        let id = rel.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/");
        out.push(ModelCopy {
            store: CopyStore::Jane,
            path: cfg.model_path.to_string_lossy().into_owned(),
            size_bytes: len,
            model_id: Some(id),
        });
    }
    out
}

fn valid_sha256(s: &str) -> Option<String> {
    let s = s.trim().to_ascii_lowercase();
    (s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit())).then_some(s)
}

/// Finds a Hub model's copies already on this machine: among Jane's own
/// models ([`jane_copies`]) and other apps' ([`locate_copies`]),
/// and lets the app import or link the ones it found.
#[tauri::command]
pub async fn locate_model_copies<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    request: LocateRequest,
) -> Result<Vec<ModelCopy>, String> {
    require_main_window(&window)?;
    let home = home()?;
    let jane_data = crate::core::app::commands::get_jan_data_folder_path(app);
    let copies = tokio::task::spawn_blocking(move || {
        let mut copies = jane_copies(&request, &jane_data);
        copies.extend(locate_copies(
            &request,
            &hf_hub_root(&home),
            &super::commands::lmstudio_models_root(&home),
            &ollama_models_root(&home),
        ));
        copies
    })
    .await
    .map_err(|e| format!("Looking for the model failed: {e}"))?;
    remember_located(&copies);
    Ok(copies)
}

/// Whether Jane may link or serve `path`: a file or folder Jane's own models
/// use, or one the last scan or lookup found.
pub(super) fn source_allowed(jane_data: &Path, path: &Path) -> bool {
    let Ok(canonical) = path.canonicalize() else { return false };
    imported_paths(jane_data).contains(&canonical) || found_by_last_scan(&[path]) || located(path)
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LinkKind {
    /// The same data under a second name; survives the original's deletion.
    Hard,
    /// A pointer to the original (the two are on different volumes).
    Symbolic,
    /// The name was already there, pointing at the same data.
    Existing,
}

/// Whether `a` and `b` are the same data (one file under two names).
fn same_file(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        match (std::fs::metadata(a), std::fs::metadata(b)) {
            (Ok(x), Ok(y)) => x.dev() == y.dev() && x.ino() == y.ino(),
            _ => false,
        }
    }
    #[cfg(not(unix))]
    {
        match (a.canonicalize(), b.canonicalize()) {
            (Ok(x), Ok(y)) => x == y,
            _ => false,
        }
    }
}

/// Gives `src` (a file) the name `dest`: a hard link, else (another volume)
/// a symbolic link. Never copies, never replaces another file.
pub(crate) fn link_file(src: &Path, dest: &Path) -> Result<LinkKind, String> {
    let src = src
        .canonicalize()
        .map_err(|e| format!("Cannot read {}: {e}", src.display()))?;
    if dest.symlink_metadata().is_ok() {
        return if same_file(&src, dest) {
            Ok(LinkKind::Existing)
        } else {
            Err(format!("{} already exists and holds another file", dest.display()))
        };
    }
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Cannot create {}: {e}", parent.display()))?;
    }
    if std::fs::hard_link(&src, dest).is_ok() {
        return Ok(LinkKind::Hard);
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&src, dest)
            .map(|_| LinkKind::Symbolic)
            .map_err(|e| format!("Cannot link {} into {}: {e}", src.display(), dest.display()))
    }
    #[cfg(not(unix))]
    {
        Err(format!(
            "Cannot link {} into {}: the two folders are on different drives",
            src.display(),
            dest.display()
        ))
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct LmStudioLink {
    /// The file or folder LM Studio now lists.
    pub path: String,
    pub kind: LinkKind,
}

/// Links a model into LM Studio's folder as `publisher/repo/<file>`: one GGUF
/// (with its split parts and an mmproj beside it) or an MLX folder's files.
pub(crate) fn link_into_lmstudio(
    src: &Path,
    lmstudio_root: &Path,
    repo_id: &str,
    file_name: Option<&str>,
    mmproj: Option<&Path>,
) -> Result<LmStudioLink, String> {
    let (owner, repo) = split_repo_id(repo_id).ok_or("Invalid model repository name")?;
    let dir = lmstudio_root.join(owner).join(repo);
    let mut kinds = Vec::new();
    let path = if src.is_dir() {
        // An MLX folder: each of its files (a Hugging Face snapshot holds
        // links into ../../blobs; the link goes to the data).
        let read = std::fs::read_dir(src).map_err(|e| format!("Cannot read {}: {e}", src.display()))?;
        for entry in read.flatten() {
            let child = entry.path();
            if child.is_file() {
                kinds.push(link_file(&child, &dir.join(entry.file_name()))?);
            }
        }
        dir.clone()
    } else {
        let name = file_name
            .and_then(|n| Path::new(n).file_name().map(PathBuf::from))
            .or_else(|| src.file_name().map(PathBuf::from))
            .ok_or("The model file has no name")?;
        let dest = dir.join(&name);
        kinds.push(link_file(src, &dest)?);
        // A split GGUF's later parts load beside the first, under their own names.
        for part in split_siblings(src) {
            if let Some(n) = part.file_name() {
                kinds.push(link_file(&part, &dir.join(n))?);
            }
        }
        if let Some(mmproj) = mmproj {
            if let Some(n) = mmproj.file_name() {
                kinds.push(link_file(mmproj, &dir.join(n))?);
            }
        }
        dest
    };
    let kind = if kinds.contains(&LinkKind::Symbolic) {
        LinkKind::Symbolic
    } else if kinds.iter().all(|k| *k == LinkKind::Existing) {
        LinkKind::Existing
    } else {
        LinkKind::Hard
    };
    Ok(LmStudioLink { path: path.to_string_lossy().into_owned(), kind })
}

/// Makes a model on this machine (`source`) one of LM Studio's, without
/// copying it (see [`link_into_lmstudio`]).
#[tauri::command]
pub async fn link_model_into_lmstudio<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    source: String,
    repo_id: String,
    file_name: Option<String>,
    mmproj_path: Option<String>,
) -> Result<LmStudioLink, String> {
    require_main_window(&window)?;
    let home = home()?;
    let jane_data = crate::core::app::commands::get_jan_data_folder_path(app);
    let src = PathBuf::from(&source);
    let mmproj = mmproj_path.map(PathBuf::from);
    for p in std::iter::once(&src).chain(mmproj.as_ref()) {
        if !source_allowed(&jane_data, p) {
            return Err(format!("{} is not a model Jane knows", p.display()));
        }
    }
    let root = super::commands::lmstudio_models_root(&home);
    tokio::task::spawn_blocking(move || {
        link_into_lmstudio(&src, &root, &repo_id, file_name.as_deref(), mmproj.as_deref())
    })
    .await
    .map_err(|e| format!("Linking into LM Studio failed: {e}"))?
}

/// Ollama model names: `name[:tag]`, optionally under a namespace.
fn valid_ollama_name(name: &str) -> bool {
    let (model, tag) = match name.split_once(':') {
        Some((m, t)) => (m, Some(t)),
        None => (name, None),
    };
    let part = |s: &str, max: usize| {
        !s.is_empty()
            && s.len() <= max
            && s.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
            && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    let parts: Vec<&str> = model.split('/').collect();
    (1..=2).contains(&parts.len())
        && parts.iter().all(|p| part(p, 80) && *p == p.to_ascii_lowercase())
        && tag.is_none_or(|t| part(t, 128))
}

/// Only Ollama on this machine: linking assumes it shares these folders.
fn local_ollama_host(host: &str) -> Option<String> {
    let url = reqwest::Url::parse(host).ok()?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]" | "::1"));
    (local && url.scheme() == "http").then(|| host.trim_end_matches('/').to_string())
}

fn sha256_file(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let mut file = std::fs::File::open(path).map_err(|e| format!("Cannot read {}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 8 << 20];
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("Cannot read {}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

#[derive(Debug, Clone, Serialize)]
pub struct OllamaLink {
    pub name: String,
    /// The weights went into Ollama's store as a copy (the caller allowed it).
    pub copied: bool,
    pub size_bytes: u64,
}

/// Prefix of the error [`link_gguf_into_ollama`] returns when only a copy
/// would do; the rest is the size in bytes it would take.
pub const NEEDS_COPY: &str = "needs-copy:";

/// Makes a GGUF on this machine an Ollama model named `name` without copying
/// it: the file gets a second name among Ollama's blobs, under its SHA-256,
/// and Ollama creates the model from that blob. Where no link can be made, or
/// the running Ollama keeps its blobs in another folder, it fails with
/// [`NEEDS_COPY`] unless `allow_copy`, in which case the file is uploaded.
#[tauri::command]
pub async fn link_gguf_into_ollama<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    source: String,
    name: String,
    host: String,
    allow_copy: bool,
) -> Result<OllamaLink, String> {
    require_main_window(&window)?;
    let home = home()?;
    let jane_data = crate::core::app::commands::get_jan_data_folder_path(app);
    let src = PathBuf::from(&source);
    if !source_allowed(&jane_data, &src) {
        return Err(format!("{source} is not a model Jane knows"));
    }
    if !valid_ollama_name(&name) {
        return Err(format!("Invalid Ollama model name: {name}"));
    }
    let host = local_ollama_host(&host).ok_or("Jane links models only into the Ollama on this machine")?;
    if !split_siblings(&src).is_empty() {
        return Err("Ollama cannot use a GGUF split across files".into());
    }
    let check = src.clone();
    let (sha, size) = tokio::task::spawn_blocking(move || -> Result<(String, u64), String> {
        if gguf_tensor_count(&check).is_none() {
            return Err(format!("{} is not a GGUF model", check.display()));
        }
        let size = file_size(&check).ok_or("The model file is gone")?;
        Ok((sha256_file(&check)?, size))
    })
    .await
    .map_err(|e| format!("Reading the model failed: {e}"))??;

    let blob = ollama_models_root(&home).join("blobs").join(format!("sha256-{sha}"));
    let mut created = false;
    if blob.symlink_metadata().is_err() {
        // A symbolic link would not do: Ollama prunes and rewrites blobs.
        if std::fs::create_dir_all(blob.parent().unwrap_or(&blob)).is_ok()
            && std::fs::hard_link(&src, &blob).is_ok()
        {
            created = true;
        }
    } else if !same_file(&src, &blob) && file_size(&blob) != Some(size) {
        return Err(format!("Ollama holds a damaged copy of this model at {}", blob.display()));
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    let digest = format!("sha256:{sha}");
    let seen = client
        .head(format!("{host}/api/blobs/{digest}"))
        .send()
        .await
        .map_err(|e| format!("Ollama is not answering at {host}: {e}"))?
        .status()
        .is_success();
    let mut copied = false;
    if !seen {
        // The running Ollama keeps its blobs elsewhere: our link is no use.
        if created {
            let _ = std::fs::remove_file(&blob);
            created = false;
        }
        if !allow_copy {
            return Err(format!("{NEEDS_COPY}{size}"));
        }
        let file = tokio::fs::File::open(&src).await.map_err(|e| e.to_string())?;
        let body = reqwest::Body::from(file);
        let upload = reqwest::Client::new()
            .post(format!("{host}/api/blobs/{digest}"))
            .body(body)
            .send()
            .await
            .map_err(|e| format!("Copying the model into Ollama failed: {e}"))?;
        if !upload.status().is_success() {
            return Err(format!("Ollama refused the model (HTTP {})", upload.status()));
        }
        copied = true;
    }
    // Seen and not created by us: Ollama already held these bytes (an earlier
    // pull or link), so nothing new is stored either.

    let file_name = src
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "model.gguf".into());
    let res = client
        .post(format!("{host}/api/create"))
        .timeout(Duration::from_secs(600))
        .json(&serde_json::json!({
            "model": name,
            "files": { file_name: digest },
            "stream": false,
        }))
        .send()
        .await
        .map_err(|e| format!("Ollama did not create the model: {e}"))?;
    if !res.status().is_success() {
        let text = res.text().await.unwrap_or_default();
        if created {
            let _ = std::fs::remove_file(&blob);
        }
        return Err(if text.is_empty() { "Ollama did not create the model".into() } else { text });
    }
    log::info!(
        "local tools: {} is now Ollama's {name} ({})",
        src.display(),
        if copied { "copied" } else { "linked" }
    );
    Ok(OllamaLink { name, copied, size_bytes: size })
}

/// The Python and `install/families.py` of an installed Splash: Homebrew's
/// wrapper names both on its `exec` line; Jane's checkout keeps a `.venv`.
fn splash_families_script(splash: &Path) -> Option<(PathBuf, PathBuf)> {
    let script = splash.canonicalize().ok()?;
    let text = std::fs::read(&script).ok().filter(|b| b.len() < 64 * 1024)?;
    let text = String::from_utf8_lossy(&text);
    let exec = regex::Regex::new(r#"exec\s+"([^"$]+)"[^\n]*?"([^"$]+)/launcher\.py""#).ok()?;
    if let Some(c) = exec.captures(&text) {
        let families = PathBuf::from(&c[2]).join("families.py");
        return families.is_file().then(|| (PathBuf::from(&c[1]), families));
    }
    let root = script.parent()?;
    let families = root.join("install").join("families.py");
    let venv = root.join(".venv").join("bin").join("python");
    let python = if venv.is_file() { venv } else { PathBuf::from("python3") };
    families.is_file().then_some((python, families))
}

/// The model families the installed Splash serves (`install/families.py`
/// reports them by name). Splash recognises a model's family from its
/// configuration when it starts; the app uses these names to offer Splash
/// only for models it can serve.
#[tauri::command]
pub async fn splash_families<R: Runtime>(window: WebviewWindow<R>) -> Result<Vec<String>, String> {
    require_main_window(&window)?;
    let home = home()?;
    let splash = super::locate(super::LocalTool::Splash, &home).ok_or("Splash is not installed")?;
    let (python, script) =
        splash_families_script(&splash).ok_or("This Splash does not report its model families")?;
    let mut cmd = tokio::process::Command::new(&python);
    cmd.arg("-s")
        .arg(&script)
        .env("PATH", installer_path(&home))
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(60), cmd.output())
        .await
        .map_err(|_| "Splash took too long to report its model families".to_string())?
        .map_err(|e| format!("Could not ask Splash for its model families: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    parse_families(&String::from_utf8_lossy(&out.stdout))
}

/// Asks Splash's own code for a family's DFlash2 draft: its repository and
/// the bytes the Hugging Face cache still lacks, or (fetch) downloads them.
/// Splash serving local files (`--model-dir`) never asks the Hub, so the
/// draft must be in the cache first, at the commit Splash records for it.
const SPLASH_DRAFT_PY: &str = r#"
import contextlib, json, sys
sys.path.insert(0, sys.argv[1])
from install import families, hub
family = families.named(sys.argv[3])
if family is None:
    sys.exit(f"Splash serves no model family called {sys.argv[3]}")
repo = hub.Repository.resolve(family.draft_repo)
names = sorted(repo.files)
missing = sum(size for size, _ in repo.missing(names))
if sys.argv[2] == "fetch" and missing:
    with contextlib.redirect_stdout(sys.stderr):
        repo.download(names)
    missing = sum(size for size, _ in repo.missing(names))
print(json.dumps({"repo": family.draft_repo, "missingBytes": missing}))
"#;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SplashDraft {
    pub repo: String,
    pub missing_bytes: u64,
}

/// A family's speed-up draft (see [`SPLASH_DRAFT_PY`]): how much of it is
/// missing, or, with `fetch`, downloading it.
#[tauri::command]
pub async fn splash_draft<R: Runtime>(
    window: WebviewWindow<R>,
    family: String,
    fetch: bool,
) -> Result<SplashDraft, String> {
    require_main_window(&window)?;
    if family.is_empty() || family.len() > 64 || !family.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) {
        return Err("Invalid model family".into());
    }
    let home = home()?;
    let splash = super::locate(super::LocalTool::Splash, &home).ok_or("Splash is not installed")?;
    let (python, script) =
        splash_families_script(&splash).ok_or("This Splash does not report its model families")?;
    let root = script
        .parent()
        .and_then(Path::parent)
        .ok_or("Unexpected Splash installation")?;
    let mut cmd = tokio::process::Command::new(&python);
    cmd.arg("-s")
        .arg("-I")
        .arg("-c")
        .arg(SPLASH_DRAFT_PY)
        .arg(root)
        .arg(if fetch { "fetch" } else { "probe" })
        .arg(&family)
        .env("PATH", installer_path(&home))
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    let limit = Duration::from_secs(if fetch { 4 * 3600 } else { 120 });
    let out = tokio::time::timeout(limit, cmd.output())
        .await
        .map_err(|_| "Splash took too long to get its speed-up draft".to_string())?
        .map_err(|e| format!("Could not run Splash: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        // The last lines carry the reason; a traceback's start does not.
        let tail: Vec<&str> = err.trim().lines().rev().take(3).collect();
        return Err(tail.into_iter().rev().collect::<Vec<_>>().join("\n"));
    }
    parse_draft(&String::from_utf8_lossy(&out.stdout))
}

fn parse_draft(stdout: &str) -> Result<SplashDraft, String> {
    let line = stdout.trim().lines().last().unwrap_or_default();
    serde_json::from_str(line).map_err(|e| format!("Unexpected Splash draft report: {e}"))
}

fn parse_families(stdout: &str) -> Result<Vec<String>, String> {
    let report: serde_json::Value =
        serde_json::from_str(stdout.trim()).map_err(|e| format!("Unexpected Splash family report: {e}"))?;
    let families: Vec<String> = report
        .as_object()
        .ok_or("Unexpected Splash family report")?
        .keys()
        .cloned()
        .collect();
    if families.is_empty() {
        return Err("Splash reported no model families".into());
    }
    Ok(families)
}

/// Grants the engines read access to a located or known model (see
/// `allow_found_model`, which covers scanned ones).
pub(super) fn grant_model_paths<R: Runtime>(app: &AppHandle<R>, paths: &[PathBuf]) {
    let grants: Vec<PathBuf> = paths.iter().flat_map(|p| grant_targets(p)).collect();
    crate::core::filesystem::grants::record_picks(app, &grants);
}

/// Lets llama.cpp / MLX import a model the last lookup found, in place.
#[tauri::command]
pub fn allow_located_model<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    path: String,
    mmproj_path: Option<String>,
) -> Result<(), String> {
    require_main_window(&window)?;
    let mut paths = vec![PathBuf::from(&path)];
    paths.extend(mmproj_path.map(PathBuf::from));
    if !paths.iter().all(|p| located(p)) {
        return Err(format!("{path} was not found by the last model lookup"));
    }
    grant_model_paths(&app, &paths);
    Ok(())
}

/// The files of one of Jane's own models (`<engine>/models/<id>/model.yml`).
#[derive(Debug, Clone, Serialize)]
pub struct JaneModelFiles {
    /// The GGUF file, or the MLX folder.
    pub path: String,
    pub mmproj_path: Option<String>,
    pub size_bytes: u64,
}

pub(crate) fn jane_model_files_in(jane_data: &Path, engine: &str, model_id: &str) -> Result<JaneModelFiles, String> {
    if !matches!(engine, "llamacpp" | "mlx") {
        return Err(format!("{engine} is not one of Jane's engines"));
    }
    let rel = safe_relative(model_id).ok_or("Invalid model id")?;
    let yml = jane_data.join(engine).join("models").join(rel).join("model.yml");
    let cfg = super::scan::read_model_yml(&yml, jane_data).ok_or("Jane has no such model")?;
    let mut path = cfg.model_path.canonicalize().map_err(|e| format!("The model's file is gone: {e}"))?;
    // An MLX model may name its weights file; the folder is the model.
    if engine == "mlx" && path.is_file() {
        path = path.parent().map(Path::to_path_buf).unwrap_or(path);
    }
    let size_bytes = if path.is_dir() { folder_size(&path) } else { file_size(&path).unwrap_or(0) };
    Ok(JaneModelFiles {
        path: path.to_string_lossy().into_owned(),
        mmproj_path: cfg
            .mmproj_path
            .and_then(|p| p.canonicalize().ok())
            .map(|p| p.to_string_lossy().into_owned()),
        size_bytes,
    })
}

/// Where one of Jane's own models keeps its weights, to give it to another
/// engine (Jane's models are always sources [`source_allowed`] accepts).
#[tauri::command]
pub fn jane_model_files<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    engine: String,
    model_id: String,
) -> Result<JaneModelFiles, String> {
    require_main_window(&window)?;
    let jane_data = crate::core::app::commands::get_jan_data_folder_path(app);
    jane_model_files_in(&jane_data, &engine, &model_id)
}

/// The key LM Studio lists the model at `path` (under its models folder) by.
pub(crate) fn lmstudio_key_in(ls_json: &str, root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let entries: Vec<serde_json::Value> = serde_json::from_str(ls_json).ok()?;
    entries.iter().find_map(|e| {
        let listed = Path::new(e["path"].as_str()?);
        // A GGUF entry names its file; an MLX entry its folder, as may a
        // GGUF one whose folder holds a single model.
        (listed == rel || rel.starts_with(listed)).then(|| e["modelKey"].as_str().map(str::to_string))?
    })
}

/// The model key LM Studio gives a model Jane linked or downloaded into its
/// folder, to chat with it.
#[tauri::command]
pub async fn lmstudio_model_key<R: Runtime>(window: WebviewWindow<R>, path: String) -> Result<Option<String>, String> {
    require_main_window(&window)?;
    let home = home()?;
    let lms = super::locate(super::LocalTool::Lmstudio, &home).ok_or("LM Studio CLI is not installed")?;
    let mut cmd = tokio::process::Command::new(&lms);
    cmd.args(["ls", "--json"])
        .env("PATH", installer_path(&home))
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(30), cmd.output())
        .await
        .map_err(|_| "LM Studio took too long to list its models".to_string())?
        .map_err(|e| format!("Could not list LM Studio's models: {e}"))?;
    let root = super::commands::lmstudio_models_root(&home);
    Ok(lmstudio_key_in(&String::from_utf8_lossy(&out.stdout), &root, Path::new(&path)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, bytes: &[u8]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    fn req(repo: &str, format: &str, file: Option<&str>, sha: Option<&str>, size: Option<u64>) -> LocateRequest {
        LocateRequest {
            repo_id: repo.into(),
            format: format.into(),
            file_name: file.map(Into::into),
            sha256: sha.map(Into::into),
            size_bytes: size,
        }
    }

    #[test]
    fn finds_a_gguf_in_every_store_by_name_size_and_digest() {
        let dir = tempfile::tempdir().unwrap();
        let (hf, lms, ollama) = (dir.path().join("hf"), dir.path().join("lms"), dir.path().join("ollama"));
        let sha = "a".repeat(64);
        write(&hf.join("models--acme--M-GGUF/snapshots/c1/M-Q4_K_M.gguf"), b"12345");
        write(&lms.join("lmstudio-community/M-GGUF/M-Q4_K_M.gguf"), b"12345");
        write(&lms.join("acme/M-GGUF/M-Q4_K_M.gguf"), b"123"); // same name, other size
        write(&ollama.join(format!("blobs/sha256-{sha}")), b"12345");
        let found = locate_copies(
            &req("acme/M-GGUF", "gguf", Some("M-Q4_K_M.gguf"), Some(&sha), Some(5)),
            &hf,
            &lms,
            &ollama,
        );
        let stores: Vec<CopyStore> = found.iter().map(|c| c.store).collect();
        assert_eq!(stores, vec![CopyStore::Huggingface, CopyStore::Lmstudio, CopyStore::Ollama]);
        assert!(found[1].path.contains("lmstudio-community"));
        assert!(found.iter().all(|c| c.size_bytes == 5));
    }

    #[test]
    fn finds_mlx_folders_and_refuses_unsafe_names() {
        let dir = tempfile::tempdir().unwrap();
        let (hf, lms, ollama) = (dir.path().join("hf"), dir.path().join("lms"), dir.path().join("o"));
        write(&hf.join("models--mlx-community--Q-4bit/snapshots/c/config.json"), b"{}");
        write(&hf.join("models--mlx-community--Q-4bit/snapshots/c/model.safetensors"), b"xx");
        let found = locate_copies(&req("mlx-community/Q-4bit", "mlx", None, None, None), &hf, &lms, &ollama);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].size_bytes, 4);
        for bad in ["../x", "a/b/c", "a--b/c", "/abs"] {
            assert!(locate_copies(&req(bad, "mlx", None, None, None), &hf, &lms, &ollama).is_empty());
        }
        assert!(locate_copies(
            &req("acme/M", "gguf", Some("../../etc/passwd"), None, None),
            &hf,
            &lms,
            &ollama
        )
        .is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn links_into_lmstudio_without_copying_and_never_overwrites() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("jane/model.gguf");
        write(&src, b"weights");
        let root = dir.path().join("lms");
        let link = link_into_lmstudio(&src, &root, "acme/M-GGUF", Some("M-Q4_K_M.gguf"), None).unwrap();
        let dest = root.join("acme/M-GGUF/M-Q4_K_M.gguf");
        assert_eq!(link.kind, LinkKind::Hard);
        assert!(same_file(&src, &dest));
        // Again: nothing to do.
        let again = link_into_lmstudio(&src, &root, "acme/M-GGUF", Some("M-Q4_K_M.gguf"), None).unwrap();
        assert_eq!(again.kind, LinkKind::Existing);
        // Another file under that name is left alone.
        let other = dir.path().join("other.gguf");
        write(&other, b"different");
        assert!(link_into_lmstudio(&other, &root, "acme/M-GGUF", Some("M-Q4_K_M.gguf"), None).is_err());
        assert_eq!(std::fs::read(&dest).unwrap(), b"weights");
        // Removing it from LM Studio keeps Jane's.
        std::fs::remove_file(&dest).unwrap();
        assert_eq!(std::fs::read(&src).unwrap(), b"weights");
    }

    #[cfg(unix)]
    #[test]
    fn links_an_mlx_folder_file_by_file() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("snap");
        write(&src.join("config.json"), b"{}");
        write(&src.join("model.safetensors"), b"w");
        let root = dir.path().join("lms");
        let link = link_into_lmstudio(&src, &root, "mlx-community/Q-4bit", None, None).unwrap();
        assert!(same_file(&src.join("model.safetensors"), &root.join("mlx-community/Q-4bit/model.safetensors")));
        assert!(link.path.ends_with("mlx-community/Q-4bit"));
    }

    #[test]
    fn checks_ollama_names_and_hosts() {
        for ok in ["qwen3:8b", "acme/model-gguf:ud-q4_k_m", "m", "m:Q4_K_M"] {
            assert!(valid_ollama_name(ok), "{ok}");
        }
        for bad in ["", "Upper:tag", "a/b/c", "-x", "x:", "x: y", "../x"] {
            assert!(!valid_ollama_name(bad), "{bad}");
        }
        assert_eq!(local_ollama_host("http://127.0.0.1:11434/").as_deref(), Some("http://127.0.0.1:11434"));
        assert!(local_ollama_host("http://192.168.1.4:11434").is_none());
        assert!(local_ollama_host("https://ollama.example.com").is_none());
    }

    #[test]
    fn reads_splash_family_reports_and_launchers() {
        assert_eq!(
            parse_families(r#"{"Qwen3.8-27B": {"unusable": []}, "Flint": {}}"#).unwrap(),
            vec!["Qwen3.8-27B", "Flint"]
        );
        assert!(parse_families("{}").is_err());
        assert!(parse_families("not json").is_err());

        let dir = tempfile::tempdir().unwrap();
        let libexec = dir.path().join("libexec");
        write(&libexec.join("install/families.py"), b"");
        write(&libexec.join("install/launcher.py"), b"");
        let brew = dir.path().join("bin/splash");
        write(
            &brew,
            format!(
                "#!/bin/sh\nexec \"{0}/python/bin/python3\" -s -u \"{0}/install/launcher.py\" \"$@\"\n",
                libexec.display()
            )
            .as_bytes(),
        );
        let (python, script) = splash_families_script(&brew).unwrap();
        assert!(python.ends_with("python/bin/python3"));
        assert!(script.ends_with("install/families.py"));

        let checkout = dir.path().join("checkout");
        write(&checkout.join("install/families.py"), b"");
        write(&checkout.join(".venv/bin/python"), b"");
        write(&checkout.join("splash"), b"#!/bin/sh\nexec \"$python\" -u \"$ROOT/install/launcher.py\" \"$@\"\n");
        let (python, _) = splash_families_script(&checkout.join("splash")).unwrap();
        assert!(python.ends_with(".venv/bin/python"));
    }
    #[test]
    fn reads_jane_model_files_and_refuses_other_paths() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        write(&data.join("llamacpp/models/acme/M-Q4/model.gguf"), b"12345");
        write(
            &data.join("llamacpp/models/acme/M-Q4/model.yml"),
            b"model_path: llamacpp/models/acme/M-Q4/model.gguf\nname: M\n",
        );
        let files = jane_model_files_in(data, "llamacpp", "acme/M-Q4").unwrap();
        assert!(files.path.ends_with("model.gguf"));
        assert_eq!(files.size_bytes, 5);
        assert!(jane_model_files_in(data, "llamacpp", "../x").is_err());
        assert!(jane_model_files_in(data, "ollama", "acme/M-Q4").is_err());
        assert!(jane_model_files_in(data, "llamacpp", "acme/none").is_err());
    }

    #[test]
    fn finds_lmstudio_keys_by_path() {
        let root = Path::new("/lms");
        let ls = r#"[{"modelKey":"m-q4_k_m","path":"acme/M-GGUF/M-Q4_K_M.gguf"},{"modelKey":"google/gemma","path":"google/gemma"}]"#;
        assert_eq!(lmstudio_key_in(ls, root, Path::new("/lms/acme/M-GGUF/M-Q4_K_M.gguf")).as_deref(), Some("m-q4_k_m"));
        assert_eq!(lmstudio_key_in(ls, root, Path::new("/lms/google/gemma")).as_deref(), Some("google/gemma"));
        assert_eq!(lmstudio_key_in(ls, root, Path::new("/elsewhere/x.gguf")), None);
        assert_eq!(lmstudio_key_in("garbage", root, Path::new("/lms/google/gemma")), None);
    }

    #[test]
    fn recognises_a_hub_file_jane_saved_under_another_id() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        write(&data.join("llamacpp/models/Jan-v3.5-4B-Q4_K_XL/model.gguf"), b"weights");
        write(
            &data.join("llamacpp/models/Jan-v3.5-4B-Q4_K_XL/model.yml"),
            b"model_path: llamacpp/models/Jan-v3.5-4B-Q4_K_XL/model.gguf\n",
        );
        let sha = sha256_file(&data.join("llamacpp/models/Jan-v3.5-4B-Q4_K_XL/model.gguf")).unwrap();
        let file = Some("Jan-v3_5-4B-Q4_K_XL.gguf");
        let found = jane_copies(&req("janhq/Jan-v3.5-4B-GGUF", "gguf", file, Some(&sha), Some(7)), data);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].store, CopyStore::Jane);
        assert_eq!(found[0].model_id.as_deref(), Some("Jan-v3.5-4B-Q4_K_XL"));
        // Same size, other bytes: not it.
        let other = "b".repeat(64);
        assert!(jane_copies(&req("janhq/x", "gguf", file, Some(&other), Some(7)), data).is_empty());
        // Another size: not it, and nothing is hashed for it.
        assert!(jane_copies(&req("janhq/x", "gguf", file, None, Some(8)), data).is_empty());
        // MLX is not matched by size.
        assert!(jane_copies(&req("janhq/x", "mlx", None, None, Some(7)), data).is_empty());
    }

    #[test]
    fn reads_the_draft_report() {
        let out = "fetching…\n{\"repo\": \"incoai/Qwen3.6-35B-A3B-DFlash2\", \"missingBytes\": 1052826805}\n";
        assert_eq!(
            parse_draft(out).unwrap(),
            SplashDraft { repo: "incoai/Qwen3.6-35B-A3B-DFlash2".into(), missing_bytes: 1052826805 }
        );
        assert!(parse_draft("Traceback").is_err());
    }

}
