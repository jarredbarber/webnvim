use std::net::SocketAddr;
use std::path::PathBuf;

use clap::Parser;
use tokio::net::TcpListener;
use tracing::info;
use tracing_subscriber::EnvFilter;
use webnvim_daemon::session::NvimSessionConfig;
use webnvim_daemon::{build_router, AppState};
use webnvim_protocol::{DEFAULT_HOST, DEFAULT_PORT, ServerSettings};

#[derive(Debug, Parser)]
#[command(name = "webnvim-daemon", about = "WebSocket + HTTP daemon for webnvim")]
struct Cli {
    #[arg(long, env = "WEBNVIM_HOST", default_value = DEFAULT_HOST)]
    host: String,

    #[arg(long, env = "WEBNVIM_PORT", default_value_t = DEFAULT_PORT)]
    port: u16,

    #[arg(long, env = "WEBNVIM_STATIC_DIR")]
    static_dir: Option<PathBuf>,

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
    let nvim_config = NvimSessionConfig {
        nvim_bin: cli.nvim_bin,
        clean_nvim: cli.clean_nvim,
        xdg_config_home: None,
        workdir: cli.workdir,
        initial_file: cli.file,
    };

    let state = AppState::new(nvim_config, cli.static_dir, ServerSettings::default()).await?;
    let sessions = state.sessions.clone();
    let app = build_router(state);

    let addr: SocketAddr = format!("{}:{}", cli.host, cli.port).parse()?;
    let listener = TcpListener::bind(addr).await?;
    let local_addr = listener.local_addr()?;
    info!("webnvim-daemon listening on http://{}", local_addr);

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;

    sessions.shutdown_all().await;
    Ok(())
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
