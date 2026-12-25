//! Host sockets for one client connection: TCP and Unix listeners and streams, UDP sockets, and
//! name resolution. `spawn_*` already gives the same access to the host.

use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpSocket, TcpStream, UdpSocket};
use tokio::sync::{mpsc, oneshot};
use tokio::task::{AbortHandle, JoinSet};
use webnvim_protocol::{
    SockAddr, SockData, SockDatagram, SockKind, SockOpen, SockOption, SockSend, SystemRequest,
    SystemResponse, SystemResponseEnvelope, FIRST_ACCEPTED_SOCK_ID,
};

const READ_CHUNK: usize = 64 * 1024;
/// The largest datagram of UDP is a little below this.
const DATAGRAM_MAX: usize = 64 * 1024;
/// The client sends one write at a time, so this is only a bound.
const WRITE_QUEUE: usize = 32;

/// The reply to a request. It can wait; the effect of the request does not.
pub type SockReply = Pin<Box<dyn Future<Output = SystemResponse> + Send>>;

type Write = (Vec<u8>, bool, oneshot::Sender<io::Result<()>>);

enum Entry {
    /// Dropping the sender closes the connection after the queued writes. `sock` is another handle
    /// of the TCP socket, for its options.
    Stream {
        tx: mpsc::Sender<Write>,
        sock: Option<socket2::Socket>,
    },
    /// A TCP socket after `sock_bind`. It can still listen or connect.
    Bound(TcpSocket),
    Udp {
        socket: Arc<UdpSocket>,
        task: AbortHandle,
    },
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
        Kind::WouldBlock => "EAGAIN",
        Kind::NotConnected => "ENOTCONN",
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

fn resolve_addr(addr: &SockAddr) -> io::Result<SocketAddr> {
    match addr {
        SockAddr::Tcp { host, port } => socket_addr(host, *port),
        SockAddr::Unix { .. } => Err(io::ErrorKind::Unsupported.into()),
    }
}

fn new_tcp_socket(addr: SocketAddr) -> io::Result<TcpSocket> {
    let socket = if addr.is_ipv4() {
        TcpSocket::new_v4()?
    } else {
        TcpSocket::new_v6()?
    };
    #[cfg(unix)]
    socket.set_reuseaddr(true)?;
    Ok(socket)
}

/// Ports of the services that `/etc/services` does not list on a small host.
const COMMON_SERVICES: [(&str, u16); 8] = [
    ("ftp", 21),
    ("ssh", 22),
    ("smtp", 25),
    ("domain", 53),
    ("http", 80),
    ("pop3", 110),
    ("imap", 143),
    ("https", 443),
];

/// The port of a service, which is a number or a name of `/etc/services`.
fn service_port(service: &str) -> Option<u16> {
    if let Ok(port) = service.parse() {
        return Some(port);
    }
    let listed = std::fs::read_to_string("/etc/services")
        .ok()
        .and_then(|text| {
            text.lines().find_map(|line| {
                let mut fields = line.split('#').next()?.split_whitespace();
                let name = fields.next()?;
                let (port, protocol) = fields.next()?.split_once('/')?;
                let named = name == service || fields.any(|alias| alias == service);
                (named && matches!(protocol, "tcp" | "udp")).then(|| port.parse().ok())?
            })
        });
    listed.or_else(|| {
        COMMON_SERVICES
            .iter()
            .find_map(|&(name, port)| (name == service).then_some(port))
    })
}

fn apply_option(sock: &socket2::SockRef<'_>, option: SockOption) -> io::Result<()> {
    use socket2::TcpKeepalive;
    use std::time::Duration;
    let secs = |n: u32| Duration::from_secs(n.into());
    match option {
        SockOption::KeepAlive(on) => sock.set_keepalive(on),
        SockOption::KeepIdle(n) => sock.set_tcp_keepalive(&TcpKeepalive::new().with_time(secs(n))),
        SockOption::KeepInterval(n) => {
            sock.set_tcp_keepalive(&TcpKeepalive::new().with_interval(secs(n)))
        }
        SockOption::KeepCount(n) => sock.set_tcp_keepalive(&TcpKeepalive::new().with_retries(n)),
    }
}

/// The two halves of a TCP stream, and another handle of its socket for the options.
fn tcp_parts(stream: TcpStream) -> io::Result<(Reader, Writer, socket2::Socket)> {
    let std = stream.into_std()?;
    let sock = socket2::Socket::from(std.try_clone()?);
    let (r, w) = TcpStream::from_std(std)?.into_split();
    Ok((Box::new(r), Box::new(w), sock))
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
                let builder = new_tcp_socket(socket_addr(host, *port)?)?;
                builder.bind(socket_addr(host, *port)?)?;
                Self::listen_tcp(builder)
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

    fn listen_tcp(builder: TcpSocket) -> io::Result<(Self, SockAddr, Option<PathBuf>)> {
        let socket = builder.listen(128)?;
        let local = tcp_addr(socket.local_addr()?);
        Ok((Self::Tcp(socket), local, None))
    }

    async fn serve(self, shared: Arc<Shared>, listener_id: u64, local: SockAddr) {
        loop {
            let accepted = match &self {
                Self::Tcp(listener) => listener.accept().await.and_then(|(stream, peer)| {
                    let local = stream.local_addr().map_or_else(|_| local.clone(), tcp_addr);
                    let (r, w, sock) = tcp_parts(stream)?;
                    Ok((r, w, local, tcp_addr(peer), Some(sock)))
                }),
                #[cfg(unix)]
                Self::Unix(listener) => listener.accept().await.map(|(stream, _)| {
                    let (r, w) = stream.into_split();
                    let peer = SockAddr::Unix {
                        path: String::new(),
                    };
                    (
                        Box::new(r) as _,
                        Box::new(w) as _,
                        local.clone(),
                        peer,
                        None,
                    )
                }),
            };
            let (reader, writer, local, peer, sock): (Reader, Writer, _, _, _) = match accepted {
                Ok(parts) => parts,
                // Such as too many open files. Wait, so that the loop does not spin.
                Err(_) => {
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    continue;
                }
            };
            let stream_id = shared.next_accepted.fetch_add(1, Ordering::Relaxed);
            let (tx, rx) = mpsc::channel(WRITE_QUEUE);
            lock(&shared.entries).insert(stream_id, Entry::Stream { tx, sock });
            shared
                .event(SystemResponse::SockAccept {
                    listener_id,
                    stream_id,
                    local,
                    peer,
                })
                .await;
            shared.spawn(serve_stream(
                Arc::clone(&shared),
                stream_id,
                reader,
                writer,
                rx,
            ));
        }
    }
}

type Reader = Box<dyn AsyncRead + Send + Unpin>;
type Writer = Box<dyn AsyncWrite + Send + Unpin>;

/// The two halves of a connection, its local address and, for TCP, another handle of the socket.
type Dialed = (Reader, Writer, SockAddr, Option<socket2::Socket>);

async fn dial(addr: &SockAddr, bound: Option<TcpSocket>) -> io::Result<Dialed> {
    match addr {
        SockAddr::Tcp { host, port } => {
            let target = socket_addr(host, *port)?;
            let stream = match bound {
                Some(socket) => socket.connect(target).await?,
                None => TcpStream::connect(target).await?,
            };
            let local = tcp_addr(stream.local_addr()?);
            let (r, w, sock) = tcp_parts(stream)?;
            Ok((r, w, local, Some(sock)))
        }
        #[cfg(unix)]
        SockAddr::Unix { path } => {
            let (r, w) = tokio::net::UnixStream::connect(path).await?.into_split();
            let local = SockAddr::Unix {
                path: String::new(),
            };
            Ok((Box::new(r), Box::new(w), local, None))
        }
        #[cfg(not(unix))]
        SockAddr::Unix { .. } => Err(io::ErrorKind::Unsupported.into()),
    }
}

/// Connects, reports the result, then serves the stream.
async fn connect(
    shared: Arc<Shared>,
    open: SockOpen,
    bound: Option<TcpSocket>,
    writes: mpsc::Receiver<Write>,
    reply: oneshot::Sender<SystemResponse>,
) {
    let SockOpen {
        stream_id, addr, ..
    } = open;
    match dial(&addr, bound).await {
        Ok((reader, writer, local, sock)) => {
            if let Some(Entry::Stream { sock: slot, .. }) =
                lock(&shared.entries).get_mut(&stream_id)
            {
                *slot = sock;
            }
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

/// Sends each datagram that arrives. The task ends with the socket.
async fn serve_datagrams(shared: Arc<Shared>, stream_id: u64, socket: Arc<UdpSocket>) {
    let mut buf = vec![0; DATAGRAM_MAX];
    loop {
        match socket.recv_from(&mut buf).await {
            Ok((n, from)) => {
                let datagram = SockDatagram {
                    stream_id,
                    from: tcp_addr(from),
                    data_b64: BASE64.encode(buf.get(..n).unwrap_or_default()),
                };
                shared.event(SystemResponse::SockDatagram(datagram)).await;
            }
            // A connected socket gets this after an ICMP error for an earlier send.
            Err(err) if err.kind() == io::ErrorKind::ConnectionRefused => {}
            Err(_) => break,
        }
    }
}

fn ready_failed(stream_id: u64, kind: io::ErrorKind) -> SockReply {
    Box::pin(std::future::ready(failed(stream_id, &kind.into())))
}

/// Takes the socket, starts its receiver and returns its local address.
fn add_udp(shared: &Arc<Shared>, stream_id: u64, socket: UdpSocket) -> io::Result<SockAddr> {
    let local = tcp_addr(socket.local_addr()?);
    let socket = Arc::new(socket);
    let task = shared.spawn(serve_datagrams(
        Arc::clone(shared),
        stream_id,
        Arc::clone(&socket),
    ));
    lock(&shared.entries).insert(stream_id, Entry::Udp { socket, task });
    Ok(local)
}

/// Connects a UDP socket, which `sock_bind` may have made. Without one, it binds to any local
/// address first.
async fn connect_udp(shared: Arc<Shared>, open: SockOpen) -> SystemResponse {
    let SockOpen {
        stream_id, addr, ..
    } = open;
    let existing = match lock(&shared.entries).get(&stream_id) {
        Some(Entry::Udp { socket, .. }) => Some(Arc::clone(socket)),
        _ => None,
    };
    let result = async {
        let target = resolve_addr(&addr)?;
        if let Some(socket) = existing {
            socket.connect(target).await?;
            return Ok(tcp_addr(socket.local_addr()?));
        }
        let any = if target.is_ipv4() {
            "0.0.0.0:0"
        } else {
            "[::]:0"
        };
        let socket = UdpSocket::bind(any).await?;
        socket.connect(target).await?;
        add_udp(&shared, stream_id, socket)
    }
    .await;
    match result {
        Ok(local) => SystemResponse::SockOpened {
            stream_id,
            local,
            peer: Some(addr),
        },
        Err(err) => failed(stream_id, &err),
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
        let ready =
            |response| -> Option<SockReply> { Some(Box::pin(std::future::ready(response))) };
        match request {
            SystemRequest::SockBind(SockOpen {
                stream_id,
                addr,
                kind,
            }) => ready(self.bind(stream_id, &addr, kind)),
            SystemRequest::SockListen(SockOpen {
                stream_id,
                kind: SockKind::Datagram,
                ..
            }) => ready(SystemResponse::SockFailed {
                stream_id,
                errno: "EOPNOTSUPP".to_owned(),
            }),
            SystemRequest::SockListen(SockOpen {
                stream_id, addr, ..
            }) => {
                let bound = lock(&shared.entries).remove(&stream_id);
                let listener = match bound {
                    Some(Entry::Bound(socket)) => Listener::listen_tcp(socket),
                    _ => Listener::bind(&addr),
                };
                match listener {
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
            SystemRequest::SockConnect(open) if open.kind == SockKind::Datagram => {
                Some(Box::pin(connect_udp(Arc::clone(shared), open)))
            }
            SystemRequest::SockConnect(open) => {
                let stream_id = open.stream_id;
                let (tx, rx) = mpsc::channel(WRITE_QUEUE);
                let bound = match lock(&shared.entries).remove(&stream_id) {
                    Some(Entry::Bound(socket)) => Some(socket),
                    _ => None,
                };
                lock(&shared.entries).insert(stream_id, Entry::Stream { tx, sock: None });
                let (reply_tx, reply_rx) = oneshot::channel();
                shared.spawn(connect(Arc::clone(shared), open, bound, rx, reply_tx));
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
                        Some(Entry::Stream { tx, .. }) => {
                            tx.try_send((data, write.eof, reply_tx)).ok()
                        }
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
            SystemRequest::SockSend(send) => Some(self.send_datagram(&send)),
            SystemRequest::SockSetOpt { stream_id, option } => {
                let result = match lock(&shared.entries).get(&stream_id) {
                    Some(Entry::Stream {
                        sock: Some(sock), ..
                    }) => apply_option(&socket2::SockRef::from(sock), option),
                    Some(Entry::Bound(socket)) => {
                        apply_option(&socket2::SockRef::from(socket), option)
                    }
                    // Other sockets take no options.
                    _ => Ok(()),
                };
                ready(match result {
                    Ok(()) => SystemResponse::SockSetOptAck { stream_id },
                    Err(err) => failed(stream_id, &err),
                })
            }
            SystemRequest::SockClose { stream_id } => {
                match lock(&shared.entries).remove(&stream_id) {
                    Some(Entry::Listener { task, unlink }) => {
                        task.abort();
                        if let Some(path) = unlink {
                            let _ = std::fs::remove_file(path);
                        }
                    }
                    Some(Entry::Udp { task, .. }) => task.abort(),
                    _ => {}
                }
                ready(SystemResponse::SockCloseAck { stream_id })
            }
            SystemRequest::SockResolve { host, service } => Some(Box::pin(async move {
                let port = service.as_deref().and_then(service_port);
                let addresses = match host {
                    Some(host) => tokio::net::lookup_host((host.as_str(), 0))
                        .await
                        .map(|found| {
                            let mut all: Vec<String> =
                                found.map(|addr| addr.ip().to_string()).collect();
                            all.dedup();
                            all
                        })
                        .unwrap_or_default(),
                    None => Vec::new(),
                };
                SystemResponse::SockResolved { addresses, port }
            })),
            _ => None,
        }
    }

    /// A TCP socket that waits for `listen` or `connect`, or a UDP socket. Both report the real
    /// address.
    fn bind(&self, stream_id: u64, addr: &SockAddr, kind: SockKind) -> SystemResponse {
        let result = resolve_addr(addr).and_then(|target| match kind {
            SockKind::Stream => {
                let socket = new_tcp_socket(target)?;
                socket.bind(target)?;
                let local = tcp_addr(socket.local_addr()?);
                lock(&self.shared.entries).insert(stream_id, Entry::Bound(socket));
                Ok(local)
            }
            SockKind::Datagram => {
                let std = std::net::UdpSocket::bind(target)?;
                std.set_nonblocking(true)?;
                add_udp(&self.shared, stream_id, UdpSocket::from_std(std)?)
            }
        });
        match result {
            Ok(local) => SystemResponse::SockOpened {
                stream_id,
                local,
                peer: None,
            },
            Err(err) => failed(stream_id, &err),
        }
    }

    /// Tries to send at once, so that datagrams leave in the order of the requests. A socket that
    /// is not ready yet sends later.
    fn send_datagram(&self, send: &SockSend) -> SockReply {
        let stream_id = send.stream_id;
        let socket = match lock(&self.shared.entries).get(&stream_id) {
            Some(Entry::Udp { socket, .. }) => Arc::clone(socket),
            _ => {
                return Box::pin(std::future::ready(failed(
                    stream_id,
                    &io::ErrorKind::NotConnected.into(),
                )))
            }
        };
        let target = send.addr.as_ref().map(resolve_addr);
        let data = BASE64.decode(&send.data_b64);
        let sender = Arc::clone(&socket);
        let try_send = move |data: &[u8], target: &Option<SocketAddr>| match target {
            Some(addr) => sender.try_send_to(data, *addr),
            None => sender.try_send(data),
        };
        let (data, target) = match (data, target.transpose()) {
            (Ok(data), Ok(target)) => (data, target),
            _ => return ready_failed(stream_id, io::ErrorKind::InvalidInput),
        };
        match try_send(&data, &target) {
            Ok(_) => Box::pin(std::future::ready(SystemResponse::SockWriteAck {
                stream_id,
            })),
            Err(err) if err.kind() != io::ErrorKind::WouldBlock => {
                Box::pin(std::future::ready(failed(stream_id, &err)))
            }
            Err(_) => Box::pin(async move {
                let result = loop {
                    if let Err(err) = socket.writable().await {
                        break Err(err);
                    }
                    match try_send(&data, &target) {
                        Err(err) if err.kind() == io::ErrorKind::WouldBlock => {}
                        other => break other.map(|_| ()),
                    }
                };
                match result {
                    Ok(()) => SystemResponse::SockWriteAck { stream_id },
                    Err(err) => failed(stream_id, &err),
                }
            }),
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
            kind: SockKind::Stream,
        }
    }

    fn datagram(stream_id: u64, addr: &SockAddr) -> SockOpen {
        SockOpen {
            kind: SockKind::Datagram,
            ..open(stream_id, addr)
        }
    }

    fn loopback(port: u16) -> SockAddr {
        SockAddr::Tcp {
            host: "127.0.0.1".to_owned(),
            port,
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
        assert!(matches!(
            connected,
            SystemResponse::SockOpened { stream_id: 2, .. }
        ));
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
        let request = SystemRequest::SockResolve {
            host: Some(host),
            service: Some("http".to_owned()),
        };
        let SystemResponse::SockResolved { addresses, port } = reply(&manager, request).await
        else {
            panic!("no answer");
        };
        assert!(addresses.iter().any(|a| a == "127.0.0.1" || a == "::1"));
        assert_eq!(port, Some(80));
    }

    #[test]
    fn services_are_numbers_or_names() {
        assert_eq!(service_port("8080"), Some(8080));
        assert_eq!(service_port("https"), Some(443));
        assert_eq!(service_port("no-such-service"), None);
        assert_eq!(service_port("65536"), None);
    }

    #[tokio::test]
    async fn a_bound_tcp_socket_connects_from_its_port() {
        let host = std::net::TcpListener::bind("127.0.0.1:0").unwrap_or_else(|e| panic!("{e}"));
        let port = host.local_addr().unwrap_or_else(|e| panic!("{e}")).port();
        let (tx, _events) = mpsc::channel(8);
        let manager = SockManager::new(tx);
        let SystemResponse::SockOpened { local, .. } =
            reply(&manager, SystemRequest::SockBind(open(1, &loopback(0)))).await
        else {
            panic!("bind failed");
        };
        let SockAddr::Tcp { port: bound, .. } = local else {
            panic!("not tcp");
        };
        assert_ne!(bound, 0);
        let connected = reply(
            &manager,
            SystemRequest::SockConnect(open(1, &loopback(port))),
        )
        .await;
        assert!(matches!(
            connected,
            SystemResponse::SockOpened { stream_id: 1, .. }
        ));
        let (_conn, peer) = host.accept().unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(peer.port(), bound);
    }

    #[tokio::test]
    async fn a_datagram_socket_cannot_listen() {
        let (tx, _events) = mpsc::channel(8);
        let manager = SockManager::new(tx);
        let listen = SystemRequest::SockListen(datagram(1, &loopback(0)));
        let failed = reply(&manager, listen).await;
        assert!(
            matches!(failed, SystemResponse::SockFailed { ref errno, .. } if errno == "EOPNOTSUPP")
        );
    }

    #[tokio::test]
    async fn a_bound_tcp_socket_listens_on_listen() {
        let (tx, _events) = mpsc::channel(8);
        let manager = SockManager::new(tx);
        let SystemResponse::SockOpened { local: bound, .. } =
            reply(&manager, SystemRequest::SockBind(open(1, &loopback(0)))).await
        else {
            panic!("bind failed");
        };
        let SockAddr::Tcp { port, .. } = bound else {
            panic!("not tcp");
        };
        // Bound but not listening: the host is refused. Another socket is bound to the same port.
        let busy = reply(&manager, SystemRequest::SockBind(open(2, &loopback(port)))).await;
        assert!(
            matches!(busy, SystemResponse::SockFailed { ref errno, .. } if errno == "EADDRINUSE")
        );
        assert!(tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_err());
        let listening = reply(
            &manager,
            SystemRequest::SockListen(open(1, &loopback(port))),
        )
        .await;
        assert!(matches!(listening, SystemResponse::SockOpened { .. }));
        assert!(tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn udp_keeps_datagram_boundaries_in_both_directions() {
        let host = tokio::net::UdpSocket::bind("127.0.0.1:0")
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        let host_addr = host.local_addr().unwrap_or_else(|e| panic!("{e}"));
        let (tx, mut events) = mpsc::channel(8);
        let manager = SockManager::new(tx);
        let SystemResponse::SockOpened { local, .. } =
            reply(&manager, SystemRequest::SockBind(datagram(1, &loopback(0)))).await
        else {
            panic!("bind failed");
        };
        let SockAddr::Tcp { port, .. } = local else {
            panic!("not tcp");
        };
        for text in ["one", "", "three"] {
            let send = SockSend {
                stream_id: 1,
                addr: Some(loopback(host_addr.port())),
                data_b64: BASE64.encode(text),
            };
            let ack = reply(&manager, SystemRequest::SockSend(send)).await;
            assert_eq!(ack, SystemResponse::SockWriteAck { stream_id: 1 });
            let mut buf = [0; 16];
            let (n, from) = host
                .recv_from(&mut buf)
                .await
                .unwrap_or_else(|e| panic!("{e}"));
            assert_eq!((buf.get(..n), from.port()), (Some(text.as_bytes()), port));
            host.send_to(text.as_bytes(), from)
                .await
                .unwrap_or_else(|e| panic!("{e}"));
            let SystemResponse::SockDatagram(got) = event(&mut events).await else {
                panic!("no datagram");
            };
            assert_eq!(got.data_b64, BASE64.encode(text));
            assert_eq!(got.from, loopback(host_addr.port()));
        }
        // After a connect, a send needs no address.
        let connected = reply(
            &manager,
            SystemRequest::SockConnect(datagram(1, &loopback(host_addr.port()))),
        )
        .await;
        assert!(matches!(
            connected,
            SystemResponse::SockOpened { peer: Some(_), .. }
        ));
        let send = SockSend {
            stream_id: 1,
            addr: None,
            data_b64: BASE64.encode("tail"),
        };
        reply(&manager, SystemRequest::SockSend(send)).await;
        let mut buf = [0; 16];
        let (n, _) = host
            .recv_from(&mut buf)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(buf.get(..n), Some(b"tail".as_slice()));
    }

    #[tokio::test]
    async fn udp_connects_without_a_bind() {
        let host = tokio::net::UdpSocket::bind("127.0.0.1:0")
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        let port = host.local_addr().unwrap_or_else(|e| panic!("{e}")).port();
        let (tx, _events) = mpsc::channel(8);
        let manager = SockManager::new(tx);
        let connected = reply(
            &manager,
            SystemRequest::SockConnect(datagram(1, &loopback(port))),
        )
        .await;
        assert!(matches!(
            connected,
            SystemResponse::SockOpened { stream_id: 1, .. }
        ));
        let send = SockSend {
            stream_id: 1,
            addr: None,
            data_b64: BASE64.encode("hi"),
        };
        reply(&manager, SystemRequest::SockSend(send)).await;
        let mut buf = [0; 4];
        let (n, _) = host
            .recv_from(&mut buf)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(buf.get(..n), Some(b"hi".as_slice()));
    }

    #[tokio::test]
    async fn keepalive_reaches_the_socket() {
        let host = std::net::TcpListener::bind("127.0.0.1:0").unwrap_or_else(|e| panic!("{e}"));
        let port = host.local_addr().unwrap_or_else(|e| panic!("{e}")).port();
        let (tx, _events) = mpsc::channel(8);
        let manager = SockManager::new(tx);
        reply(
            &manager,
            SystemRequest::SockConnect(open(1, &loopback(port))),
        )
        .await;
        let read = || {
            let entries = lock(&manager.shared.entries);
            let Some(Entry::Stream {
                sock: Some(sock), ..
            }) = entries.get(&1)
            else {
                panic!("no socket");
            };
            (
                sock.keepalive().unwrap_or_else(|e| panic!("{e}")),
                sock.tcp_keepalive_time().unwrap_or_else(|e| panic!("{e}")),
            )
        };
        assert!(!read().0);
        for option in [SockOption::KeepAlive(true), SockOption::KeepIdle(7)] {
            let ack = reply(
                &manager,
                SystemRequest::SockSetOpt {
                    stream_id: 1,
                    option,
                },
            )
            .await;
            assert_eq!(ack, SystemResponse::SockSetOptAck { stream_id: 1 });
        }
        assert_eq!(read(), (true, Duration::from_secs(7)));
    }

    #[tokio::test]
    async fn a_write_after_the_peer_closed_fails() {
        let host = std::net::TcpListener::bind("127.0.0.1:0").unwrap_or_else(|e| panic!("{e}"));
        let port = host.local_addr().unwrap_or_else(|e| panic!("{e}")).port();
        let (tx, _events) = mpsc::channel(64);
        let manager = SockManager::new(tx);
        reply(
            &manager,
            SystemRequest::SockConnect(open(1, &loopback(port))),
        )
        .await;
        drop(host.accept().unwrap_or_else(|e| panic!("{e}")));
        // The first write can succeed. The peer then answers with a reset.
        let mut errno = None;
        for _ in 0..50 {
            if let SystemResponse::SockFailed { errno: name, .. } =
                reply(&manager, write(1, "x", false)).await
            {
                errno = Some(name);
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            matches!(errno.as_deref(), Some("EPIPE" | "ECONNRESET")),
            "{errno:?}"
        );
    }
}
