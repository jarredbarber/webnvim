//! Host sockets for one client connection: TCP and Unix listeners and streams, and name
//! resolution. `spawn_*` already gives the same access to the host.

use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio::task::{AbortHandle, JoinSet};
use webnvim_protocol::{
    FIRST_ACCEPTED_SOCK_ID, SockAddr, SockData, SockOpen, SystemRequest, SystemResponse,
    SystemResponseEnvelope,
};

const READ_CHUNK: usize = 64 * 1024;
/// The client sends one write at a time, so this is only a bound.
const WRITE_QUEUE: usize = 32;

/// The reply to a request. It can wait; the effect of the request does not.
pub type SockReply = Pin<Box<dyn Future<Output = SystemResponse> + Send>>;

type Write = (Vec<u8>, bool, oneshot::Sender<io::Result<()>>);

enum Entry {
    /// Dropping the sender closes the connection after the queued writes.
    Stream(mpsc::Sender<Write>),
    Listener {
        task: AbortHandle,
        unlink: Option<PathBuf>,
    },
}

struct Shared {
    out: mpsc::Sender<SystemResponseEnvelope>,
    entries: Mutex<HashMap<u64, Entry>>,
    tasks: Mutex<JoinSet<()>>,
    next_accepted: AtomicU64,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Shared {
    async fn event(&self, response: SystemResponse) {
        let _ = self
            .out
            .send(SystemResponseEnvelope::new(None, response))
            .await;
    }

    fn spawn(&self, task: impl Future<Output = ()> + Send + 'static) -> AbortHandle {
        let mut tasks = lock(&self.tasks);
        while tasks.try_join_next().is_some() {}
        tasks.spawn(task)
    }
}

fn errno(err: &io::Error) -> &'static str {
    use io::ErrorKind as Kind;
    match err.kind() {
        Kind::AddrInUse => "EADDRINUSE",
        Kind::AddrNotAvailable => "EADDRNOTAVAIL",
        Kind::PermissionDenied => "EACCES",
        Kind::ConnectionRefused => "ECONNREFUSED",
        Kind::ConnectionReset => "ECONNRESET",
        Kind::NotFound => "ENOENT",
        Kind::TimedOut => "ETIMEDOUT",
        Kind::NetworkUnreachable => "ENETUNREACH",
        Kind::HostUnreachable => "EHOSTUNREACH",
        Kind::BrokenPipe => "EPIPE",
        Kind::InvalidInput => "EINVAL",
        Kind::Unsupported => "ENOSYS",
        _ => "EIO",
    }
}

fn failed(stream_id: u64, err: &io::Error) -> SystemResponse {
    SystemResponse::SockFailed {
        stream_id,
        errno: errno(err).to_owned(),
    }
}

fn tcp_addr(addr: SocketAddr) -> SockAddr {
    SockAddr::Tcp {
        host: addr.ip().to_string(),
        port: addr.port(),
    }
}

fn socket_addr(host: &str, port: u16) -> io::Result<SocketAddr> {
    let ip = host.parse().map_err(|_| io::ErrorKind::InvalidInput)?;
    Ok(SocketAddr::new(ip, port))
}

async fn serve_stream(
    shared: Arc<Shared>,
    stream_id: u64,
    mut reader: Reader,
    mut writer: Writer,
    mut writes: mpsc::Receiver<Write>,
) {
    let read = async {
        let mut buf = vec![0; READ_CHUNK];
        loop {
            // A connection error also ends the input.
            let n = reader.read(&mut buf).await.unwrap_or(0);
            let data = SockData {
                stream_id,
                data_b64: BASE64.encode(buf.get(..n).unwrap_or_default()),
                eof: n == 0,
            };
            shared.event(SystemResponse::SockData(data)).await;
            if n == 0 {
                break;
            }
        }
        // Only the close of the client ends the connection.
        std::future::pending::<()>().await;
    };
    let write = async {
        while let Some((data, eof, reply)) = writes.recv().await {
            let mut result = writer.write_all(&data).await;
            if eof && result.is_ok() {
                result = writer.shutdown().await;
            }
            let _ = reply.send(result);
        }
    };
    tokio::select! {
        () = read => {}
        () = write => {}
    }
}

enum Listener {
    Tcp(TcpListener),
    #[cfg(unix)]
    Unix(tokio::net::UnixListener),
}

impl Listener {
    fn bind(addr: &SockAddr) -> io::Result<(Self, SockAddr, Option<PathBuf>)> {
        match addr {
            SockAddr::Tcp { host, port } => {
                let socket = socket_addr(host, *port)?;
                let builder = if socket.is_ipv4() {
                    tokio::net::TcpSocket::new_v4()?
                } else {
                    tokio::net::TcpSocket::new_v6()?
                };
                #[cfg(unix)]
                builder.set_reuseaddr(true)?;
                builder.bind(socket)?;
                let socket = builder.listen(128)?;
                let local = tcp_addr(socket.local_addr()?);
                Ok((Self::Tcp(socket), local, None))
            }
            #[cfg(unix)]
            SockAddr::Unix { path } => Ok((
                Self::Unix(tokio::net::UnixListener::bind(path)?),
                addr.clone(),
                Some(PathBuf::from(path)),
            )),
            #[cfg(not(unix))]
            SockAddr::Unix { .. } => Err(io::ErrorKind::Unsupported.into()),
        }
    }

    async fn serve(self, shared: Arc<Shared>, listener_id: u64, local: SockAddr) {
        loop {
            let accepted = match &self {
                Self::Tcp(listener) => listener.accept().await.map(|(stream, peer)| {
                    let local = stream.local_addr().map_or_else(|_| local.clone(), tcp_addr);
                    let (r, w) = stream.into_split();
                    (Box::new(r) as _, Box::new(w) as _, local, tcp_addr(peer))
                }),
                #[cfg(unix)]
                Self::Unix(listener) => listener.accept().await.map(|(stream, _)| {
                    let (r, w) = stream.into_split();
                    let peer = SockAddr::Unix {
                        path: String::new(),
                    };
                    (Box::new(r) as _, Box::new(w) as _, local.clone(), peer)
                }),
            };
            let (reader, writer, local, peer): (Reader, Writer, _, _) = match accepted {
                Ok(parts) => parts,
                // Such as too many open files. Wait, so that the loop does not spin.
                Err(_) => {
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    continue;
                }
            };
            let stream_id = shared.next_accepted.fetch_add(1, Ordering::Relaxed);
            let (tx, rx) = mpsc::channel(WRITE_QUEUE);
            lock(&shared.entries).insert(stream_id, Entry::Stream(tx));
            shared
                .event(SystemResponse::SockAccept {
                    listener_id,
                    stream_id,
                    local,
                    peer,
                })
                .await;
            shared.spawn(serve_stream(Arc::clone(&shared), stream_id, reader, writer, rx));
        }
    }
}

type Reader = Box<dyn AsyncRead + Send + Unpin>;
type Writer = Box<dyn AsyncWrite + Send + Unpin>;

/// Returns the two halves of the connection and the local address.
async fn dial(addr: &SockAddr) -> io::Result<(Reader, Writer, SockAddr)> {
    match addr {
        SockAddr::Tcp { host, port } => {
            let stream = TcpStream::connect(socket_addr(host, *port)?).await?;
            let local = tcp_addr(stream.local_addr()?);
            let (r, w) = stream.into_split();
            Ok((Box::new(r), Box::new(w), local))
        }
        #[cfg(unix)]
        SockAddr::Unix { path } => {
            let (r, w) = tokio::net::UnixStream::connect(path).await?.into_split();
            let local = SockAddr::Unix {
                path: String::new(),
            };
            Ok((Box::new(r), Box::new(w), local))
        }
        #[cfg(not(unix))]
        SockAddr::Unix { .. } => Err(io::ErrorKind::Unsupported.into()),
    }
}

/// Connects, reports the result, then serves the stream.
async fn connect(
    shared: Arc<Shared>,
    open: SockOpen,
    writes: mpsc::Receiver<Write>,
    reply: oneshot::Sender<SystemResponse>,
) {
    let SockOpen { stream_id, addr } = open;
    match dial(&addr).await {
        Ok((reader, writer, local)) => {
            let _ = reply.send(SystemResponse::SockOpened {
                stream_id,
                local,
                peer: Some(addr),
            });
            serve_stream(shared, stream_id, reader, writer, writes).await;
        }
        Err(err) => {
            lock(&shared.entries).remove(&stream_id);
            let _ = reply.send(failed(stream_id, &err));
        }
    }
}

/// The sockets of one client. [`SockManager::shutdown_all`] or a drop closes them all.
pub struct SockManager {
    shared: Arc<Shared>,
}

impl SockManager {
    #[must_use]
    pub fn new(out: mpsc::Sender<SystemResponseEnvelope>) -> Self {
        Self {
            shared: Arc::new(Shared {
                out,
                entries: Mutex::default(),
                tasks: Mutex::default(),
                next_accepted: AtomicU64::new(FIRST_ACCEPTED_SOCK_ID),
            }),
        }
    }

    /// Applies a `sock_*` request before it returns. Returns `None` for other requests.
    pub fn request(&self, request: SystemRequest) -> Option<SockReply> {
        let shared = &self.shared;
        let ready = |response| -> Option<SockReply> { Some(Box::pin(std::future::ready(response))) };
        match request {
            SystemRequest::SockListen(SockOpen { stream_id, addr }) => {
                match Listener::bind(&addr) {
                    Ok((listener, local, unlink)) => {
                        let task = shared.spawn(listener.serve(
                            Arc::clone(shared),
                            stream_id,
                            local.clone(),
                        ));
                        lock(&shared.entries).insert(stream_id, Entry::Listener { task, unlink });
                        ready(SystemResponse::SockOpened {
                            stream_id,
                            local,
                            peer: None,
                        })
                    }
                    Err(err) => ready(failed(stream_id, &err)),
                }
            }
            SystemRequest::SockConnect(open) => {
                let stream_id = open.stream_id;
                let (tx, rx) = mpsc::channel(WRITE_QUEUE);
                lock(&shared.entries).insert(stream_id, Entry::Stream(tx));
                let (reply_tx, reply_rx) = oneshot::channel();
                shared.spawn(connect(Arc::clone(shared), open, rx, reply_tx));
                Some(Box::pin(async move {
                    reply_rx
                        .await
                        .unwrap_or_else(|_| failed(stream_id, &io::ErrorKind::BrokenPipe.into()))
                }))
            }
            SystemRequest::SockWrite(write) => {
                let stream_id = write.stream_id;
                let (reply_tx, reply_rx) = oneshot::channel();
                let queued = BASE64
                    .decode(&write.data_b64)
                    .ok()
                    .and_then(|data| match lock(&shared.entries).get(&stream_id) {
                        Some(Entry::Stream(tx)) => tx.try_send((data, write.eof, reply_tx)).ok(),
                        _ => None,
                    })
                    .is_some();
                Some(Box::pin(async move {
                    let result = match reply_rx.await {
                        Ok(result) if queued => result,
                        _ => Err(io::ErrorKind::BrokenPipe.into()),
                    };
                    match result {
                        Ok(()) => SystemResponse::SockWriteAck { stream_id },
                        Err(err) => failed(stream_id, &err),
                    }
                }))
            }
            SystemRequest::SockClose { stream_id } => {
                if let Some(Entry::Listener { task, unlink }) =
                    lock(&shared.entries).remove(&stream_id)
                {
                    task.abort();
                    if let Some(path) = unlink {
                        let _ = std::fs::remove_file(path);
                    }
                }
                ready(SystemResponse::SockCloseAck { stream_id })
            }
            SystemRequest::SockResolve { host } => Some(Box::pin(async move {
                let addresses = tokio::net::lookup_host((host.as_str(), 0))
                    .await
                    .map(|found| found.map(|addr| addr.ip().to_string()).collect())
                    .unwrap_or_default();
                SystemResponse::SockResolved { addresses }
            })),
            _ => None,
        }
    }

    /// Closes every socket and removes the files of Unix listeners.
    pub fn shutdown_all(&self) {
        lock(&self.shared.tasks).abort_all();
        for (_, entry) in lock(&self.shared.entries).drain() {
            if let Entry::Listener {
                unlink: Some(path), ..
            } = entry
            {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

impl Drop for SockManager {
    fn drop(&mut self) {
        self.shutdown_all();
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::time::Duration;

    async fn reply(manager: &SockManager, request: SystemRequest) -> SystemResponse {
        match manager.request(request) {
            Some(reply) => reply.await,
            None => panic!("not a sock request"),
        }
    }

    async fn event(events: &mut mpsc::Receiver<SystemResponseEnvelope>) -> SystemResponse {
        match tokio::time::timeout(Duration::from_secs(5), events.recv()).await {
            Ok(Some(envelope)) => envelope.response,
            other => panic!("no event: {other:?}"),
        }
    }

    fn open(stream_id: u64, addr: &SockAddr) -> SockOpen {
        SockOpen {
            stream_id,
            addr: addr.clone(),
        }
    }

    fn write(stream_id: u64, data: &str, eof: bool) -> SystemRequest {
        SystemRequest::SockWrite(SockData {
            stream_id,
            data_b64: BASE64.encode(data),
            eof,
        })
    }

    /// Listen, connect, exchange bytes and end of input, then close.
    async fn round_trip(addr: SockAddr) -> (SockManager, SockAddr) {
        let (tx, mut events) = mpsc::channel(64);
        let manager = SockManager::new(tx);
        let SystemResponse::SockOpened { local, .. } =
            reply(&manager, SystemRequest::SockListen(open(1, &addr))).await
        else {
            panic!("listen failed");
        };
        let connected = reply(&manager, SystemRequest::SockConnect(open(2, &local))).await;
        assert!(matches!(connected, SystemResponse::SockOpened { stream_id: 2, .. }));
        let SystemResponse::SockAccept { stream_id, .. } = event(&mut events).await else {
            panic!("no accept");
        };
        assert_eq!(stream_id, FIRST_ACCEPTED_SOCK_ID);
        let ack = reply(&manager, write(2, "ping", true)).await;
        assert_eq!(ack, SystemResponse::SockWriteAck { stream_id: 2 });
        for (data, eof) in [("ping", false), ("", true)] {
            let expected = SockData {
                stream_id,
                data_b64: BASE64.encode(data),
                eof,
            };
            assert_eq!(event(&mut events).await, SystemResponse::SockData(expected));
        }
        // A close ends the input of the other side.
        reply(&manager, SystemRequest::SockClose { stream_id }).await;
        let SystemResponse::SockData(end) = event(&mut events).await else {
            panic!("no data");
        };
        assert!(end.eof && end.stream_id == 2);
        (manager, local)
    }

    #[tokio::test]
    async fn tcp_reports_the_real_port() {
        let any = SockAddr::Tcp {
            host: "127.0.0.1".to_owned(),
            port: 0,
        };
        let (manager, local) = round_trip(any).await;
        assert!(matches!(local, SockAddr::Tcp { port, .. } if port != 0));
        manager.shutdown_all();
        tokio::time::sleep(Duration::from_millis(50)).await;
        let refused = reply(&manager, SystemRequest::SockConnect(open(3, &local))).await;
        assert_eq!(
            refused,
            SystemResponse::SockFailed {
                stream_id: 3,
                errno: "ECONNREFUSED".to_owned()
            }
        );
    }

    #[tokio::test]
    async fn unix_socket_file_goes_with_the_client() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let path = dir.path().join("s");
        let addr = SockAddr::Unix {
            path: path.to_string_lossy().into_owned(),
        };
        let (manager, _) = round_trip(addr).await;
        assert!(path.exists());
        drop(manager);
        assert!(!path.exists());
    }

    #[tokio::test]
    async fn resolves_names() {
        let (tx, _events) = mpsc::channel(1);
        let manager = SockManager::new(tx);
        let host = "localhost".to_owned();
        let SystemResponse::SockResolved { addresses } =
            reply(&manager, SystemRequest::SockResolve { host }).await
        else {
            panic!("no answer");
        };
        assert!(addresses.iter().any(|a| a == "127.0.0.1" || a == "::1"));
    }
}
