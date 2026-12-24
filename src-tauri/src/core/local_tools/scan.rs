//! Finds models already on this machine, so a user who downloaded them with
//! another app (Hugging Face CLI, LM Studio, upstream Jan, Ollama, GPT4All) or
//! by hand can add them to Jane without downloading them again.
//!
//! Nothing is copied or moved: Jane's llama.cpp and MLX imports reference a
//! local file or folder where it is. The scan only reads directory listings,
//! a GGUF header (24 bytes) per candidate, small JSON/YAML manifests, and
//! `config.json` of folders that look like MLX models.

use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FoundFormat {
    Gguf,
    Mlx,
}

/// Where a model was found; the UI names the app it came from.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FoundSource {
    Huggingface,
    Lmstudio,
    Jan,
    Ollama,
    Gpt4all,
    Folder,
}

#[derive(Debug, Clone, Serialize)]
pub struct FoundModel {
    pub format: FoundFormat,
    pub source: FoundSource,
    /// A readable name: the Ollama tag, the Jan model folder, the Hugging Face
    /// repo, else the file name.
    pub name: String,
    /// The `.gguf` file (first part of a split model) or the MLX folder.
    pub path: String,
    /// The vision projector found beside a GGUF, if any.
    pub mmproj_path: Option<String>,
    pub size_bytes: u64,
    /// Jane already has a model pointing at this file or folder.
    pub already_imported: bool,
}

/// Anything smaller is a vocab/test fixture, not a model to chat with.
const MIN_MODEL_BYTES: u64 = 20 * 1024 * 1024;
const MAX_ENTRIES: usize = 300_000;
const TIME_BUDGET: Duration = Duration::from_secs(25);

/// Directory names never worth descending into.
const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "Library",
    "Applications",
    "System",
    "Pictures",
    "Movies",
    "Music",
    "Photos Library.photoslibrary",
    "target",
    "__pycache__",
    "site-packages",
    "venv",
    "AppData",
    "$RECYCLE.BIN",
];

pub struct Scanner {
    min_bytes: u64,
    found: Vec<FoundModel>,
    /// Canonical paths already reported, so one file reached from two places
    /// (an LM Studio link into the HF cache, two HF snapshots) is listed once.
    seen: HashSet<PathBuf>,
    imported: HashSet<PathBuf>,
    /// Sizes of the weights of Jane's own models. A file of exactly that size
    /// elsewhere is a copy of one (Jan's bundled embedding model, the same
    /// download in two apps), so it is reported as already in Jane.
    imported_sizes: HashSet<u64>,
    /// Canonical roots never scanned (Jane's own data folder).
    skip_roots: Vec<PathBuf>,
    /// Folders a walk never enters on its own (macOS privacy-protected ones:
    /// reading them stops the scan on a permission prompt). They are still
    /// searched when the user picks one, since it is then the walk's root.
    protected: Vec<PathBuf>,
    entries: usize,
    deadline: Instant,
    /// Set when the entry or time budget ran out, so the UI can say so.
    pub truncated: bool,
}

impl Scanner {
    pub fn new(min_bytes: u64, imported: HashSet<PathBuf>, skip_roots: Vec<PathBuf>) -> Self {
        Scanner {
            min_bytes,
            found: Vec::new(),
            seen: HashSet::new(),
            imported,
            imported_sizes: HashSet::new(),
            skip_roots: skip_roots.iter().filter_map(|p| p.canonicalize().ok()).collect(),
            protected: Vec::new(),
            entries: 0,
            deadline: Instant::now() + TIME_BUDGET,
            truncated: false,
        }
    }

    pub fn set_imported_sizes(&mut self, sizes: HashSet<u64>) {
        self.imported_sizes = sizes;
    }

    /// Folders walks must not enter unless the user picked them.
    pub fn protect(&mut self, dirs: Vec<PathBuf>) {
        self.protected = dirs;
    }

    pub fn into_found(mut self) -> Vec<FoundModel> {
        // New models first, biggest first: the ones worth adding are on top.
        self.found.sort_by(|a, b| {
            a.already_imported
                .cmp(&b.already_imported)
                .then(b.size_bytes.cmp(&a.size_bytes))
                .then(a.name.cmp(&b.name))
        });
        self.found
    }

    fn out_of_budget(&mut self) -> bool {
        if self.entries >= MAX_ENTRIES || Instant::now() >= self.deadline {
            self.truncated = true;
        }
        self.truncated
    }

    fn is_skipped_root(&self, dir: &Path) -> bool {
        dir.canonicalize()
            .is_ok_and(|c| self.skip_roots.iter().any(|r| c.starts_with(r)))
    }

    /// Records a model unless the same file/folder was already reported.
    fn push(
        &mut self,
        format: FoundFormat,
        source: FoundSource,
        name: String,
        path: &Path,
        mmproj: Option<&Path>,
        size_bytes: u64,
    ) {
        let Ok(canonical) = path.canonicalize() else {
            return;
        };
        if !self.seen.insert(canonical.clone()) {
            return;
        }
        self.found.push(FoundModel {
            format,
            source,
            name,
            path: path.to_string_lossy().into_owned(),
            mmproj_path: mmproj.map(|p| p.to_string_lossy().into_owned()),
            size_bytes,
            already_imported: self.imported.contains(&canonical)
                || (size_bytes >= self.min_bytes && self.imported_sizes.contains(&size_bytes)),
        });
    }

    /// Walks `root` up to `max_depth` levels, reporting GGUF files and MLX
    /// folders. Hidden directories are skipped below the root.
    pub fn scan_tree(&mut self, root: &Path, max_depth: usize, source: FoundSource) {
        if root.is_dir() && !self.is_skipped_root(root) {
            self.walk(root, 0, max_depth, source);
        }
    }

    fn walk(&mut self, dir: &Path, depth: usize, max_depth: usize, source: FoundSource) {
        if self.out_of_budget() {
            return;
        }
        let Ok(read) = fs::read_dir(dir) else {
            return;
        };
        let mut files: Vec<(PathBuf, String)> = Vec::new();
        let mut subdirs: Vec<PathBuf> = Vec::new();
        for entry in read.flatten() {
            self.entries += 1;
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_dir() {
                // Real directories only: following directory links could loop.
                if !name.starts_with('.')
                    && !SKIP_DIRS.contains(&name.as_str())
                    && !self.protected.contains(&path)
                {
                    subdirs.push(path);
                }
            } else if ft.is_file() || ft.is_symlink() {
                files.push((path, name));
            }
        }

        if is_mlx_dir(dir, &files) {
            let size = files
                .iter()
                .filter(|(_, n)| n.ends_with(".safetensors"))
                .filter_map(|(p, _)| fs::metadata(p).ok())
                .map(|m| m.len())
                .sum::<u64>();
            if size >= self.min_bytes {
                let name = hf_repo_name(dir).unwrap_or_else(|| file_name(dir));
                self.push(FoundFormat::Mlx, source, name, dir, None, size);
            }
            return;
        }

        self.report_ggufs(&files, dir, source);

        if depth < max_depth {
            subdirs.sort();
            for sub in subdirs {
                if self.out_of_budget() || self.is_skipped_root(&sub) {
                    continue;
                }
                self.walk(&sub, depth + 1, max_depth, source);
            }
        }
    }

    /// GGUF models among one folder's files, with the folder's projector.
    fn report_ggufs(&mut self, files: &[(PathBuf, String)], dir: &Path, source: FoundSource) {
        let is_gguf = |n: &str| n.to_ascii_lowercase().ends_with(".gguf");
        let mut mmprojs: Vec<&PathBuf> = files
            .iter()
            .filter(|(_, n)| is_gguf(n) && is_projector_name(n))
            .map(|(p, _)| p)
            .collect();
        mmprojs.sort();
        // Only pair a projector when it is unambiguous.
        let mmproj = (mmprojs.len() == 1).then(|| mmprojs[0].as_path());

        for (path, name) in files {
            if !is_gguf(name) || is_projector_name(name) {
                continue;
            }
            let size = match split_part(name) {
                Some((1, total)) => split_total_size(files, name, total),
                Some(_) => continue, // later parts load through part 1
                None => fs::metadata(path).map(|m| m.len()).unwrap_or(0),
            };
            if size < self.min_bytes || gguf_tensor_count(path).unwrap_or(0) == 0 {
                continue;
            }
            let display = hf_repo_name(dir)
                .map(|repo| format!("{repo}/{}", gguf_stem(name)))
                .unwrap_or_else(|| gguf_stem(name));
            self.push(FoundFormat::Gguf, source, display, path, mmproj, size);
        }
    }

    /// Ollama keeps weights as content-addressed blobs; its manifests name them.
    pub fn scan_ollama(&mut self, models_root: &Path) {
        let manifests = models_root.join("manifests");
        let blobs = models_root.join("blobs");
        if !manifests.is_dir() {
            return;
        }
        let mut stack = vec![manifests.clone()];
        while let Some(dir) = stack.pop() {
            if self.out_of_budget() {
                return;
            }
            let Ok(read) = fs::read_dir(&dir) else { continue };
            for entry in read.flatten() {
                self.entries += 1;
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                    continue;
                }
                let Some((model, projector)) = ollama_manifest_layers(&path) else { continue };
                let blob = blobs.join(model.replace(':', "-"));
                let Ok(meta) = fs::metadata(&blob) else { continue };
                if meta.len() < self.min_bytes || gguf_tensor_count(&blob).unwrap_or(0) == 0 {
                    continue;
                }
                let mmproj = projector
                    .map(|d| blobs.join(d.replace(':', "-")))
                    .filter(|p| p.is_file());
                let name = ollama_model_name(&manifests, &path);
                self.push(
                    FoundFormat::Gguf,
                    FoundSource::Ollama,
                    name,
                    &blob,
                    mmproj.as_deref(),
                    meta.len(),
                );
            }
        }
    }

    /// Upstream Jan's own model list: each `models/<id>/model.yml` names its
    /// files, and the folder name is the model's name there.
    pub fn scan_jan_data(&mut self, jan_data: &Path) {
        if self.is_skipped_root(jan_data) {
            return;
        }
        for engine in ["llamacpp", "mlx"] {
            let models = jan_data.join(engine).join("models");
            for dir in model_dirs(&models) {
                let Some(cfg) = read_model_yml(&dir.join("model.yml"), jan_data) else { continue };
                let name = cfg.name.clone().unwrap_or_else(|| file_name(&dir));
                if engine == "mlx" {
                    let folder = if cfg.model_path.is_file() {
                        cfg.model_path.parent().map(Path::to_path_buf)
                    } else {
                        Some(cfg.model_path.clone())
                    };
                    if let Some(folder) = folder.filter(|f| f.is_dir()) {
                        let size = dir_safetensors_size(&folder);
                        if size >= self.min_bytes {
                            self.push(FoundFormat::Mlx, FoundSource::Jan, name, &folder, None, size);
                        }
                    }
                } else if cfg.model_path.is_file() {
                    let size = fs::metadata(&cfg.model_path).map(|m| m.len()).unwrap_or(0);
                    if size >= self.min_bytes
                        && gguf_tensor_count(&cfg.model_path).unwrap_or(0) > 0
                    {
                        let mmproj = cfg.mmproj_path.filter(|p| p.is_file());
                        self.push(
                            FoundFormat::Gguf,
                            FoundSource::Jan,
                            name,
                            &cfg.model_path,
                            mmproj.as_deref(),
                            size,
                        );
                    }
                }
            }
        }
    }
}

/// The folders under an engine's `models` folder that hold a `model.yml`,
/// found the way the engines list them: a folder with one is a model (its
/// path below `models` is the id, `org/repo` for Hub downloads), any other
/// folder is searched further. Depth-limited, links not followed.
pub(crate) fn model_dirs(models_root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![(models_root.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        if dir != models_root && dir.join("model.yml").is_file() {
            out.push(dir);
            continue;
        }
        if depth >= 6 {
            continue;
        }
        let Ok(read) = fs::read_dir(&dir) else { continue };
        for entry in read.flatten() {
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                stack.push((entry.path(), depth + 1));
            }
        }
    }
    out.sort();
    out
}

pub(crate) struct ModelYml {
    pub name: Option<String>,
    pub model_path: PathBuf,
    pub mmproj_path: Option<PathBuf>,
}

/// `model_path` / `mmproj_path` of a Jan-style `model.yml`, resolved against
/// the data folder when relative.
pub(crate) fn read_model_yml(path: &Path, data_folder: &Path) -> Option<ModelYml> {
    let text = fs::read_to_string(path).ok()?;
    let yml: serde_yaml::Value = serde_yaml::from_str(&text).ok()?;
    let resolve = |key: &str| {
        yml.get(key).and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(|s| {
            let p = PathBuf::from(s);
            if p.is_absolute() {
                p
            } else {
                data_folder.join(p)
            }
        })
    };
    Some(ModelYml {
        name: yml
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        model_path: resolve("model_path")?,
        mmproj_path: resolve("mmproj_path"),
    })
}

/// Canonical files and folders Jane's own models already point at.
pub(crate) fn imported_paths(jane_data: &Path) -> HashSet<PathBuf> {
    let mut out = HashSet::new();
    for engine in ["llamacpp", "mlx"] {
        for dir in model_dirs(&jane_data.join(engine).join("models")) {
            let Some(cfg) = read_model_yml(&dir.join("model.yml"), jane_data) else {
                continue;
            };
            if let Ok(c) = cfg.model_path.canonicalize() {
                // An MLX model may name its weights file; its folder is what a scan finds.
                if engine == "mlx" && c.is_file() {
                    if let Some(parent) = c.parent() {
                        out.insert(parent.to_path_buf());
                    }
                }
                out.insert(c);
            }
            // A vision model's projector is Jane's too: other engines are
            // handed it along with the weights.
            if let Some(c) = cfg.mmproj_path.and_then(|p| p.canonicalize().ok()) {
                out.insert(c);
            }
        }
    }
    out
}

/// Weight sizes of Jane's own models: the GGUF file, or an MLX folder's
/// safetensors (see [`Scanner::imported_sizes`]).
pub(crate) fn imported_sizes(jane_data: &Path) -> HashSet<u64> {
    let mut out = HashSet::new();
    for engine in ["llamacpp", "mlx"] {
        for dir in model_dirs(&jane_data.join(engine).join("models")) {
            let Some(cfg) = read_model_yml(&dir.join("model.yml"), jane_data) else {
                continue;
            };
            let size = if cfg.model_path.is_dir() {
                dir_safetensors_size(&cfg.model_path)
            } else if engine == "mlx" {
                cfg.model_path.parent().map(dir_safetensors_size).unwrap_or(0)
            } else {
                fs::metadata(&cfg.model_path).map(|m| m.len()).unwrap_or(0)
            };
            if size > 0 {
                out.insert(size);
            }
        }
    }
    out
}

/// GGUF tensor count from the header, None when the file is not GGUF (v2+).
pub(crate) fn gguf_tensor_count(path: &Path) -> Option<u64> {
    let mut header = [0u8; 16];
    fs::File::open(path).ok()?.read_exact(&mut header).ok()?;
    if &header[0..4] != b"GGUF" {
        return None;
    }
    let version = u32::from_le_bytes(header[4..8].try_into().ok()?);
    if version < 2 {
        return None;
    }
    Some(u64::from_le_bytes(header[8..16].try_into().ok()?))
}

fn is_projector_name(name: &str) -> bool {
    name.to_ascii_lowercase().contains("mmproj")
}

fn split_re() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| {
        regex::Regex::new(r"(?i)^(.*)-(\d{5})-of-(\d{5})\.gguf$").expect("valid split regex")
    })
}

/// `(part, total)` of a split GGUF name like `x-00001-of-00003.gguf`.
fn split_part(name: &str) -> Option<(u32, u32)> {
    let c = split_re().captures(name)?;
    Some((c[2].parse().ok()?, c[3].parse().ok()?))
}

/// The later parts of a split GGUF whose first part is `path` (none when it
/// is not a first part).
pub(crate) fn split_siblings(path: &Path) -> Vec<PathBuf> {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else { return Vec::new() };
    let Some(c) = split_re().captures(name) else { return Vec::new() };
    if &c[2] != "00001" {
        return Vec::new();
    }
    let total: u32 = c[3].parse().unwrap_or(0);
    let ext = &name[name.len() - ".gguf".len()..];
    (2..=total)
        .map(|i| path.with_file_name(format!("{}-{i:05}-of-{}{ext}", &c[1], &c[3])))
        .collect()
}

fn split_total_size(files: &[(PathBuf, String)], first: &str, total: u32) -> u64 {
    let Some(c) = split_re().captures(first) else { return 0 };
    let prefix = c[1].to_string();
    let parts: Vec<&PathBuf> = files
        .iter()
        .filter(|(_, n)| {
            split_re()
                .captures(n)
                .is_some_and(|c| c[1] == *prefix && c[3].parse::<u32>().ok() == Some(total))
        })
        .map(|(p, _)| p)
        .collect();
    // An incomplete download is not a model yet.
    if parts.len() != total as usize {
        return 0;
    }
    parts.iter().filter_map(|p| fs::metadata(p).ok()).map(|m| m.len()).sum()
}

fn gguf_stem(name: &str) -> String {
    let stem = match split_re().captures(name) {
        Some(c) => c[1].to_string(),
        None => name[..name.len() - ".gguf".len()].to_string(),
    };
    stem
}

fn file_name(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// `Org/Repo` for a path inside the Hugging Face cache (`models--Org--Repo`).
fn hf_repo_name(p: &Path) -> Option<String> {
    p.ancestors().find_map(|a| {
        let name = a.file_name()?.to_str()?;
        let rest = name.strip_prefix("models--")?;
        Some(rest.replacen("--", "/", 1))
    })
}

/// A folder holding an MLX language model: `config.json` plus safetensors
/// weights, either MLX quantization in the config or "mlx" in the folder's
/// path, and not a speech/audio/image-only model Jane's MLX server cannot chat
/// with.
fn is_mlx_dir(dir: &Path, files: &[(PathBuf, String)]) -> bool {
    let has_config = files.iter().any(|(_, n)| n == "config.json");
    let has_weights = files.iter().any(|(_, n)| n.ends_with(".safetensors"));
    if !has_config || !has_weights {
        return false;
    }
    let config = fs::read_to_string(dir.join("config.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
    if config.as_ref().is_some_and(is_non_text_model) {
        return false;
    }
    if dir.to_string_lossy().to_ascii_lowercase().contains("mlx") {
        return true;
    }
    // Plain safetensors (PyTorch/transformers) checkpoints are not MLX; an MLX
    // quantized one says so in its config.
    config.is_some_and(|v| v.get("quantization").is_some())
}

/// Speech recognition/synthesis, audio codec and image-encoder checkpoints,
/// by `model_type` and `architectures`.
fn is_non_text_model(config: &serde_json::Value) -> bool {
    let mut names: Vec<String> = Vec::new();
    if let Some(t) = config.get("model_type").and_then(|v| v.as_str()) {
        names.push(t.to_ascii_lowercase());
    }
    if let Some(a) = config.get("architectures").and_then(|v| v.as_array()) {
        names.extend(a.iter().filter_map(|v| v.as_str()).map(str::to_ascii_lowercase));
    }
    names.iter().any(|n| name_has_non_text_marker(n))
}

const NON_TEXT_MARKERS: &[&str] = &[
    "asr", "whisper", "speech", "tts", "ctc", "wav2vec", "hubert", "encodec", "vocoder", "kokoro",
    "parakeet", "clip", "siglip", "vit", "sam",
];

/// Whole words of a `qwen3_asr`-style name match a marker (so "vit" does not
/// match "gravity"); a glued architecture name like
/// `qwen3asrforconditionalgeneration` matches where the model's own name ends
/// at its `for…` suffix, or where that suffix begins (`…forctc`, `…fortts`).
fn name_has_non_text_marker(name: &str) -> bool {
    name.split(|c: char| !c.is_ascii_alphabetic())
        .filter(|w| !w.is_empty())
        .any(|w| {
            if NON_TEXT_MARKERS.contains(&w) {
                return true;
            }
            w.find("for").is_some_and(|i| {
                let (head, tail) = (&w[..i], &w[i + 3..]);
                NON_TEXT_MARKERS
                    .iter()
                    .any(|m| head.ends_with(m) || tail.starts_with(m))
            })
        })
}

fn dir_safetensors_size(dir: &Path) -> u64 {
    fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.file_name().to_string_lossy().ends_with(".safetensors"))
                .filter_map(|e| fs::metadata(e.path()).ok())
                .map(|m| m.len())
                .sum()
        })
        .unwrap_or(0)
}

/// Digests of the model weights and vision projector layers of a manifest.
fn ollama_manifest_layers(path: &Path) -> Option<(String, Option<String>)> {
    let meta = fs::metadata(path).ok()?;
    if meta.len() > 1024 * 1024 {
        return None;
    }
    let v: serde_json::Value = serde_json::from_str(&fs::read_to_string(path).ok()?).ok()?;
    let layers = v.get("layers")?.as_array()?;
    let digest_of = |media: &str| {
        layers
            .iter()
            .find(|l| l.get("mediaType").and_then(|m| m.as_str()) == Some(media))
            .and_then(|l| l.get("digest")?.as_str().map(str::to_string))
    };
    let model = digest_of("application/vnd.ollama.image.model")?;
    // Digests are `sha256:<hex>`; anything else must not become a path.
    let valid = |d: &str| {
        d.strip_prefix("sha256:")
            .is_some_and(|h| !h.is_empty() && h.chars().all(|c| c.is_ascii_hexdigit()))
    };
    if !valid(&model) {
        return None;
    }
    let projector = digest_of("application/vnd.ollama.image.projector").filter(|d| valid(d));
    Some((model, projector))
}

/// `name:tag` for the default registry's library, else `host/ns/name:tag`.
fn ollama_model_name(manifests: &Path, manifest: &Path) -> String {
    let rel: Vec<String> = manifest
        .strip_prefix(manifests)
        .map(|r| r.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect())
        .unwrap_or_default();
    match rel.as_slice() {
        [host, ns, name, tag] if host == "registry.ollama.ai" && ns == "library" => {
            format!("{name}:{tag}")
        }
        [host, ns, name, tag] if host == "registry.ollama.ai" => format!("{ns}/{name}:{tag}"),
        [rest @ .., tag] if !rest.is_empty() => format!("{}:{tag}", rest.join("/")),
        _ => file_name(manifest),
    }
}

/// Upstream Jan's data folder: the one its `settings.json` names (users can
/// move it), else its default `<app dir>/data`.
fn upstream_jan_data_folder(app_dir: &Path) -> PathBuf {
    fs::read_to_string(app_dir.join("settings.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v.get("data_folder")?.as_str().map(PathBuf::from))
        .filter(|p| p.is_absolute() && p.is_dir())
        .unwrap_or_else(|| app_dir.join("data"))
}

/// Folders other apps keep models in, by source, plus how deep to look.
/// The Hugging Face hub cache (`HF_HUB_CACHE`, `$HF_HOME/hub`, or the default).
pub(crate) fn hf_hub_root(home: &Path) -> PathBuf {
    std::env::var_os("HF_HUB_CACHE")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HF_HOME").map(|h| PathBuf::from(h).join("hub")))
        .unwrap_or_else(|| home.join(".cache").join("huggingface").join("hub"))
}

/// Ollama's models folder (`OLLAMA_MODELS` or `~/.ollama/models`).
pub(crate) fn ollama_models_root(home: &Path) -> PathBuf {
    std::env::var_os("OLLAMA_MODELS")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".ollama").join("models"))
}

fn known_roots(home: &Path, lmstudio_models: PathBuf) -> Vec<(PathBuf, usize, FoundSource)> {
    let mut roots = Vec::new();
    roots.push((hf_hub_root(home), 6, FoundSource::Huggingface));
    roots.push((lmstudio_models, 5, FoundSource::Lmstudio));
    for base in [crate::core::app::paths::data_dir(), dirs::data_local_dir()]
        .into_iter()
        .flatten()
    {
        roots.push((base.join("nomic.ai").join("GPT4All"), 2, FoundSource::Gpt4all));
    }
    // Caches tools and scripts download into, then the user's own folders.
    roots.push((home.join(".cache"), 4, FoundSource::Folder));
    roots.push((home.to_path_buf(), 3, FoundSource::Folder));
    roots
}

/// Home folders macOS guards with a privacy prompt (TCC). An automatic scan
/// that reads them blocks on "Jane would like to access your Desktop folder"
/// until the user answers, once per folder, on merely opening a page; models
/// there are found when the user picks the folder (the picker grants access).
pub fn privacy_protected_dirs(home: &Path) -> Vec<PathBuf> {
    if cfg!(target_os = "macos") {
        ["Desktop", "Documents", "Downloads"].iter().map(|d| home.join(d)).collect()
    } else {
        Vec::new()
    }
}

/// Runs the whole scan. `extra_dirs` are folders the user picked; they are
/// searched deeper than the automatic locations.
pub fn scan_machine(home: &Path, jane_data: &Path, extra_dirs: &[PathBuf]) -> (Vec<FoundModel>, bool) {
    let mut scanner = Scanner::new(
        MIN_MODEL_BYTES,
        imported_paths(jane_data),
        vec![jane_data.to_path_buf()],
    );
    scanner.protect(privacy_protected_dirs(home));
    scanner.set_imported_sizes(imported_sizes(jane_data));
    // Named sources first: they give the best names for a file also reached
    // through a generic folder walk.
    if let Some(app_dir) = crate::core::app::paths::data_dir().map(|d| d.join("Jan")) {
        scanner.scan_jan_data(&upstream_jan_data_folder(&app_dir));
    }
    scanner.scan_ollama(&ollama_models_root(home));
    for dir in extra_dirs {
        scanner.scan_tree(dir, 8, FoundSource::Folder);
    }
    for (root, depth, source) in known_roots(home, super::commands::lmstudio_models_root(home)) {
        scanner.scan_tree(&root, depth, source);
    }
    let truncated = scanner.truncated;
    (scanner.into_found(), truncated)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A minimal GGUF v3 header with `tensors` tensors, padded to `len` bytes.
    fn gguf(path: &Path, tensors: u64, len: usize) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut b = Vec::with_capacity(len.max(24));
        b.extend_from_slice(b"GGUF");
        b.extend_from_slice(&3u32.to_le_bytes());
        b.extend_from_slice(&tensors.to_le_bytes());
        b.extend_from_slice(&0u64.to_le_bytes());
        b.resize(len.max(24), 0);
        fs::write(path, b).unwrap();
    }

    fn names(found: &[FoundModel]) -> Vec<String> {
        let mut n: Vec<String> = found.iter().map(|f| f.name.clone()).collect();
        n.sort();
        n
    }

    #[test]
    fn reads_gguf_headers_and_rejects_other_files() {
        let dir = tempfile::tempdir().unwrap();
        gguf(&dir.path().join("a.gguf"), 7, 64);
        gguf(&dir.path().join("vocab.gguf"), 0, 64);
        fs::write(dir.path().join("fake.gguf"), b"not a gguf file at all").unwrap();
        assert_eq!(gguf_tensor_count(&dir.path().join("a.gguf")), Some(7));
        assert_eq!(gguf_tensor_count(&dir.path().join("vocab.gguf")), Some(0));
        assert_eq!(gguf_tensor_count(&dir.path().join("fake.gguf")), None);
    }

    #[test]
    fn finds_ggufs_pairs_projectors_and_skips_vocab_and_split_tails() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        gguf(&root.join("models/qwen/Qwen3-8B-Q4_K_M.gguf"), 10, 2000);
        gguf(&root.join("models/vl/Vision-Q4.gguf"), 10, 2000);
        gguf(&root.join("models/vl/mmproj-F16.gguf"), 5, 500);
        gguf(&root.join("llama.cpp/models/ggml-vocab-llama.gguf"), 0, 2000);
        gguf(&root.join("big/Big-00001-of-00002.gguf"), 10, 1500);
        gguf(&root.join("big/Big-00002-of-00002.gguf"), 10, 1500);
        gguf(&root.join("partial/Half-00001-of-00003.gguf"), 10, 1500);
        gguf(&root.join("tiny/tiny.gguf"), 10, 100);

        let mut s = Scanner::new(1000, HashSet::new(), vec![]);
        s.scan_tree(root, 4, FoundSource::Folder);
        let found = s.into_found();
        assert_eq!(names(&found), vec!["Big", "Qwen3-8B-Q4_K_M", "Vision-Q4"]);
        let vision = found.iter().find(|f| f.name == "Vision-Q4").unwrap();
        assert!(vision.mmproj_path.as_deref().unwrap().ends_with("mmproj-F16.gguf"));
        let big = found.iter().find(|f| f.name == "Big").unwrap();
        assert_eq!(big.size_bytes, 3000);
        assert!(big.path.ends_with("Big-00001-of-00002.gguf"));
    }

    #[test]
    fn names_hugging_face_cache_entries_by_repo_and_lists_a_blob_once() {
        let dir = tempfile::tempdir().unwrap();
        let hub = dir.path().join("hub");
        let blob = hub.join("models--unsloth--Qwen3-GGUF/blobs/abc");
        gguf(&blob, 10, 2000);
        for rev in ["rev1", "rev2"] {
            let snap = hub.join(format!("models--unsloth--Qwen3-GGUF/snapshots/{rev}"));
            fs::create_dir_all(&snap).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(&blob, snap.join("Qwen3-Q4_K_M.gguf")).unwrap();
            #[cfg(windows)]
            fs::copy(&blob, snap.join("Qwen3-Q4_K_M.gguf")).unwrap();
        }
        let mut s = Scanner::new(1000, HashSet::new(), vec![]);
        s.scan_tree(&hub, 6, FoundSource::Huggingface);
        let found = s.into_found();
        if cfg!(unix) {
            assert_eq!(found.len(), 1, "{found:?}");
        }
        assert_eq!(found[0].name, "unsloth/Qwen3-GGUF/Qwen3-Q4_K_M");
        assert_eq!(found[0].source, FoundSource::Huggingface);
    }

    #[test]
    fn finds_mlx_folders_but_not_plain_safetensors_checkpoints() {
        let dir = tempfile::tempdir().unwrap();
        let mlx = dir.path().join("models--mlx-community--Qwen3-4B-4bit/snapshots/r");
        fs::create_dir_all(&mlx).unwrap();
        fs::write(mlx.join("config.json"), "{}").unwrap();
        fs::write(mlx.join("model.safetensors"), vec![0u8; 2000]).unwrap();
        let quant = dir.path().join("my-quant");
        fs::create_dir_all(&quant).unwrap();
        fs::write(quant.join("config.json"), r#"{"quantization":{"bits":4}}"#).unwrap();
        fs::write(quant.join("model.safetensors"), vec![0u8; 2000]).unwrap();
        let torch = dir.path().join("bert");
        fs::create_dir_all(&torch).unwrap();
        fs::write(torch.join("config.json"), r#"{"architectures":["Bert"]}"#).unwrap();
        fs::write(torch.join("model.safetensors"), vec![0u8; 2000]).unwrap();

        let mut s = Scanner::new(1000, HashSet::new(), vec![]);
        s.scan_tree(dir.path(), 4, FoundSource::Folder);
        let found = s.into_found();
        assert_eq!(names(&found), vec!["mlx-community/Qwen3-4B-4bit", "my-quant"]);
        assert!(found.iter().all(|f| f.format == FoundFormat::Mlx));
    }

    #[test]
    fn skips_speech_and_image_encoder_mlx_folders() {
        let dir = tempfile::tempdir().unwrap();
        let model = |name: &str, cfg: &str| {
            let d = dir.path().join(name);
            fs::create_dir_all(&d).unwrap();
            fs::write(d.join("config.json"), cfg).unwrap();
            fs::write(d.join("model.safetensors"), vec![0u8; 2000]).unwrap();
        };
        model(
            "Qwen3-ASR-1.7B-mlx",
            r#"{"model_type":"qwen3_asr","architectures":["Qwen3ASRForConditionalGeneration"]}"#,
        );
        model("whisper-mlx", r#"{"model_type":"whisper"}"#);
        model("Kokoro-82M-mlx", r#"{"architectures":["KokoroForTTS"]}"#);
        model("gravity-chat-mlx", r#"{"model_type":"gravity","architectures":["GravityForCausalLM"]}"#);
        model("samba-mlx", r#"{"model_type":"samba"}"#);
        model("Qwen3-VL-mlx", r#"{"model_type":"qwen3_vl","architectures":["Qwen3VLForConditionalGeneration"]}"#);

        let mut s = Scanner::new(1000, HashSet::new(), vec![]);
        s.scan_tree(dir.path(), 2, FoundSource::Folder);
        assert_eq!(
            names(&s.into_found()),
            vec!["Qwen3-VL-mlx", "gravity-chat-mlx", "samba-mlx"]
        );
    }

    #[test]
    fn reads_ollama_manifests_with_their_tags() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        gguf(&root.join("blobs/sha256-aaaa"), 10, 2000);
        gguf(&root.join("blobs/sha256-bbbb"), 4, 2000);
        let manifest = |path: &str, model: &str, projector: Option<&str>| {
            let mut layers = vec![serde_json::json!({
                "mediaType": "application/vnd.ollama.image.model", "digest": model
            })];
            if let Some(p) = projector {
                layers.push(serde_json::json!({
                    "mediaType": "application/vnd.ollama.image.projector", "digest": p
                }));
            }
            let p = root.join("manifests").join(path);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, serde_json::json!({ "layers": layers }).to_string()).unwrap();
        };
        manifest("registry.ollama.ai/library/qwen3/8b", "sha256:aaaa", Some("sha256:bbbb"));
        manifest("registry.ollama.ai/library/evil/latest", "sha256:../../etc/passwd", None);
        manifest("registry.ollama.ai/library/gone/latest", "sha256:cccc", None);

        let mut s = Scanner::new(1000, HashSet::new(), vec![]);
        s.scan_ollama(root);
        let found = s.into_found();
        assert_eq!(names(&found), vec!["qwen3:8b"]);
        assert!(found[0].mmproj_path.as_deref().unwrap().ends_with("sha256-bbbb"));
    }

    #[test]
    fn reads_jan_model_yml_and_marks_what_jane_already_has() {
        let dir = tempfile::tempdir().unwrap();
        let jan = dir.path().join("Jan/data");
        let jane = dir.path().join("Jane/data");
        gguf(&jan.join("llamacpp/models/Jan-v3/model.gguf"), 10, 2100);
        fs::write(
            jan.join("llamacpp/models/Jan-v3/model.yml"),
            "model_path: llamacpp/models/Jan-v3/model.gguf\nname: Jan-v3\n",
        )
        .unwrap();
        let external = dir.path().join("elsewhere/Other.gguf");
        gguf(&external, 10, 2000);
        fs::create_dir_all(jane.join("llamacpp/models/Other")).unwrap();
        fs::write(
            jane.join("llamacpp/models/Other/model.yml"),
            format!("model_path: {}\n", external.display()),
        )
        .unwrap();

        // Jane's own copy of a model Jan also has: same bytes, other file.
        gguf(&jane.join("llamacpp/models/Mini/model.gguf"), 3, 1234);
        fs::write(
            jane.join("llamacpp/models/Mini/model.yml"),
            "model_path: llamacpp/models/Mini/model.gguf\n",
        )
        .unwrap();
        gguf(&jan.join("llamacpp/models/mini/model.gguf"), 3, 1234);
        fs::write(
            jan.join("llamacpp/models/mini/model.yml"),
            "model_path: llamacpp/models/mini/model.gguf\nname: Mini\n",
        )
        .unwrap();

        let mut s = Scanner::new(1000, imported_paths(&jane), vec![jane.clone()]);
        s.set_imported_sizes(imported_sizes(&jane));
        s.scan_jan_data(&jan);
        s.scan_tree(&dir.path().join("elsewhere"), 2, FoundSource::Folder);
        s.scan_tree(&jane, 4, FoundSource::Folder); // Jane's own folder is skipped
        let found = s.into_found();
        assert_eq!(names(&found), vec!["Jan-v3", "Mini", "Other"]);
        assert!(found.iter().find(|f| f.name == "Mini").unwrap().already_imported);
        assert!(!found.iter().find(|f| f.name == "Jan-v3").unwrap().already_imported);
        assert!(found.iter().find(|f| f.name == "Other").unwrap().already_imported);
        // New ones sort first.
        assert_eq!(found[0].name, "Jan-v3");
    }

    #[test]
    fn does_not_enter_protected_folders_unless_picked() {
        let dir = tempfile::tempdir().unwrap();
        let docs = dir.path().join("Documents");
        gguf(&docs.join("models/a.gguf"), 10, 2000);
        gguf(&dir.path().join("models/b.gguf"), 10, 2000);
        let mut s = Scanner::new(1000, HashSet::new(), vec![]);
        s.protect(vec![docs.clone()]);
        s.scan_tree(dir.path(), 4, FoundSource::Folder);
        assert_eq!(names(&s.found), vec!["b"]);
        // Picked by the user: searched.
        s.scan_tree(&docs, 4, FoundSource::Folder);
        assert_eq!(names(&s.into_found()), vec!["a", "b"]);
    }

    #[test]
    fn protects_desktop_documents_downloads_on_macos() {
        let home = Path::new("/Users/x");
        let p = privacy_protected_dirs(home);
        if cfg!(target_os = "macos") {
            assert!(p.contains(&home.join("Desktop")));
            assert!(p.contains(&home.join("Documents")));
            assert!(p.contains(&home.join("Downloads")));
        } else {
            assert!(p.is_empty());
        }
    }

    #[test]
    fn finds_nested_model_ids_like_the_engines_do() {
        let dir = tempfile::tempdir().unwrap();
        let jane = dir.path().join("Jane/data");
        let external = dir.path().join("ext/Nested.gguf");
        gguf(&external, 10, 2000);
        let yml = jane.join("llamacpp/models/unsloth/Qwen3-4B-GGUF/model.yml");
        fs::create_dir_all(yml.parent().unwrap()).unwrap();
        fs::write(&yml, format!("model_path: {}\n", external.display())).unwrap();
        // A model folder's own subfolders are not separate models.
        fs::create_dir_all(jane.join("llamacpp/models/unsloth/Qwen3-4B-GGUF/x")).unwrap();
        fs::write(
            jane.join("llamacpp/models/unsloth/Qwen3-4B-GGUF/x/model.yml"),
            "model_path: /nope\n",
        )
        .unwrap();

        let dirs = model_dirs(&jane.join("llamacpp/models"));
        assert_eq!(dirs, vec![yml.parent().unwrap().to_path_buf()]);
        assert!(imported_paths(&jane).contains(&external.canonicalize().unwrap()));
        assert!(imported_sizes(&jane).contains(&2000));
    }

    #[test]
    fn a_vision_models_projector_is_jane_known() {
        let dir = tempfile::tempdir().unwrap();
        let jane = dir.path().join("Jane/data");
        let model_dir = jane.join("llamacpp/models/org/Vision-GGUF");
        gguf(&model_dir.join("model.gguf"), 10, 2000);
        gguf(&model_dir.join("mmproj.gguf"), 5, 900);
        fs::write(
            model_dir.join("model.yml"),
            "model_path: llamacpp/models/org/Vision-GGUF/model.gguf\n\
             mmproj_path: llamacpp/models/org/Vision-GGUF/mmproj.gguf\n",
        )
        .unwrap();
        let known = imported_paths(&jane);
        assert!(known.contains(&model_dir.join("model.gguf").canonicalize().unwrap()));
        assert!(known.contains(&model_dir.join("mmproj.gguf").canonicalize().unwrap()));
        // The projector is not a model of its own: sizes stay the weights'.
        assert!(!imported_sizes(&jane).contains(&900));
    }

    #[test]
    fn follows_upstream_jans_moved_data_folder() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("Jan");
        fs::create_dir_all(&app).unwrap();
        assert_eq!(upstream_jan_data_folder(&app), app.join("data"));
        let moved = dir.path().join("elsewhere/jan-data");
        fs::create_dir_all(&moved).unwrap();
        fs::write(
            app.join("settings.json"),
            serde_json::json!({ "data_folder": moved }).to_string(),
        )
        .unwrap();
        assert_eq!(upstream_jan_data_folder(&app), moved);
        // A setting naming a missing folder falls back to the default.
        fs::write(app.join("settings.json"), r#"{"data_folder":"/no/such/dir"}"#).unwrap();
        assert_eq!(upstream_jan_data_folder(&app), app.join("data"));
    }

    #[test]
    fn skips_hidden_and_heavy_directories() {
        let dir = tempfile::tempdir().unwrap();
        gguf(&dir.path().join(".hidden/a.gguf"), 10, 2000);
        gguf(&dir.path().join("node_modules/pkg/b.gguf"), 10, 2000);
        gguf(&dir.path().join("ok/c.gguf"), 10, 2000);
        let mut s = Scanner::new(1000, HashSet::new(), vec![]);
        s.scan_tree(dir.path(), 4, FoundSource::Folder);
        assert_eq!(names(&s.into_found()), vec!["c"]);
    }
}

#[cfg(test)]
mod machine {
    /// Read-only scan of the developer's real machine:
    /// `cargo test --lib scan_this_machine -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn scan_this_machine() {
        let home = dirs::home_dir().unwrap();
        let jane = crate::core::app::commands::resolve_jan_data_folder();
        let t = std::time::Instant::now();
        let (found, truncated) = super::scan_machine(&home, &jane, &[]);
        for f in &found {
            println!(
                "{:?}\t{:?}\t{:>6} MB\timported={}\t{}\t{}\tmmproj={:?}",
                f.format,
                f.source,
                f.size_bytes / 1_000_000,
                f.already_imported,
                f.name,
                f.path,
                f.mmproj_path
            );
        }
        println!("{} models in {:?}, truncated={truncated}", found.len(), t.elapsed());
    }
}
