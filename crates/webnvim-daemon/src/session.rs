use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::net::UnixStream;
use tokio::process::{Child, Command};
use tokio::sync::Mutex;
use tracing::debug;
use webnvim_protocol::{DEFAULT_COLS, DEFAULT_ROWS, SessionInfo, SessionMode, WEBNVIM_ENV_VAR};

use crate::lua_runtime::LuaRuntime;

#[derive(Debug, Clone)]
pub struct NvimSessionConfig {
    pub nvim_bin: PathBuf,
    pub clean_nvim: bool,
    pub xdg_config_home: Option<PathBuf>,
    pub workdir: Option<PathBuf>,
    pub initial_file: Option<PathBuf>,
}

impl Default for NvimSessionConfig {
    fn default() -> Self {
        Self {
            nvim_bin: PathBuf::from("nvim"),
            clean_nvim: false,
            xdg_config_home: None,
            workdir: None,
            initial_file: None,
        }
    }
}

pub struct NvimSession {
    pub id: String,
    pub socket_path: PathBuf,
    pub pid: u32,
    pub workdir: PathBuf,
    _socket_dir: TempDir,
    _isolated_state_dir: Option<TempDir>,
    _lua_runtime: Arc<LuaRuntime>,
    child: Mutex<Child>,
}

impl NvimSession {
    /// Spawns `nvim --headless --listen <unix_socket>` with a fresh extracted Lua runtime
    /// and waits until its RPC socket accepts connections.
    pub async fn spawn(id: impl Into<String>, config: &NvimSessionConfig) -> Result<Self> {
        let lua_runtime = Arc::new(LuaRuntime::extract()?);
        Self::spawn_with_runtime(id, config, lua_runtime).await
    }

    /// Spawns `nvim --headless --listen <unix_socket>` sharing a daemon-managed Lua runtime.
    pub async fn spawn_with_runtime(
        id: impl Into<String>,
        config: &NvimSessionConfig,
        lua_runtime: Arc<LuaRuntime>,
    ) -> Result<Self> {
        let id = id.into();
        let socket_dir = TempDir::new().context("create temp dir for nvim socket")?;
        let socket_path = socket_dir.path().join("nvim.sock");

        let mut cmd = Command::new(&config.nvim_bin);
        cmd.arg("--headless")
            .arg("--listen")
            .arg(&socket_path)
            .arg("--cmd")
            .arg(lua_runtime.rtp_cmd())
            .env(WEBNVIM_ENV_VAR, "1");

        if config.clean_nvim {
            cmd.arg("--clean");
        }

        let mut isolated_state_dir = None;
        if let Some(xdg) = &config.xdg_config_home {
            cmd.env("XDG_CONFIG_HOME", xdg);
            let state_dir = TempDir::new().context("create isolated xdg state dir")?;
            cmd.env("XDG_STATE_HOME", state_dir.path());
            cmd.env("XDG_DATA_HOME", state_dir.path());
            cmd.env("XDG_CACHE_HOME", state_dir.path());
            isolated_state_dir = Some(state_dir);
        }

        let workdir = match &config.workdir {
            Some(dir) => dir.clone(),
            None => std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
        };
        cmd.current_dir(&workdir);

        if let Some(file) = &config.initial_file {
            cmd.arg(file);
        }

        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd
            .spawn()
            .with_context(|| format!("failed to spawn {:?}", config.nvim_bin))?;
        let pid = child.id().unwrap_or(0);

        if let Some(stderr) = child.stderr.take() {
            let session_id = id.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    debug!(session_id = %session_id, nvim_stderr = %line);
                }
            });
        }

        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if socket_path.exists() {
                if let Ok(stream) = UnixStream::connect(&socket_path).await {
                    drop(stream);
                    break;
                }
            }
            if let Some(status) = child.try_wait().context("poll nvim child")? {
                bail!("nvim exited prematurely with status {status}");
            }
            if Instant::now() >= deadline {
                let _ = child.kill().await;
                bail!("timed out waiting for nvim RPC socket at {:?}", socket_path);
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        Ok(Self {
            id,
            socket_path,
            pid,
            workdir,
            _socket_dir: socket_dir,
            _isolated_state_dir: isolated_state_dir,
            _lua_runtime: lua_runtime,
            child: Mutex::new(child),
        })
    }

    pub async fn connect(&self) -> Result<UnixStream> {
        UnixStream::connect(&self.socket_path)
            .await
            .with_context(|| format!("connect to nvim socket {:?}", self.socket_path))
    }

    pub fn info(&self) -> SessionInfo {
        SessionInfo {
            id: self.id.clone(),
            title: "Neovim".to_string(),
            cwd: self.workdir.display().to_string(),
            mode: SessionMode::Normal,
            pid: Some(self.pid),
            cols: DEFAULT_COLS,
            rows: DEFAULT_ROWS,
            pinned: false,
            active: true,
        }
    }

    pub async fn shutdown(&self) {
        let mut child = self.child.lock().await;
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
}

pub struct SessionManager {
    _lua_runtime: Arc<LuaRuntime>,
    default_session: Arc<NvimSession>,
}

impl SessionManager {
    pub async fn new_single(config: &NvimSessionConfig) -> Result<Self> {
        let lua_runtime = Arc::new(LuaRuntime::extract()?);
        let session =
            NvimSession::spawn_with_runtime("default", config, Arc::clone(&lua_runtime)).await?;
        Ok(Self {
            _lua_runtime: lua_runtime,
            default_session: Arc::new(session),
        })
    }

    pub fn default_session(&self) -> Arc<NvimSession> {
        Arc::clone(&self.default_session)
    }

    pub fn get_session(&self, id: &str) -> Option<Arc<NvimSession>> {
        if id == self.default_session.id || id == "default" {
            Some(Arc::clone(&self.default_session))
        } else {
            None
        }
    }

    pub fn list_sessions(&self) -> Vec<SessionInfo> {
        vec![self.default_session.info()]
    }

    pub async fn shutdown_all(&self) {
        self.default_session.shutdown().await;
    }
}
