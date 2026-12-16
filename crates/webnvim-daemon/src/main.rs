use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use clap::Parser;
use tokio::net::TcpListener;
use tracing::info;
use tracing_subscriber::EnvFilter;
use webnvim_daemon::session::NvimSessionConfig;
use webnvim_daemon::settings::{SettingsStore, default_config_path};
use webnvim_daemon::{AppState, build_router};
use webnvim_protocol::{DEFAULT_HOST, DEFAULT_PORT};

#[derive(Debug, Parser)]
#[command(name = "webnvim-daemon", about = "WebSocket + HTTP daemon for webnvim")]
struct Cli {
    #[arg(long, env = "WEBNVIM_HOST", default_value = DEFAULT_HOST)]
    host: String,

    #[arg(long, env = "WEBNVIM_PORT", default_value_t = DEFAULT_PORT)]
    port: u16,

    #[arg(long, env = "WEBNVIM_STATIC_DIR")]
    static_dir: Option<PathBuf>,

    #[arg(long, env = "WEBNVIM_CONFIG")]
    config: Option<PathBuf>,

    #[arg(long, env = "WEBNVIM_NVIM_BIN", default_value = "nvim")]
    nvim_bin: PathBuf,

    #[arg(long, env = "WEBNVIM_CLEAN_NVIM")]
    clean_nvim: bool,

    #[arg(long, env = "WEBNVIM_WORKDIR")]
    workdir: Option<PathBuf>,

    #[arg(long)]
    file: Option<PathBuf>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let cli = Cli::parse();
    let config_path = cli.config.unwrap_or_else(default_config_path);
    let settings_store = Arc::new(SettingsStore::load_or_default(&config_path)?);
    let initial_settings = settings_store.get().await;

    let nvim_config = NvimSessionConfig {
        nvim_bin: cli.nvim_bin,
        clean_nvim: cli.clean_nvim,
        xdg_config_home: None,
        workdir: cli
            .workdir
            .or_else(|| Some(PathBuf::from(&initial_settings.default_base_dir))),
        initial_file: cli.file,
    };

    let state = AppState::new(nvim_config, cli.static_dir, settings_store).await?;
    let sessions = state.sessions.clone();
    let app = build_router(state);

    let addr: SocketAddr = format!("{}:{}", cli.host, cli.port).parse()?;
    let listener = TcpListener::bind(addr).await?;
    let local_addr = listener.local_addr()?;
    info!("webnvim-daemon listening on http://{}", local_addr);

    axum::serve(with_tcp_nodelay(listener), app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;

    sessions.shutdown_all().await;
    Ok(())
}

fn with_tcp_nodelay(
    listener: TcpListener,
) -> axum::serve::TapIo<TcpListener, impl FnMut(&mut tokio::net::TcpStream) + Send + 'static> {
    use axum::serve::ListenerExt as _;

    listener.tap_io(|tcp_stream| {
        if let Err(err) = tcp_stream.set_nodelay(true) {
            tracing::trace!("failed to set TCP_NODELAY on incoming connection: {err:#}");
        }
    })
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sigterm) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sigterm.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_accepts_config_flag() {
        let cli = Cli::try_parse_from([
            "webnvim-daemon",
            "--config",
            "/tmp/custom-settings.json",
        ])
        .expect("parse --config");
        assert_eq!(cli.config, Some(PathBuf::from("/tmp/custom-settings.json")));
    }

    #[tokio::test]
    async fn nodelay_listener_enables_tcp_nodelay_on_accepted_streams() {
        use axum::serve::Listener as _;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mut listener = with_tcp_nodelay(listener);

        let client_task = tokio::spawn(async move {
            tokio::net::TcpStream::connect(addr).await.unwrap()
        });

        let (accepted_stream, _peer_addr) = listener.accept().await;
        assert!(
            accepted_stream.nodelay().unwrap(),
            "accepted TCP stream must enable TCP_NODELAY"
        );
        let _client = client_task.await.unwrap();
    }
}
