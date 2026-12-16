use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use bytes::{BufMut, BytesMut};
use rmpv::Value;
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::net::UnixStream;
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, RwLock, watch};
use tracing::{debug, warn};
use webnvim_protocol::{
    CreateSessionRequest, DEFAULT_COLS, DEFAULT_ROWS, NOTIFY_PREVIEW, NVIM_EXEC_LUA,
    SessionBufferInfo, SessionInfo, SessionMode, UpdateSessionRequest, WEBNVIM_ENV_VAR,
    validate_existing_dir,
};

use crate::file_service::normalized_rel_string;
use crate::image_service::SessionImageRegistry;
use crate::lua_runtime::LuaRuntime;
use crate::path_guard::{canonicalize_root, resolve_candidate_within_canon_root};
use crate::preview_service::PreviewHub;
use crate::rpc_bridge::{call_rpc_request, decode_rpc_notification, next_msgpack_frame_len};
use crate::settings::SettingsStore;

const DEFAULT_SESSION_ID: &str = "default";
const PROBE_TIMEOUT: Duration = Duration::from_millis(500);
const LUA_STATE_PROBE: &str = r#"
local dirty = false
for _, buf in ipairs(vim.api.nvim_list_bufs()) do
  if vim.api.nvim_buf_is_loaded(buf) and vim.bo[buf].modified then
    dirty = true
    break
  end
end
return { dirty, vim.api.nvim_get_mode().mode, vim.fn.getcwd() }
"#;
const LUA_LIST_BUFFERS: &str = r#"
local cur_buf = vim.api.nvim_get_current_buf()
local out = {}
for _, buf in ipairs(vim.api.nvim_list_bufs()) do
  local listed = vim.bo[buf].buflisted
  local loaded = vim.api.nvim_buf_is_loaded(buf)
  if listed or buf == cur_buf then
    local name = vim.api.nvim_buf_get_name(buf)
    table.insert(out, {
      buf,
      name,
      listed,
      loaded,
      vim.bo[buf].modified,
      buf == cur_buf,
    })
  end
end
return out
"#;
const LUA_OPEN_OR_SWITCH: &str = r#"
local mode, arg = ...
if mode == 'buffer' and not vim.api.nvim_buf_is_valid(arg) then
  return false
end
local win = vim.api.nvim_get_current_win()
if vim.api.nvim_win_get_config(win).relative ~= '' then
  for _, w in ipairs(vim.api.nvim_list_wins()) do
    if vim.api.nvim_win_get_config(w).relative == '' then
      vim.api.nvim_set_current_win(w)
      break
    end
  end
end
if vim.fn.mode(1) ~= 'n' then
  vim.cmd('stopinsert')
  if vim.fn.mode(1) ~= 'n' then
    vim.api.nvim_feedkeys(
      vim.api.nvim_replace_termcodes('<C-\\><C-n>', true, false, true),
      'nx',
      false
    )
  end
end
if mode == 'buffer' then
  vim.api.nvim_set_current_buf(arg)
else
  vim.cmd.edit(vim.fn.fnameescape(arg))
end
return true
"#;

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

/// Configuration for the background ephemeral session TTL reaper.
#[derive(Debug, Clone, Copy)]
pub struct ReaperConfig {
    /// How frequently the reaper scans detached ephemeral sessions.
    pub poll_interval: Duration,
    /// Optional TTL override used by tests; when `None`, reads `ServerSettings.ephemeral_ttl_secs`.
    pub ttl_override: Option<Duration>,
}

impl Default for ReaperConfig {
    fn default() -> Self {
        Self {
            poll_interval: Duration::from_secs(1),
            ttl_override: None,
        }
    }
}

#[derive(Debug)]
pub enum SessionError {
    NotFound(String),
    Validation(String),
    Internal(anyhow::Error),
}

impl From<anyhow::Error> for SessionError {
    fn from(err: anyhow::Error) -> Self {
        Self::Internal(err)
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

struct SessionRuntime {
    title: String,
    cwd: String,
    mode: SessionMode,
    cols: u16,
    rows: u16,
    pinned: bool,
    active_clients: usize,
    dirty: bool,
}

#[must_use = "dropping AttachGuard releases the client attach reservation"]
pub struct AttachGuard {
    session: Arc<NvimSession>,
}

impl AttachGuard {
    pub fn session(&self) -> &Arc<NvimSession> {
        &self.session
    }
}

impl Drop for AttachGuard {
    fn drop(&mut self) {
        self.session.on_client_detach();
    }
}

pub struct NvimSession {
    pub id: String,
    pub socket_path: PathBuf,
    pub pid: u32,
    pub workdir: PathBuf,
    canonical_initial_workdir: Option<PathBuf>,
    created_seq: u64,
    pub image_registry: Arc<SessionImageRegistry>,
    _socket_dir: TempDir,
    _isolated_state_dir: Option<TempDir>,
    _lua_runtime: Arc<LuaRuntime>,
    child: Mutex<Child>,
    runtime: StdMutex<SessionRuntime>,
    epoch_origin_ms: u64,
    monotonic_origin: Instant,
    last_active_offset_us: AtomicU64,
}

impl NvimSession {
    /// Spawns `nvim --headless --listen <unix_socket>` with a fresh extracted Lua runtime
    /// and waits until its RPC socket accepts connections.
    pub async fn spawn(id: impl Into<String>, config: &NvimSessionConfig) -> Result<Self> {
        let lua_runtime = Arc::new(LuaRuntime::extract()?);
        Self::spawn_with_metadata(
            id,
            "Neovim".to_string(),
            false,
            0,
            config,
            lua_runtime,
            None,
        )
        .await
    }

    async fn spawn_with_metadata(
        id: impl Into<String>,
        title: String,
        pinned: bool,
        created_seq: u64,
        config: &NvimSessionConfig,
        lua_runtime: Arc<LuaRuntime>,
        preview_listener: Option<(Arc<PreviewHub>, Arc<SettingsStore>)>,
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

        cmd.arg("-c").arg(lua_runtime.post_init_cmd());

        if let Some(file) = &config.initial_file {
            cmd.arg("--").arg(file);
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
        let ready_stream = loop {
            if socket_path.exists() {
                if let Ok(stream) = UnixStream::connect(&socket_path).await {
                    break stream;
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
        };

        if let Some((preview_hub, settings)) = preview_listener {
            spawn_preview_rpc_listener(id.clone(), ready_stream, preview_hub, settings);
        } else {
            drop(ready_stream);
        }

        let canonical_initial_workdir = std::fs::canonicalize(&workdir).ok();
        let cwd_display = workdir.display().to_string();
        let epoch_origin_ms = now_epoch_ms();
        let monotonic_origin = Instant::now();

        Ok(Self {
            id,
            socket_path,
            pid,
            workdir,
            canonical_initial_workdir,
            created_seq,
            image_registry: Arc::new(SessionImageRegistry::default()),
            _socket_dir: socket_dir,
            _isolated_state_dir: isolated_state_dir,
            _lua_runtime: lua_runtime,
            child: Mutex::new(child),
            runtime: StdMutex::new(SessionRuntime {
                title,
                cwd: cwd_display,
                mode: SessionMode::Normal,
                cols: DEFAULT_COLS,
                rows: DEFAULT_ROWS,
                pinned,
                active_clients: 0,
                dirty: false,
            }),
            epoch_origin_ms,
            monotonic_origin,
            last_active_offset_us: AtomicU64::new(0),
        })
    }

    pub async fn connect(&self) -> Result<UnixStream> {
        UnixStream::connect(&self.socket_path)
            .await
            .with_context(|| format!("connect to nvim socket {:?}", self.socket_path))
    }

    pub fn reserve_attach(self: &Arc<Self>) -> AttachGuard {
        self.on_client_attach();
        AttachGuard {
            session: Arc::clone(self),
        }
    }

    pub fn on_client_attach(&self) {
        self.on_client_activity();
        let mut rt = self.runtime.lock().unwrap();
        rt.active_clients += 1;
    }

    pub fn on_client_activity(&self) {
        let offset_us = self.monotonic_origin.elapsed().as_micros() as u64;
        self.last_active_offset_us
            .fetch_max(offset_us, Ordering::AcqRel);
    }

    pub fn on_client_detach(&self) {
        // Refresh activity before clearing active_clients so the TTL reaper never observes
        // an inactive session with a stale idle timestamp.
        self.on_client_activity();
        let mut rt = self.runtime.lock().unwrap();
        rt.active_clients = rt.active_clients.saturating_sub(1);
    }

    pub fn set_viewport(&self, cols: u16, rows: u16) {
        self.on_client_activity();
        let mut rt = self.runtime.lock().unwrap();
        rt.cols = cols;
        rt.rows = rows;
    }

    pub fn set_title(&self, title: String) {
        let mut rt = self.runtime.lock().unwrap();
        rt.title = title;
    }

    pub fn set_pinned(&self, pinned: bool) {
        if !pinned {
            self.on_client_activity();
        }
        let mut rt = self.runtime.lock().unwrap();
        rt.pinned = pinned;
    }

    pub fn is_pinned(&self) -> bool {
        self.runtime.lock().unwrap().pinned
    }

    pub fn is_active(&self) -> bool {
        self.runtime.lock().unwrap().active_clients > 0
    }

    pub fn idle_duration(&self) -> Duration {
        let now_us = self.monotonic_origin.elapsed().as_micros() as u64;
        let last_us = self.last_active_offset_us.load(Ordering::Acquire);
        Duration::from_micros(now_us.saturating_sub(last_us))
    }

    fn last_active_at_ms(&self) -> u64 {
        let last_us = self.last_active_offset_us.load(Ordering::Acquire);
        self.epoch_origin_ms.saturating_add(last_us / 1000)
    }

    pub async fn is_alive(&self) -> bool {
        let mut child = self.child.lock().await;
        matches!(child.try_wait(), Ok(None))
    }

    /// Executes Lua inside this Neovim instance over its Unix RPC socket and returns the result.
    pub async fn exec_lua(&self, code: &str, args: Vec<Value>) -> Result<Value> {
        let mut stream = self.connect().await?;
        call_rpc_request(
            &mut stream,
            1,
            NVIM_EXEC_LUA,
            vec![Value::from(code), Value::Array(args)],
            PROBE_TIMEOUT,
        )
        .await
    }

    /// Queries Neovim via its Unix RPC socket for unsaved modified buffers, active mode, and cwd.
    pub async fn refresh_nvim_state(&self) -> Result<bool> {
        let result = self.exec_lua(LUA_STATE_PROBE, Vec::new()).await?;

        let tuple = result
            .as_array()
            .context("expected array from nvim state probe")?;
        if tuple.len() < 3 {
            bail!("unexpected probe tuple length: {}", tuple.len());
        }

        let dirty = tuple[0].as_bool().unwrap_or(false);
        let mode_str = tuple[1].as_str().unwrap_or("n");
        let nvim_cwd = tuple[2].as_str().unwrap_or("");

        let mut rt = self.runtime.lock().unwrap();
        rt.dirty = dirty;
        rt.mode = SessionMode::from_nvim_mode(mode_str);
        if !nvim_cwd.is_empty() {
            let same_initial = self.canonical_initial_workdir.as_ref().is_some_and(|init| {
                std::fs::canonicalize(nvim_cwd)
                    .ok()
                    .is_some_and(|cur| &cur == init)
            });
            rt.cwd = if same_initial {
                self.workdir.display().to_string()
            } else {
                nvim_cwd.to_string()
            };
        }
        Ok(dirty)
    }

    /// Queries open/listed buffers from this live Neovim session over its Unix RPC socket.
    pub async fn list_buffers(&self, workspace_root: &Path) -> Result<Vec<SessionBufferInfo>> {
        let result = self.exec_lua(LUA_LIST_BUFFERS, Vec::new()).await?;
        let rows = result
            .as_array()
            .context("expected array from nvim buffer list")?;

        let canon_root = canonicalize_root(workspace_root).ok();
        let mut buffers = Vec::with_capacity(rows.len());
        for row in rows {
            let Some(cols) = row.as_array() else {
                continue;
            };
            if cols.len() < 6 {
                continue;
            }
            let Some(bufnr) = cols[0].as_u64() else {
                continue;
            };
            let name = cols[1].as_str().unwrap_or("").to_string();
            let listed = cols[2].as_bool().unwrap_or(false);
            let loaded = cols[3].as_bool().unwrap_or(false);
            let modified = cols[4].as_bool().unwrap_or(false);
            let current = cols[5].as_bool().unwrap_or(false);

            let rel_path = if name.is_empty() {
                None
            } else if let Some(root) = canon_root.as_deref() {
                resolve_candidate_within_canon_root(root, Path::new(&name))
                    .ok()
                    .and_then(|canon| canon.strip_prefix(root).ok().map(normalized_rel_string))
            } else {
                None
            };

            let display_path = if name.is_empty() {
                "[No Name]".to_string()
            } else if let Some(ref rel) = rel_path {
                rel.clone()
            } else {
                name.clone()
            };

            buffers.push(SessionBufferInfo {
                bufnr,
                name,
                display_path,
                rel_path,
                listed,
                loaded,
                modified,
                current,
            });
        }
        buffers.sort_by(|a, b| b.current.cmp(&a.current).then_with(|| a.bufnr.cmp(&b.bufnr)));
        Ok(buffers)
    }

    /// Opens a canonicalized file path in this Neovim session via `:edit`.
    pub async fn open_file(&self, canonical_path: &Path) -> Result<()> {
        let target = canonical_path.to_string_lossy().into_owned();
        self.exec_lua(
            LUA_OPEN_OR_SWITCH,
            vec![Value::from("file"), Value::from(target)],
        )
        .await?;
        self.on_client_activity();
        Ok(())
    }

    /// Switches the active window in this Neovim session to `bufnr`.
    pub async fn switch_buffer(&self, bufnr: u64) -> Result<(), SessionError> {
        let switched = self
            .exec_lua(
                LUA_OPEN_OR_SWITCH,
                vec![Value::from("buffer"), Value::from(bufnr)],
            )
            .await?
            .as_bool()
            .unwrap_or(false);
        if !switched {
            return Err(SessionError::NotFound(format!("unknown buffer: {bufnr}")));
        }
        self.on_client_activity();
        Ok(())
    }

    pub fn info(&self) -> SessionInfo {
        let rt = self.runtime.lock().unwrap();
        SessionInfo {
            id: self.id.clone(),
            title: rt.title.clone(),
            cwd: rt.cwd.clone(),
            mode: rt.mode.clone(),
            pid: Some(self.pid),
            cols: rt.cols,
            rows: rt.rows,
            pinned: rt.pinned,
            active: rt.active_clients > 0,
            dirty: rt.dirty,
            last_active_at: self.last_active_at_ms(),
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
    base_config: NvimSessionConfig,
    settings: Arc<SettingsStore>,
    preview_hub: Option<Arc<PreviewHub>>,
    sessions: RwLock<HashMap<String, Arc<NvimSession>>>,
    next_seq: AtomicU64,
    shutdown_tx: watch::Sender<bool>,
}

impl SessionManager {
    pub async fn new_with_default_and_preview(
        config: &NvimSessionConfig,
        settings: Arc<SettingsStore>,
        reaper: ReaperConfig,
        preview_hub: Option<Arc<PreviewHub>>,
    ) -> Result<Arc<Self>> {
        let lua_runtime = Arc::new(LuaRuntime::extract()?);
        let mut default_cfg = config.clone();
        if default_cfg.workdir.is_none() {
            let current_settings = settings.get().await;
            default_cfg.workdir = Some(PathBuf::from(&current_settings.default_base_dir));
        }

        let default_title = derive_title(
            None,
            default_cfg.initial_file.as_deref(),
            default_cfg.workdir.as_deref(),
        );
        let listener_deps = preview_hub
            .as_ref()
            .map(|hub| (Arc::clone(hub), Arc::clone(&settings)));
        let default_session = NvimSession::spawn_with_metadata(
            DEFAULT_SESSION_ID,
            default_title,
            false,
            0,
            &default_cfg,
            Arc::clone(&lua_runtime),
            listener_deps,
        )
        .await?;

        let mut map = HashMap::new();
        map.insert(DEFAULT_SESSION_ID.to_string(), Arc::new(default_session));

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let manager = Arc::new(Self {
            _lua_runtime: lua_runtime,
            base_config: config.clone(),
            settings,
            preview_hub,
            sessions: RwLock::new(map),
            next_seq: AtomicU64::new(1),
            shutdown_tx,
        });

        spawn_reaper_task(Arc::downgrade(&manager), reaper, shutdown_rx);
        Ok(manager)
    }

    pub async fn default_session(&self) -> Option<Arc<NvimSession>> {
        self.get_session(DEFAULT_SESSION_ID).await
    }

    pub async fn reserve_default_attach(&self) -> Option<AttachGuard> {
        self.reserve_attach(DEFAULT_SESSION_ID).await
    }

    pub async fn reserve_attach(&self, id: &str) -> Option<AttachGuard> {
        let (candidate, attach_guard) = {
            let guard = self.sessions.read().await;
            let candidate = guard.get(id).cloned()?;
            let attach_guard = candidate.reserve_attach();
            (candidate, attach_guard)
        };

        if candidate.is_alive().await {
            Some(attach_guard)
        } else {
            drop(attach_guard);
            self.remove_if_same(id, &candidate).await;
            None
        }
    }

    pub async fn get_session(&self, id: &str) -> Option<Arc<NvimSession>> {
        let candidate = {
            let guard = self.sessions.read().await;
            guard.get(id).cloned()
        }?;

        if candidate.is_alive().await {
            Some(candidate)
        } else {
            self.remove_if_same(id, &candidate).await;
            None
        }
    }

    async fn refresh_live_session(&self, session: &Arc<NvimSession>) -> Option<SessionInfo> {
        if !session.is_alive().await {
            self.remove_if_same(&session.id, session).await;
            return None;
        }
        if let Err(err) = session.refresh_nvim_state().await {
            if !session.is_alive().await {
                self.remove_if_same(&session.id, session).await;
                return None;
            }
            debug!(session_id = %session.id, error = %err, "failed to refresh nvim state");
        }
        Some(session.info())
    }

    pub async fn get_session_info(&self, id: &str) -> Result<SessionInfo, SessionError> {
        let session = self
            .get_session(id)
            .await
            .ok_or_else(|| SessionError::NotFound(format!("unknown session: {id}")))?;
        self.refresh_live_session(&session)
            .await
            .ok_or_else(|| SessionError::NotFound(format!("unknown session: {id}")))
    }

    pub async fn list_sessions(&self) -> Vec<SessionInfo> {
        let mut snapshot: Vec<Arc<NvimSession>> = {
            let guard = self.sessions.read().await;
            guard.values().cloned().collect()
        };
        snapshot.sort_by_key(|s| s.created_seq);

        let probed = futures_util::future::join_all(
            snapshot
                .into_iter()
                .map(|session| async move { self.refresh_live_session(&session).await }),
        )
        .await;

        probed.into_iter().flatten().collect()
    }

    pub async fn create_session(
        &self,
        req: CreateSessionRequest,
    ) -> Result<SessionInfo, SessionError> {
        let current_settings = self.settings.get().await;
        let cwd_str = match req.cwd.as_deref().map(str::trim) {
            Some(s) if !s.is_empty() => s.to_string(),
            _ => current_settings.default_base_dir,
        };

        let cwd_path = PathBuf::from(&cwd_str);
        validate_existing_dir(&cwd_path, "cwd").map_err(SessionError::Validation)?;

        let initial_file = req
            .file
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);

        let title = derive_title(
            req.title.as_deref(),
            initial_file.as_deref(),
            Some(&cwd_path),
        );
        let pinned = req.pinned.unwrap_or(false);
        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
        let id = generate_session_id(seq);

        let spawn_cfg = NvimSessionConfig {
            nvim_bin: self.base_config.nvim_bin.clone(),
            clean_nvim: self.base_config.clean_nvim,
            xdg_config_home: self.base_config.xdg_config_home.clone(),
            workdir: Some(cwd_path),
            initial_file,
        };

        let listener_deps = self
            .preview_hub
            .as_ref()
            .map(|hub| (Arc::clone(hub), Arc::clone(&self.settings)));
        let session = Arc::new(
            NvimSession::spawn_with_metadata(
                &id,
                title,
                pinned,
                seq,
                &spawn_cfg,
                Arc::clone(&self._lua_runtime),
                listener_deps,
            )
            .await?,
        );
        let info = session.info();
        self.sessions.write().await.insert(id, session);
        Ok(info)
    }

    pub async fn update_session(
        &self,
        id: &str,
        req: UpdateSessionRequest,
    ) -> Result<SessionInfo, SessionError> {
        let session = self
            .get_session(id)
            .await
            .ok_or_else(|| SessionError::NotFound(format!("unknown session: {id}")))?;

        if let Some(ref raw_title) = req.title {
            let trimmed = raw_title.trim();
            if trimmed.is_empty() {
                return Err(SessionError::Validation(
                    "title must not be empty".to_string(),
                ));
            }
            session.set_title(trimmed.to_string());
        }

        if let Some(pinned) = req.pinned {
            session.set_pinned(pinned);
        }

        let _ = session.refresh_nvim_state().await;
        Ok(session.info())
    }

    pub async fn delete_session(&self, id: &str) -> Result<(), SessionError> {
        let removed = self.sessions.write().await.remove(id);
        let Some(session) = removed else {
            return Err(SessionError::NotFound(format!("unknown session: {id}")));
        };
        session.shutdown().await;
        Ok(())
    }

    pub async fn reap_expired_once(&self, ttl: Duration) {
        let snapshot: Vec<Arc<NvimSession>> = {
            let guard = self.sessions.read().await;
            guard.values().cloned().collect()
        };

        for session in snapshot {
            if !session.is_alive().await {
                self.remove_if_same(&session.id, &session).await;
                continue;
            }
            if session.is_pinned() || session.is_active() || session.idle_duration() < ttl {
                continue;
            }

            match session.refresh_nvim_state().await {
                Ok(false) => {
                    // Re-check under the session map write lock so an attach/pin racing with the probe is never reaped.
                    if self.reap_if_still_expired(&session.id, &session, ttl).await {
                        debug!(session_id = %session.id, "reaping clean expired ephemeral session");
                        session.shutdown().await;
                    }
                }
                Ok(true) => {
                    debug!(session_id = %session.id, "preserving expired session with modified buffers");
                }
                Err(err) => {
                    if !session.is_alive().await {
                        self.remove_if_same(&session.id, &session).await;
                    } else {
                        warn!(session_id = %session.id, error = %err, "skipping reap due to state probe error");
                    }
                }
            }
        }
    }

    pub async fn shutdown_all(&self) {
        let _ = self.shutdown_tx.send(true);
        let drained: Vec<Arc<NvimSession>> = {
            let mut guard = self.sessions.write().await;
            guard.drain().map(|(_, s)| s).collect()
        };
        for session in drained {
            session.shutdown().await;
        }
    }

    async fn reap_if_still_expired(
        &self,
        id: &str,
        target: &Arc<NvimSession>,
        ttl: Duration,
    ) -> bool {
        let mut guard = self.sessions.write().await;
        if let Some(existing) = guard.get(id) {
            if Arc::ptr_eq(existing, target)
                && !existing.is_pinned()
                && !existing.is_active()
                && existing.idle_duration() >= ttl
            {
                guard.remove(id);
                return true;
            }
        }
        false
    }

    async fn remove_if_same(&self, id: &str, target: &Arc<NvimSession>) -> bool {
        let mut guard = self.sessions.write().await;
        if let Some(existing) = guard.get(id) {
            if Arc::ptr_eq(existing, target) {
                guard.remove(id);
                return true;
            }
        }
        false
    }
}

fn spawn_reaper_task(
    weak_manager: Weak<SessionManager>,
    reaper: ReaperConfig,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let interval_dur = reaper.poll_interval.max(Duration::from_millis(10));
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(interval_dur);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                _ = ticker.tick() => {
                    let Some(manager) = weak_manager.upgrade() else {
                        break;
                    };
                    let ttl = match reaper.ttl_override {
                        Some(d) => d,
                        None => Duration::from_secs(manager.settings.get().await.ephemeral_ttl_secs),
                    };
                    manager.reap_expired_once(ttl).await;
                }
            }
        }
    });
}

fn derive_title(
    requested: Option<&str>,
    file: Option<&Path>,
    workdir: Option<&Path>,
) -> String {
    if let Some(raw) = requested {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Some(file_name) = file.and_then(|p| p.file_name()).and_then(|n| n.to_str()) {
        if !file_name.is_empty() {
            return file_name.to_string();
        }
    }
    if let Some(dir_name) = workdir.and_then(|p| p.file_name()).and_then(|n| n.to_str()) {
        if !dir_name.is_empty() {
            return dir_name.to_string();
        }
    }
    "Neovim".to_string()
}

fn generate_session_id(seq: u64) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos() as u64;
    let mixed = nanos ^ (seq.wrapping_mul(0x9E37_79B9_7F4A_7C15));
    format!("s-{seq}-{:06x}", (mixed ^ (mixed >> 24)) & 0xFF_FFFF)
}

fn spawn_preview_rpc_listener(
    session_id: String,
    stream: UnixStream,
    preview_hub: Arc<PreviewHub>,
    settings: Arc<SettingsStore>,
) {
    tokio::spawn(async move {
        let (mut unix_read, _unix_write) = stream.into_split();
        let mut read_buf = BytesMut::with_capacity(8 * 1024);
        let mut tmp = [0_u8; 4096];

        loop {
            match unix_read.read(&mut tmp).await {
                Ok(0) => break,
                Ok(n) => {
                    read_buf.put_slice(&tmp[..n]);
                    loop {
                        match next_msgpack_frame_len(&read_buf) {
                            Ok(Some(frame_len)) => {
                                let frame = read_buf.split_to(frame_len);
                                if let Some(payload) =
                                    decode_rpc_notification(&frame, NOTIFY_PREVIEW)
                                {
                                    let base_dir = settings.get().await.default_base_dir;
                                    preview_hub.handle_rpc_notification(
                                        &session_id,
                                        Path::new(&base_dir),
                                        &payload,
                                    );
                                }
                            }
                            Ok(None) => break,
                            Err(err) => {
                                warn!(session_id = %session_id, %err, "preview rpc listener framing error");
                                return;
                            }
                        }
                    }
                }
                Err(err) => {
                    debug!(session_id = %session_id, error = %err, "preview rpc listener closed");
                    break;
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn on_client_activity_is_lock_free_and_tracks_idle_and_reaper_ttl() {
        let workspace = TempDir::new().unwrap();
        let session = NvimSession::spawn(
            "test-activity",
            &NvimSessionConfig {
                clean_nvim: true,
                workdir: Some(workspace.path().to_path_buf()),
                ..Default::default()
            },
        )
        .await
        .expect("spawn clean nvim");

        let initial_last_active = session.info().last_active_at;
        assert!(initial_last_active > 0);

        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(
            session.idle_duration() >= Duration::from_millis(35),
            "expected idle_duration >= 35ms, got {:?}",
            session.idle_duration()
        );

        // Holding `runtime` mutex must not block `on_client_activity()` or `idle_duration()`.
        {
            let _rt_guard = session.runtime.lock().unwrap();
            session.on_client_activity();
            let idle = session.idle_duration();
            assert!(
                idle < Duration::from_millis(20),
                "expected idle_duration reset after activity, got {idle:?}"
            );
        }

        let updated_last_active = session.info().last_active_at;
        assert!(
            updated_last_active >= initial_last_active + 30,
            "expected last_active_at to advance by >= 30ms ({initial_last_active} -> {updated_last_active})"
        );

        session.shutdown().await;
    }

    #[tokio::test]
    async fn list_buffers_canonicalizes_root_once_and_filters_outside_buffers() {
        let workspace = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let inside_file = workspace.path().join("src").join("main.rs");
        std::fs::create_dir_all(inside_file.parent().unwrap()).unwrap();
        std::fs::write(&inside_file, "fn main() {}\n").unwrap();
        let outside_file = outside.path().join("secret.txt");
        std::fs::write(&outside_file, "outside\n").unwrap();

        let session = NvimSession::spawn(
            "test-buffers",
            &NvimSessionConfig {
                clean_nvim: true,
                workdir: Some(workspace.path().to_path_buf()),
                initial_file: Some(inside_file.clone()),
                ..Default::default()
            },
        )
        .await
        .expect("spawn clean nvim");

        session
            .open_file(&std::fs::canonicalize(&outside_file).unwrap())
            .await
            .expect("open outside buffer");

        let buffers = session
            .list_buffers(workspace.path())
            .await
            .expect("list_buffers");

        let inside_buf = buffers
            .iter()
            .find(|b| b.rel_path.as_deref() == Some("src/main.rs"))
            .expect("inside buffer should have rel_path src/main.rs");
        assert!(!inside_buf.current);

        let outside_buf = buffers
            .iter()
            .find(|b| b.name.ends_with("secret.txt"))
            .expect("outside buffer should still appear in raw buffer list");
        assert_eq!(outside_buf.rel_path, None);
        assert!(outside_buf.current);

        session.shutdown().await;
    }
}
