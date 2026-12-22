#![deny(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::net::SocketAddr;
use std::path::PathBuf;

use clap::Parser;
use tokio::net::TcpListener;
use tracing::info;
use tracing_subscriber::EnvFilter;
use webnvim_daemon::{
    AppState, DEFAULT_HOST, DEFAULT_MAX_FILE_BYTES, DEFAULT_PORT, DaemonConfig, build_router,
};

#[derive(Debug, Parser)]
#[command(name = "webnvim-daemon", about = "WebSocket + HTTP system daemon for webnvim")]
struct Cli {
    #[arg(long, env = "WEBNVIM_HOST", default_value = DEFAULT_HOST)]
    host: String,

    #[arg(long, env = "WEBNVIM_PORT", default_value_t = DEFAULT_PORT)]
    port: u16,

    #[arg(long, env = "WEBNVIM_WORKSPACE", default_value = ".")]
    workspace: PathBuf,

    #[arg(long = "fs-root", env = "WEBNVIM_FS_ROOTS", value_delimiter = ',')]
    fs_roots: Vec<PathBuf>,

    #[arg(long, env = "WEBNVIM_HOME")]
    home: Option<PathBuf>,

    #[arg(long, env = "WEBNVIM_STATIC_DIR")]
    static_dir: Option<PathBuf>,

    #[arg(long = "origin", env = "WEBNVIM_ORIGINS", value_delimiter = ',')]
    origins: Vec<String>,

    #[arg(long, env = "WEBNVIM_MAX_FILE_BYTES", default_value_t = DEFAULT_MAX_FILE_BYTES)]
    max_file_bytes: u64,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let cli = Cli::parse();

    let mut config = DaemonConfig::new(cli.workspace);
    config.extra_roots = cli.fs_roots;
    config.home_dir = cli.home;
    config.static_dir = cli.static_dir;
    config.allowed_origins = cli.origins;
    config.max_file_bytes = cli.max_file_bytes;

    let state = AppState::new(config)?;
    let app = build_router(state);

    let addr: SocketAddr = format!("{}:{}", cli.host, cli.port).parse()?;
    let listener = TcpListener::bind(addr).await?;
    let local_addr = listener.local_addr()?;
    info!("webnvim-daemon listening on http://{local_addr}");

    axum::serve(with_tcp_nodelay(listener), app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;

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
    fn cli_parses_defaults_and_flags() {
        let defaults = Cli::try_parse_from(["webnvim-daemon"])
            .unwrap_or_else(|e| panic!("default cli parse: {e}"));
        assert_eq!(defaults.host, DEFAULT_HOST);
        assert_eq!(defaults.port, DEFAULT_PORT);
        assert_eq!(defaults.workspace, PathBuf::from("."));
        assert_eq!(defaults.max_file_bytes, DEFAULT_MAX_FILE_BYTES);
        assert!(defaults.origins.is_empty());
        assert!(defaults.fs_roots.is_empty());
        assert_eq!(defaults.home, None);

        let custom = Cli::try_parse_from([
            "webnvim-daemon",
            "--workspace",
            "/tmp/repo",
            "--fs-root",
            "/tmp/ext1",
            "--fs-root",
            "/tmp/ext2",
            "--home",
            "/tmp/home",
            "--static-dir",
            "/tmp/dist",
            "--origin",
            "https://webnvim.jbarb.io",
            "--origin",
            "https://staging.jbarb.io",
            "--port",
            "9000",
        ])
        .unwrap_or_else(|e| panic!("custom cli parse: {e}"));
        assert_eq!(custom.workspace, PathBuf::from("/tmp/repo"));
        assert_eq!(
            custom.fs_roots,
            vec![PathBuf::from("/tmp/ext1"), PathBuf::from("/tmp/ext2")]
        );
        assert_eq!(custom.home, Some(PathBuf::from("/tmp/home")));
        assert_eq!(custom.static_dir, Some(PathBuf::from("/tmp/dist")));
        assert_eq!(
            custom.origins,
            vec![
                "https://webnvim.jbarb.io".to_owned(),
                "https://staging.jbarb.io".to_owned()
            ]
        );
        assert_eq!(custom.port, 9000);
    }

    #[tokio::test]
    async fn nodelay_listener_enables_tcp_nodelay_on_accepted_streams() {
        use axum::serve::Listener as _;

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .unwrap_or_else(|e| panic!("bind: {e}"));
        let addr = listener
            .local_addr()
            .unwrap_or_else(|e| panic!("local_addr: {e}"));
        let mut listener = with_tcp_nodelay(listener);

        let client_task = tokio::spawn(async move {
            tokio::net::TcpStream::connect(addr)
                .await
                .unwrap_or_else(|e| panic!("connect: {e}"))
        });

        let (accepted_stream, _peer_addr) = listener.accept().await;
        assert!(
            accepted_stream
                .nodelay()
                .unwrap_or_else(|e| panic!("nodelay: {e}")),
            "accepted TCP stream must enable TCP_NODELAY"
        );
        let _client = client_task
            .await
            .unwrap_or_else(|e| panic!("client_task: {e}"));
    }
}
