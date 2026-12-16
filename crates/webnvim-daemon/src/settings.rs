use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::Context;
use tempfile::NamedTempFile;
use tokio::sync::RwLock;
use webnvim_protocol::ServerSettings;

/// Returns the default user config file path when `--config` / `WEBNVIM_CONFIG` is omitted.
pub fn default_config_path() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("webnvim").join("settings.json");
        }
    }
    if let Ok(home) = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")) {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join(".config")
                .join("webnvim")
                .join("settings.json");
        }
    }
    PathBuf::from("webnvim-settings.json")
}

#[derive(Debug)]
pub enum SettingsError {
    Validation(String),
    Io(anyhow::Error),
}

impl From<anyhow::Error> for SettingsError {
    fn from(err: anyhow::Error) -> Self {
        Self::Io(err)
    }
}

/// Thread-safe, disk-backed store for `ServerSettings`.
pub struct SettingsStore {
    path: PathBuf,
    inner: RwLock<ServerSettings>,
}

impl SettingsStore {
    /// Loads settings from `path` if present (failing fast on malformed/invalid files),
    /// or initializes defaults when the file does not exist yet.
    pub fn load_or_default(path: impl Into<PathBuf>) -> anyhow::Result<Self> {
        let path = path.into();
        let settings = if path.exists() {
            let raw = std::fs::read_to_string(&path)
                .with_context(|| format!("failed to read settings file {}", path.display()))?;
            let parsed: ServerSettings = serde_json::from_str(&raw)
                .with_context(|| format!("failed to parse settings file {}", path.display()))?;
            let normalized = parsed.normalized();
            normalized.validate().map_err(|msg| {
                anyhow::anyhow!("invalid settings in {}: {msg}", path.display())
            })?;
            normalized
        } else {
            let defaults = ServerSettings::default();
            defaults
                .validate()
                .map_err(|msg| anyhow::anyhow!("default server settings invalid: {msg}"))?;
            defaults
        };

        Ok(Self {
            path,
            inner: RwLock::new(settings),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub async fn get(&self) -> ServerSettings {
        self.inner.read().await.clone()
    }

    /// Validates `next`, persists it atomically to disk, and updates the in-memory snapshot.
    pub async fn update(&self, next: ServerSettings) -> Result<ServerSettings, SettingsError> {
        let normalized = next.normalized();
        normalized.validate().map_err(SettingsError::Validation)?;

        let mut guard = self.inner.write().await;
        persist_atomic(&self.path, &normalized)?;
        *guard = normalized.clone();
        Ok(normalized)
    }
}

fn persist_atomic(path: &Path, settings: &ServerSettings) -> anyhow::Result<()> {
    let parent_dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent_dir).with_context(|| {
        format!(
            "failed to create parent directory {}",
            parent_dir.display()
        )
    })?;

    let mut payload = serde_json::to_vec_pretty(settings).context("serialize server settings")?;
    payload.push(b'\n');

    let mut tmp = NamedTempFile::new_in(parent_dir).context("create temp settings file")?;
    tmp.write_all(&payload).context("write temp settings file")?;
    tmp.as_file()
        .sync_all()
        .context("sync temp settings file")?;
    tmp.persist(path)
        .map_err(|err| anyhow::anyhow!("persist settings file {}: {}", path.display(), err.error))?;
    Ok(())
}
