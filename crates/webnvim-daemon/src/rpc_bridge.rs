use std::collections::VecDeque;
use std::io::{self, Cursor};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};
use bytes::{BufMut, Bytes, BytesMut};
use futures_util::{SinkExt, StreamExt};
use rmpv::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::sync::mpsc;
use tokio::time::{Instant, MissedTickBehavior};
use tracing::{debug, warn};
use webnvim_protocol::{DEFAULT_WS_HEARTBEAT_SECS, NVIM_UI_DETACH, RPC_REQUEST, RPC_RESPONSE};

use crate::session::NvimSession;

const DETACH_MSGID: u64 = u32::MAX as u64;
const DETACH_ACK_TIMEOUT: Duration = Duration::from_millis(250);
const WS_OUTBOUND_QUEUE_CAP: usize = 256;

/// WebSocket Ping/Pong heartbeat configuration.
#[derive(Debug, Clone, Copy)]
pub struct HeartbeatConfig {
    /// How often the daemon emits a WebSocket `Ping` frame.
    pub interval: Duration,
    /// How long after sending a `Ping` the daemon waits for a `Pong` or frame activity before closing.
    pub timeout: Duration,
}

impl Default for HeartbeatConfig {
    fn default() -> Self {
        let default_dur = Duration::from_secs(DEFAULT_WS_HEARTBEAT_SECS);
        Self {
            interval: default_dur,
            timeout: default_dur,
        }
    }
}

/// Encodes a Msgpack-RPC `nvim_ui_detach` request frame.
pub fn encode_ui_detach_request(msgid: u64) -> Vec<u8> {
    let req = Value::Array(vec![
        Value::from(RPC_REQUEST),
        Value::from(msgid),
        Value::from(NVIM_UI_DETACH),
        Value::Array(vec![]),
    ]);
    let mut buf = Vec::new();
    let _ = rmpv::encode::write_value(&mut buf, &req);
    buf
}

/// Attempts to extract one complete Msgpack value slice from `buf`.
/// Returns `Ok(Some(len))` when a full value is buffered, `Ok(None)` if more bytes are needed,
/// or `Err` on malformed Msgpack.
pub fn next_msgpack_frame_len(buf: &[u8]) -> Result<Option<usize>, String> {
    if buf.is_empty() {
        return Ok(None);
    }
    let mut cursor = Cursor::new(buf);
    match rmpv::decode::read_value_ref(&mut cursor) {
        Ok(_) => Ok(Some(cursor.position() as usize)),
        Err(rmpv::decode::Error::InvalidMarkerRead(ref e))
        | Err(rmpv::decode::Error::InvalidDataRead(ref e))
            if e.kind() == io::ErrorKind::UnexpectedEof =>
        {
            Ok(None)
        }
        Err(e) => Err(format!("invalid msgpack frame from nvim: {e}")),
    }
}

/// Bridges binary Msgpack-RPC frames between an Axum WebSocket and Neovim's Unix RPC socket
/// using the default 25-second heartbeat configuration.
pub async fn bridge_websocket(ws: WebSocket, session: Arc<NvimSession>) {
    bridge_websocket_with_heartbeat(ws, session, HeartbeatConfig::default()).await;
}

/// Bridges binary Msgpack-RPC frames between an Axum WebSocket and Neovim's Unix RPC socket
/// with configurable Ping/Pong heartbeats and clean `nvim_ui_detach` on disconnect.
pub async fn bridge_websocket_with_heartbeat(
    ws: WebSocket,
    session: Arc<NvimSession>,
    heartbeat: HeartbeatConfig,
) {
    let unix = match session.connect().await {
        Ok(stream) => stream,
        Err(err) => {
            warn!(error = %err, "failed to connect to nvim unix socket");
            return;
        }
    };

    bridge_streams(ws, unix, heartbeat).await;
}

pub(crate) async fn bridge_streams(ws: WebSocket, unix: UnixStream, heartbeat: HeartbeatConfig) {
    let interval_dur = heartbeat.interval.max(Duration::from_millis(1));
    let timeout_dur = heartbeat.timeout.max(Duration::from_millis(1));

    let (mut ws_tx, mut ws_rx) = ws.split();
    let (mut unix_read, mut unix_write) = unix.into_split();

    let (ws_out_tx, mut ws_out_rx) = mpsc::channel::<Message>(WS_OUTBOUND_QUEUE_CAP);
    let mut ws_writer = tokio::spawn(async move {
        while let Some(msg) = ws_out_rx.recv().await {
            if ws_tx.send(msg).await.is_err() {
                return;
            }
        }
    });

    let mut read_buf = BytesMut::with_capacity(16 * 1024);
    let mut tmp = [0_u8; 8192];
    let mut outbound_queue: VecDeque<Message> = VecDeque::new();

    let mut ping_ticker = tokio::time::interval_at(Instant::now() + interval_dur, interval_dur);
    ping_ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut pong_deadline: Option<Instant> = None;

    let mut nvim_exited = false;

    loop {
        // Flush any queued frames non-blockingly first.
        while let Some(msg) = outbound_queue.pop_front() {
            match ws_out_tx.try_send(msg) {
                Ok(()) => {}
                Err(mpsc::error::TrySendError::Full(returned)) => {
                    outbound_queue.push_front(returned);
                    break;
                }
                Err(mpsc::error::TrySendError::Closed(_)) => {
                    break;
                }
            }
        }
        if ws_out_tx.is_closed() {
            break;
        }

        let has_queued = !outbound_queue.is_empty();
        let deadline_fut = async {
            match pong_deadline {
                Some(d) => tokio::time::sleep_until(d).await,
                None => std::future::pending::<()>().await,
            }
        };

        tokio::select! {
            _ = &mut ws_writer => {
                break;
            }
            _ = deadline_fut => {
                debug!("websocket heartbeat pong timeout; closing dead connection");
                let _ = ws_out_tx.try_send(Message::Close(None));
                break;
            }
            _ = ping_ticker.tick() => {
                if ws_out_tx.try_send(Message::Ping(Bytes::new())).is_err() && ws_out_tx.is_closed() {
                    break;
                }
                if pong_deadline.is_none() {
                    pong_deadline = Some(Instant::now() + timeout_dur);
                }
            }
            Ok(permit) = ws_out_tx.reserve(), if has_queued => {
                if let Some(msg) = outbound_queue.pop_front() {
                    permit.send(msg);
                }
            }
            read_res = unix_read.read(&mut tmp), if !has_queued => {
                match read_res {
                    Ok(0) => {
                        debug!("nvim unix socket closed");
                        let _ = ws_out_tx.try_send(Message::Close(None));
                        nvim_exited = true;
                        break;
                    }
                    Ok(n) => {
                        read_buf.put_slice(&tmp[..n]);
                        loop {
                            match next_msgpack_frame_len(&read_buf) {
                                Ok(Some(frame_len)) => {
                                    let frame = read_buf.split_to(frame_len).freeze();
                                    outbound_queue.push_back(Message::Binary(frame));
                                }
                                Ok(None) => break,
                                Err(err) => {
                                    warn!(%err, "msgpack framing error");
                                    nvim_exited = true;
                                    break;
                                }
                            }
                        }
                        if nvim_exited {
                            break;
                        }
                    }
                    Err(err) => {
                        debug!(error = %err, "nvim unix socket read error");
                        nvim_exited = true;
                        break;
                    }
                }
            }
            ws_msg = ws_rx.next() => {
                match ws_msg {
                    Some(Ok(Message::Binary(data))) => {
                        pong_deadline = None;
                        if unix_write.write_all(&data).await.is_err()
                            || unix_write.flush().await.is_err()
                        {
                            nvim_exited = true;
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_)))
                    | Some(Ok(Message::Ping(_)))
                    | Some(Ok(Message::Text(_))) => {
                        pong_deadline = None;
                    }
                    Some(Ok(Message::Close(_))) | None => {
                        break;
                    }
                    Some(Err(err)) => {
                        debug!(error = %err, "websocket receive error");
                        break;
                    }
                }
            }
        }
    }

    drop(ws_out_tx);
    let _ = tokio::time::timeout(Duration::from_millis(50), &mut ws_writer).await;
    ws_writer.abort();

    if !nvim_exited {
        detach_ui_before_shutdown(&mut unix_write, &mut unix_read, &mut read_buf).await;
    }
    let _ = unix_write.shutdown().await;
}

async fn detach_ui_before_shutdown(
    unix_write: &mut tokio::net::unix::OwnedWriteHalf,
    unix_read: &mut tokio::net::unix::OwnedReadHalf,
    read_buf: &mut BytesMut,
) {
    let detach_req = encode_ui_detach_request(DETACH_MSGID);
    if unix_write.write_all(&detach_req).await.is_err() || unix_write.flush().await.is_err() {
        return;
    }

    // Wait briefly for Neovim to acknowledge `nvim_ui_detach` so detach is processed
    // cleanly before closing the Unix RPC channel.
    let _ = tokio::time::timeout(DETACH_ACK_TIMEOUT, async {
        let mut tmp = [0_u8; 4096];
        loop {
            while let Ok(Some(frame_len)) = next_msgpack_frame_len(read_buf) {
                let frame = read_buf.split_to(frame_len);
                if is_detach_response(&frame) {
                    return;
                }
            }
            match unix_read.read(&mut tmp).await {
                Ok(0) | Err(_) => return,
                Ok(n) => read_buf.put_slice(&tmp[..n]),
            }
        }
    })
    .await;
}

fn is_detach_response(frame: &[u8]) -> bool {
    let mut cursor = Cursor::new(frame);
    let Ok(Value::Array(arr)) = rmpv::decode::read_value(&mut cursor) else {
        return false;
    };
    arr.len() >= 4
        && arr[0].as_u64() == Some(RPC_RESPONSE)
        && arr[1].as_u64() == Some(DETACH_MSGID)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::Router;
    use axum::extract::WebSocketUpgrade;
    use axum::routing::get;
    use tempfile::TempDir;
    use tokio::net::{TcpListener, UnixListener};
    use tokio_tungstenite::connect_async;

    #[test]
    fn frames_partial_and_concatenated_msgpack_values() {
        let mut encoded = Vec::new();
        let v1 = Value::Array(vec![Value::from(2), Value::from("redraw"), Value::Array(vec![])]);
        let v2 = Value::Array(vec![Value::from(1), Value::from(1), Value::Nil, Value::Nil]);
        rmpv::encode::write_value(&mut encoded, &v1).unwrap();
        let len1 = encoded.len();
        rmpv::encode::write_value(&mut encoded, &v2).unwrap();

        // Partial slice returns None
        assert_eq!(next_msgpack_frame_len(&encoded[..len1 - 1]).unwrap(), None);
        // Full slice yields exact boundary of first frame
        assert_eq!(next_msgpack_frame_len(&encoded).unwrap(), Some(len1));
        // Second frame yields remaining bytes
        assert_eq!(
            next_msgpack_frame_len(&encoded[len1..]).unwrap(),
            Some(encoded.len() - len1)
        );
    }

    #[tokio::test]
    async fn bridge_sends_nvim_ui_detach_on_websocket_close() {
        let dir = TempDir::new().unwrap();
        let sock_path = dir.path().join("mock-nvim.sock");
        let unix_listener = UnixListener::bind(&sock_path).unwrap();

        let (detach_tx, detach_rx) = tokio::sync::oneshot::channel::<String>();
        let server_sock_task = tokio::spawn(async move {
            let (mut stream, _) = unix_listener.accept().await.unwrap();
            let mut buf = BytesMut::new();
            let mut tmp = [0_u8; 1024];
            loop {
                let n = stream.read(&mut tmp).await.unwrap();
                if n == 0 {
                    break;
                }
                buf.put_slice(&tmp[..n]);
                if let Ok(Some(len)) = next_msgpack_frame_len(&buf) {
                    let frame = buf.split_to(len);
                    let mut cursor = Cursor::new(&frame[..]);
                    let val = rmpv::decode::read_value(&mut cursor).unwrap();
                    let arr = val.as_array().unwrap();
                    if arr[0].as_u64() == Some(RPC_REQUEST) {
                        let msgid = arr[1].as_u64().unwrap();
                        let method = arr[2].as_str().unwrap().to_string();
                        let resp = Value::Array(vec![
                            Value::from(RPC_RESPONSE),
                            Value::from(msgid),
                            Value::Nil,
                            Value::Nil,
                        ]);
                        let mut out = Vec::new();
                        rmpv::encode::write_value(&mut out, &resp).unwrap();
                        let _ = stream.write_all(&out).await;
                        let _ = detach_tx.send(method);
                        break;
                    }
                }
            }
        });

        let sock_for_ws = sock_path.clone();
        let app = Router::new().route(
            "/ws",
            get(move |ws: WebSocketUpgrade| {
                let path = sock_for_ws.clone();
                async move {
                    ws.on_upgrade(move |socket| async move {
                        let unix = UnixStream::connect(&path).await.unwrap();
                        bridge_streams(socket, unix, HeartbeatConfig::default()).await;
                    })
                }
            }),
        );

        let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = tcp.local_addr().unwrap();
        let http_task = tokio::spawn(async move {
            let _ = axum::serve(tcp, app).await;
        });

        let (mut ws, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
        let _ = ws.close(None).await;

        let method = tokio::time::timeout(Duration::from_secs(2), detach_rx)
            .await
            .expect("timeout waiting for detach frame")
            .expect("detach channel closed");
        assert_eq!(method, NVIM_UI_DETACH);

        let _ = server_sock_task.await;
        http_task.abort();
    }
}
