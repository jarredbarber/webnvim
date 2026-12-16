use std::collections::{HashMap, VecDeque};
use std::io::Cursor;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, bail};
use axum::extract::ws::{Message, WebSocket};
use bytes::{BufMut, Bytes, BytesMut};
use futures_util::{Sink, SinkExt, StreamExt};
use rmpv::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::sync::mpsc;
use tokio::time::{Instant, MissedTickBehavior};
use tracing::{debug, warn};
use webnvim_protocol::{
    DEFAULT_WS_HEARTBEAT_SECS, NOTIFY_IMAGE, NVIM_UI_ATTACH, NVIM_UI_DETACH, NVIM_UI_TRY_RESIZE,
    RPC_NOTIFICATION, RPC_REQUEST, RPC_RESPONSE,
};

use crate::image_service::SessionImageRegistry;
use crate::session::{AttachGuard, NvimSession};

const DETACH_MSGID: u64 = u32::MAX as u64;
const DETACH_ACK_TIMEOUT: Duration = Duration::from_millis(250);
const WS_OUTBOUND_QUEUE_CAP: usize = 256;
const WS_WRITE_BATCH_MAX: usize = 64;
const UNIX_READ_BUF_SIZE: usize = 64 * 1024;
const DEFAULT_CLIENT_RPC_TIMEOUT_SECS: u64 = 2;
const TIMED_OUT_MSGID_HISTORY_CAP: usize = 256;
const MAX_MSGPACK_DEPTH: usize = 256;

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

/// Configuration for `rpc_bridge` heartbeats and Neovim-to-browser RPC request timeouts.
#[derive(Debug, Clone)]
pub struct BridgeConfig {
    pub heartbeat: HeartbeatConfig,
    /// Maximum time Neovim-originated `RPC_REQUEST` calls wait for a browser `RPC_RESPONSE`.
    pub client_request_timeout: Duration,
    /// Optional session image placement registry for authorizing non-workspace temp assets.
    pub image_registry: Option<Arc<SessionImageRegistry>>,
}

impl Default for BridgeConfig {
    fn default() -> Self {
        Self {
            heartbeat: HeartbeatConfig::default(),
            client_request_timeout: Duration::from_secs(DEFAULT_CLIENT_RPC_TIMEOUT_SECS),
            image_registry: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
enum RpcFrameHeader {
    Request {
        msgid: u64,
        viewport: Option<(u16, u16)>,
    },
    Response {
        msgid: u64,
    },
    ImageNotification {
        payload: Value,
    },
}

fn parse_viewport_from_request(arr: &[Value]) -> Option<(u16, u16)> {
    let method = arr[2].as_str()?;
    if method != NVIM_UI_ATTACH && method != NVIM_UI_TRY_RESIZE {
        return None;
    }
    let params = arr[3].as_array()?;
    if params.len() < 2 {
        return None;
    }
    let cols = params[0].as_u64()?.clamp(1, u16::MAX as u64) as u16;
    let rows = params[1].as_u64()?.clamp(1, u16::MAX as u64) as u16;
    Some((cols, rows))
}

fn extract_notification_payload(arr: &[Value], expected_method: &str) -> Option<Value> {
    if arr.len() >= 3
        && arr[0].as_u64() == Some(RPC_NOTIFICATION)
        && arr[1].as_str() == Some(expected_method)
    {
        arr[2].as_array()?.first().cloned()
    } else {
        None
    }
}

fn decode_rpc_array(frame: &[u8]) -> Option<Vec<Value>> {
    let mut cursor = Cursor::new(frame);
    match rmpv::decode::read_value(&mut cursor).ok()? {
        Value::Array(arr) => Some(arr),
        _ => None,
    }
}

fn read_msgpack_array_len(buf: &[u8], pos: usize) -> Option<(usize, usize)> {
    let &marker = buf.get(pos)?;
    let next = pos + 1;
    match marker {
        0x90..=0x9f => Some(((marker & 0x0f) as usize, next)),
        0xdc => {
            let (len, elem_pos) = read_be_u16(buf, next)?;
            Some((len as usize, elem_pos))
        }
        0xdd => {
            let (len, elem_pos) = read_be_u32(buf, next)?;
            Some((len as usize, elem_pos))
        }
        _ => None,
    }
}

fn read_msgpack_u64(buf: &[u8], pos: usize) -> Option<(u64, usize)> {
    let &marker = buf.get(pos)?;
    let next = pos + 1;
    match marker {
        0x00..=0x7f => Some((marker as u64, next)),
        0xcc => Some((*buf.get(next)? as u64, next + 1)),
        0xcd => {
            let (v, after) = read_be_u16(buf, next)?;
            Some((v as u64, after))
        }
        0xce => {
            let (v, after) = read_be_u32(buf, next)?;
            Some((v as u64, after))
        }
        0xcf => {
            let end = next.checked_add(8)?;
            let bytes: [u8; 8] = buf.get(next..end)?.try_into().ok()?;
            Some((u64::from_be_bytes(bytes), end))
        }
        _ => None,
    }
}

fn read_msgpack_str(buf: &[u8], pos: usize) -> Option<(&str, usize)> {
    let &marker = buf.get(pos)?;
    let next = pos + 1;
    let (len, data_pos) = match marker {
        0xa0..=0xbf => ((marker & 0x1f) as usize, next),
        0xd9 => (*buf.get(next)? as usize, next + 1),
        0xda => {
            let (len, after) = read_be_u16(buf, next)?;
            (len as usize, after)
        }
        0xdb => {
            let (len, after) = read_be_u32(buf, next)?;
            (len as usize, after)
        }
        _ => return None,
    };
    let end = skip_bytes(buf, data_pos, len)?;
    let s = std::str::from_utf8(buf.get(data_pos..end)?).ok()?;
    Some((s, end))
}

fn should_decode_rpc_frame(frame: &[u8], inspect_images: bool) -> bool {
    let Some((arr_len, pos)) = read_msgpack_array_len(frame, 0) else {
        return false;
    };
    if arr_len < 3 {
        return false;
    }
    let Some((msg_type, pos)) = read_msgpack_u64(frame, pos) else {
        return false;
    };
    match msg_type {
        RPC_REQUEST | RPC_RESPONSE => arr_len >= 4,
        RPC_NOTIFICATION => {
            if !inspect_images {
                return false;
            }
            matches!(read_msgpack_str(frame, pos), Some((method, _)) if method == NOTIFY_IMAGE)
        }
        _ => false,
    }
}

fn inspect_rpc_frame(
    frame: &[u8],
    inspect_images: bool,
    inspect_viewport: bool,
) -> Option<RpcFrameHeader> {
    if !should_decode_rpc_frame(frame, inspect_images) {
        return None;
    }
    let arr = decode_rpc_array(frame)?;
    if arr.len() < 3 {
        return None;
    }
    let msg_type = arr[0].as_u64()?;
    match msg_type {
        RPC_REQUEST if arr.len() >= 4 => {
            let msgid = arr[1].as_u64()?;
            let viewport = inspect_viewport
                .then(|| parse_viewport_from_request(&arr))
                .flatten();
            Some(RpcFrameHeader::Request { msgid, viewport })
        }
        RPC_RESPONSE if arr.len() >= 4 => {
            let msgid = arr[1].as_u64()?;
            Some(RpcFrameHeader::Response { msgid })
        }
        RPC_NOTIFICATION if inspect_images => {
            let payload = extract_notification_payload(&arr, NOTIFY_IMAGE)?;
            Some(RpcFrameHeader::ImageNotification { payload })
        }
        _ => None,
    }
}

/// Decodes a single Msgpack-RPC request frame `[0, msgid, method, params]`.
pub fn decode_rpc_request(frame: &[u8]) -> Option<(u64, String, Vec<Value>)> {
    let arr = decode_rpc_array(frame)?;
    if arr.len() >= 4 && arr[0].as_u64() == Some(RPC_REQUEST) {
        let msgid = arr[1].as_u64()?;
        let method = arr[2].as_str()?.to_string();
        let params = arr[3].as_array()?.clone();
        Some((msgid, method, params))
    } else {
        None
    }
}

/// Decodes a single Msgpack-RPC response frame `[1, msgid, error, result]`.
pub fn decode_rpc_response(frame: &[u8]) -> Option<(u64, Value, Value)> {
    let arr = decode_rpc_array(frame)?;
    if arr.len() >= 4 && arr[0].as_u64() == Some(RPC_RESPONSE) {
        Some((arr[1].as_u64()?, arr[2].clone(), arr[3].clone()))
    } else {
        None
    }
}

/// Decodes a single Msgpack-RPC notification frame matching `expected_method` and returns its
/// first parameter payload.
pub fn decode_rpc_notification(frame: &[u8], expected_method: &str) -> Option<Value> {
    let arr = decode_rpc_array(frame)?;
    extract_notification_payload(&arr, expected_method)
}

/// Encodes a Msgpack-RPC request frame `[0, msgid, method, params]`.
pub fn encode_rpc_request(msgid: u64, method: &str, params: Vec<Value>) -> Vec<u8> {
    let req = Value::Array(vec![
        Value::from(RPC_REQUEST),
        Value::from(msgid),
        Value::from(method),
        Value::Array(params),
    ]);
    let mut buf = Vec::new();
    let _ = rmpv::encode::write_value(&mut buf, &req);
    buf
}

/// Encodes a Msgpack-RPC response frame `[1, msgid, error, result]`.
pub fn encode_rpc_response(msgid: u64, error: Value, result: Value) -> Vec<u8> {
    let resp = Value::Array(vec![
        Value::from(RPC_RESPONSE),
        Value::from(msgid),
        error,
        result,
    ]);
    let mut buf = Vec::new();
    let _ = rmpv::encode::write_value(&mut buf, &resp);
    buf
}

/// Sends a Msgpack-RPC request on `stream` and awaits the matching `RPC_RESPONSE` within `timeout`.
pub async fn call_rpc_request(
    stream: &mut UnixStream,
    msgid: u64,
    method: &str,
    params: Vec<Value>,
    timeout: Duration,
) -> anyhow::Result<Value> {
    let encoded = encode_rpc_request(msgid, method, params);
    stream
        .write_all(&encoded)
        .await
        .with_context(|| format!("write {method}"))?;
    stream
        .flush()
        .await
        .with_context(|| format!("flush {method}"))?;

    tokio::time::timeout(timeout, async {
        let mut buf = BytesMut::with_capacity(1024);
        let mut tmp = [0_u8; 1024];
        loop {
            while let Some(frame_len) =
                next_msgpack_frame_len(&buf).map_err(|e| anyhow::anyhow!(e))?
            {
                let frame = buf.split_to(frame_len);
                if let Some((resp_msgid, err, res)) = decode_rpc_response(&frame) {
                    if resp_msgid == msgid {
                        if !err.is_nil() {
                            bail!("{method} error: {err:?}");
                        }
                        return Ok(res);
                    }
                }
            }
            let n = stream
                .read(&mut tmp)
                .await
                .with_context(|| format!("read {method}"))?;
            if n == 0 {
                bail!("nvim socket closed during rpc");
            }
            buf.put_slice(&tmp[..n]);
        }
    })
    .await
    .with_context(|| format!("timed out waiting for {method} response"))?
}

fn skip_bytes(buf: &[u8], pos: usize, len: usize) -> Option<usize> {
    pos.checked_add(len).filter(|&end| end <= buf.len())
}

fn read_be_u16(buf: &[u8], pos: usize) -> Option<(u16, usize)> {
    let end = pos.checked_add(2)?;
    let bytes: [u8; 2] = buf.get(pos..end)?.try_into().ok()?;
    Some((u16::from_be_bytes(bytes), end))
}

fn read_be_u32(buf: &[u8], pos: usize) -> Option<(u32, usize)> {
    let end = pos.checked_add(4)?;
    let bytes: [u8; 4] = buf.get(pos..end)?.try_into().ok()?;
    Some((u32::from_be_bytes(bytes), end))
}

fn skip_msgpack_sequence(
    buf: &[u8],
    mut pos: usize,
    count: usize,
    child_depth: usize,
) -> Result<Option<usize>, String> {
    for _ in 0..count {
        match skip_msgpack_value_at(buf, pos, child_depth)? {
            Some(next_pos) => pos = next_pos,
            None => return Ok(None),
        }
    }
    Ok(Some(pos))
}

fn skip_msgpack_pairs(
    buf: &[u8],
    mut pos: usize,
    count: usize,
    child_depth: usize,
) -> Result<Option<usize>, String> {
    for _ in 0..count {
        match skip_msgpack_value_at(buf, pos, child_depth)? {
            Some(val_pos) => match skip_msgpack_value_at(buf, val_pos, child_depth)? {
                Some(next_pos) => pos = next_pos,
                None => return Ok(None),
            },
            None => return Ok(None),
        }
    }
    Ok(Some(pos))
}

fn skip_msgpack_value_at(
    buf: &[u8],
    pos: usize,
    depth: usize,
) -> Result<Option<usize>, String> {
    if depth > MAX_MSGPACK_DEPTH {
        return Err("msgpack frame exceeded maximum nesting depth".to_string());
    }
    let Some(&marker) = buf.get(pos) else {
        return Ok(None);
    };
    let next = pos + 1;
    match marker {
        0x00..=0x7f | 0xc0 | 0xc2 | 0xc3 | 0xe0..=0xff => Ok(Some(next)),
        0xc1 => Err("invalid msgpack marker 0xc1".to_string()),
        0xcc | 0xd0 => Ok(skip_bytes(buf, next, 1)),
        0xcd | 0xd1 | 0xd4 => Ok(skip_bytes(buf, next, 2)),
        0xd5 => Ok(skip_bytes(buf, next, 3)),
        0xca | 0xce | 0xd2 => Ok(skip_bytes(buf, next, 4)),
        0xd6 => Ok(skip_bytes(buf, next, 5)),
        0xcb | 0xcf | 0xd3 => Ok(skip_bytes(buf, next, 8)),
        0xd7 => Ok(skip_bytes(buf, next, 9)),
        0xd8 => Ok(skip_bytes(buf, next, 17)),
        0xa0..=0xbf => Ok(skip_bytes(buf, next, (marker & 0x1f) as usize)),
        0xd9 | 0xc4 => {
            let Some(&len) = buf.get(next) else {
                return Ok(None);
            };
            Ok(skip_bytes(buf, next + 1, len as usize))
        }
        0xda | 0xc5 => {
            let Some((len, data_pos)) = read_be_u16(buf, next) else {
                return Ok(None);
            };
            Ok(skip_bytes(buf, data_pos, len as usize))
        }
        0xdb | 0xc6 => {
            let Some((len, data_pos)) = read_be_u32(buf, next) else {
                return Ok(None);
            };
            Ok(skip_bytes(buf, data_pos, len as usize))
        }
        0xc7 => {
            let Some(&len) = buf.get(next) else {
                return Ok(None);
            };
            Ok((len as usize)
                .checked_add(1)
                .and_then(|total| skip_bytes(buf, next + 1, total)))
        }
        0xc8 => {
            let Some((len, data_pos)) = read_be_u16(buf, next) else {
                return Ok(None);
            };
            Ok((len as usize)
                .checked_add(1)
                .and_then(|total| skip_bytes(buf, data_pos, total)))
        }
        0xc9 => {
            let Some((len, data_pos)) = read_be_u32(buf, next) else {
                return Ok(None);
            };
            Ok((len as usize)
                .checked_add(1)
                .and_then(|total| skip_bytes(buf, data_pos, total)))
        }
        0x90..=0x9f => skip_msgpack_sequence(buf, next, (marker & 0x0f) as usize, depth + 1),
        0xdc => {
            let Some((count, elem_pos)) = read_be_u16(buf, next) else {
                return Ok(None);
            };
            skip_msgpack_sequence(buf, elem_pos, count as usize, depth + 1)
        }
        0xdd => {
            let Some((count, elem_pos)) = read_be_u32(buf, next) else {
                return Ok(None);
            };
            skip_msgpack_sequence(buf, elem_pos, count as usize, depth + 1)
        }
        0x80..=0x8f => skip_msgpack_pairs(buf, next, (marker & 0x0f) as usize, depth + 1),
        0xde => {
            let Some((count, elem_pos)) = read_be_u16(buf, next) else {
                return Ok(None);
            };
            skip_msgpack_pairs(buf, elem_pos, count as usize, depth + 1)
        }
        0xdf => {
            let Some((count, elem_pos)) = read_be_u32(buf, next) else {
                return Ok(None);
            };
            skip_msgpack_pairs(buf, elem_pos, count as usize, depth + 1)
        }
    }
}

/// Zero-allocation cursor scanner that returns the byte length of one complete Msgpack value
/// at the start of `buf`, `Ok(None)` if truncated, or `Err` on `0xc1` or excessive nesting depth.
pub fn skip_msgpack_value(buf: &[u8]) -> Result<Option<usize>, String> {
    skip_msgpack_value_at(buf, 0, 0)
}

/// Attempts to extract one complete Msgpack value slice from `buf`.
/// Returns `Ok(Some(len))` when a full value is buffered, `Ok(None)` if more bytes are needed,
/// or `Err` on malformed Msgpack.
pub fn next_msgpack_frame_len(buf: &[u8]) -> Result<Option<usize>, String> {
    skip_msgpack_value(buf)
}

/// Bridges binary Msgpack-RPC frames between an Axum WebSocket and Neovim's Unix RPC socket
/// with configurable Ping/Pong heartbeats and clean `nvim_ui_detach` on disconnect.
pub async fn bridge_websocket_with_heartbeat(
    ws: WebSocket,
    session: Arc<NvimSession>,
    heartbeat: HeartbeatConfig,
) {
    let attach_guard = session.reserve_attach();
    bridge_websocket_with_guard(ws, attach_guard, heartbeat).await;
}

/// Bridges binary Msgpack-RPC frames using a pre-reserved [`AttachGuard`] so attach/detach
/// refcounting spans the WebSocket upgrade handshake without double-counting.
pub async fn bridge_websocket_with_guard(
    ws: WebSocket,
    attach_guard: AttachGuard,
    heartbeat: HeartbeatConfig,
) {
    let session = attach_guard.session();
    let unix = match session.connect().await {
        Ok(stream) => stream,
        Err(err) => {
            warn!(error = %err, "failed to connect to nvim unix socket");
            return;
        }
    };

    bridge_streams_with_config(
        ws,
        unix,
        BridgeConfig {
            heartbeat,
            image_registry: Some(Arc::clone(&session.image_registry)),
            ..Default::default()
        },
        Some(session),
    )
    .await;
}

async fn run_ws_writer<S, E>(
    mut ws_tx: S,
    mut ws_out_rx: mpsc::Receiver<Message>,
    mut ping_rx: mpsc::Receiver<()>,
) where
    S: Sink<Message, Error = E> + Unpin,
{
    let mut ping_open = true;
    loop {
        let first = tokio::select! {
            biased;
            ping = ping_rx.recv(), if ping_open => {
                match ping {
                    Some(()) => Message::Ping(Bytes::new()),
                    None => {
                        ping_open = false;
                        continue;
                    }
                }
            }
            msg = ws_out_rx.recv() => {
                match msg {
                    Some(msg) => msg,
                    None => return,
                }
            }
        };

        let mut close_queued = matches!(first, Message::Close(_));
        if ws_tx.feed(first).await.is_err() {
            return;
        }

        let mut batch_count = 1_usize;
        let mut out_closed = false;
        while !close_queued && batch_count < WS_WRITE_BATCH_MAX {
            if ping_open {
                match ping_rx.try_recv() {
                    Ok(()) => {
                        if ws_tx.feed(Message::Ping(Bytes::new())).await.is_err() {
                            return;
                        }
                        batch_count += 1;
                        continue;
                    }
                    Err(mpsc::error::TryRecvError::Disconnected) => {
                        ping_open = false;
                    }
                    Err(mpsc::error::TryRecvError::Empty) => {}
                }
            }

            match ws_out_rx.try_recv() {
                Ok(msg) => {
                    close_queued = matches!(msg, Message::Close(_));
                    if ws_tx.feed(msg).await.is_err() {
                        return;
                    }
                    batch_count += 1;
                }
                Err(mpsc::error::TryRecvError::Empty) => break,
                Err(mpsc::error::TryRecvError::Disconnected) => {
                    out_closed = true;
                    break;
                }
            }
        }

        if ws_tx.flush().await.is_err() || out_closed || close_queued {
            return;
        }
    }
}

pub(crate) async fn bridge_streams_with_config(
    ws: WebSocket,
    unix: UnixStream,
    config: BridgeConfig,
    session: Option<&NvimSession>,
) {
    let interval_dur = config.heartbeat.interval.max(Duration::from_millis(1));
    let timeout_dur = config.heartbeat.timeout.max(Duration::from_millis(1));
    let req_timeout_dur = config.client_request_timeout.max(Duration::from_millis(1));

    let (ws_tx, mut ws_rx) = ws.split();
    let (mut unix_read, mut unix_write) = unix.into_split();

    let (ws_out_tx, ws_out_rx) = mpsc::channel::<Message>(WS_OUTBOUND_QUEUE_CAP);
    // Dedicated 1-slot control channel for heartbeat pings so Ping frames are never dropped
    // or starved behind a saturated outbound data queue, while coalescing repeated ticks.
    let (ping_tx, ping_rx) = mpsc::channel::<()>(1);
    let mut ws_writer = tokio::spawn(run_ws_writer(ws_tx, ws_out_rx, ping_rx));

    let mut read_buf = BytesMut::with_capacity(UNIX_READ_BUF_SIZE);
    let mut ws_read_buf = BytesMut::with_capacity(8 * 1024);
    let mut tmp = vec![0_u8; UNIX_READ_BUF_SIZE];
    let mut outbound_queue: VecDeque<Message> = VecDeque::new();
    let mut pending_nvim_requests: HashMap<u64, Instant> = HashMap::new();
    let mut timed_out_msgids: VecDeque<u64> = VecDeque::new();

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
        let next_req_deadline = pending_nvim_requests.values().min().copied();
        let req_deadline_fut = async {
            match next_req_deadline {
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
            _ = req_deadline_fut => {
                let now = Instant::now();
                let expired: Vec<u64> = pending_nvim_requests
                    .iter()
                    .filter_map(|(&msgid, &deadline)| (deadline <= now).then_some(msgid))
                    .collect();
                for msgid in expired {
                    pending_nvim_requests.remove(&msgid);
                    if timed_out_msgids.len() >= TIMED_OUT_MSGID_HISTORY_CAP {
                        timed_out_msgids.pop_front();
                    }
                    timed_out_msgids.push_back(msgid);
                    debug!(msgid, "synthesizing timeout response for unanswered nvim RPC_REQUEST");
                    let err_resp = encode_rpc_response(
                        msgid,
                        Value::from("webnvim: client RPC request timed out"),
                        Value::Nil,
                    );
                    if unix_write.write_all(&err_resp).await.is_err()
                        || unix_write.flush().await.is_err()
                    {
                        nvim_exited = true;
                        break;
                    }
                }
                if nvim_exited {
                    break;
                }
            }
            _ = ping_ticker.tick() => {
                match ping_tx.try_send(()) {
                    Ok(()) | Err(mpsc::error::TrySendError::Full(())) => {
                        if pong_deadline.is_none() {
                            pong_deadline = Some(Instant::now() + timeout_dur);
                        }
                    }
                    Err(mpsc::error::TrySendError::Closed(())) => {
                        break;
                    }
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
                                    match inspect_rpc_frame(
                                        &frame,
                                        config.image_registry.is_some(),
                                        false,
                                    ) {
                                        Some(RpcFrameHeader::Request { msgid, .. }) => {
                                            pending_nvim_requests
                                                .insert(msgid, Instant::now() + req_timeout_dur);
                                        }
                                        Some(RpcFrameHeader::ImageNotification { payload }) => {
                                            if let Some(reg) = &config.image_registry {
                                                reg.handle_rpc_notification(&payload);
                                            }
                                        }
                                        _ => {}
                                    }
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
                        if let Some(sess) = session {
                            sess.on_client_activity();
                        }
                        ws_read_buf.put_slice(&data);
                        loop {
                            match next_msgpack_frame_len(&ws_read_buf) {
                                Ok(Some(frame_len)) => {
                                    let frame = ws_read_buf.split_to(frame_len);
                                    match inspect_rpc_frame(&frame, false, session.is_some()) {
                                        Some(RpcFrameHeader::Request {
                                            viewport: Some((cols, rows)),
                                            ..
                                        }) => {
                                            if let Some(sess) = session {
                                                sess.set_viewport(cols, rows);
                                            }
                                        }
                                        Some(RpcFrameHeader::Response { msgid })
                                            if pending_nvim_requests.remove(&msgid).is_none()
                                                && timed_out_msgids.contains(&msgid) =>
                                        {
                                            debug!(
                                                msgid,
                                                "dropping stale client RPC_RESPONSE after timeout"
                                            );
                                            continue;
                                        }
                                        _ => {}
                                    }
                                    if unix_write.write_all(&frame).await.is_err() {
                                        nvim_exited = true;
                                        break;
                                    }
                                }
                                Ok(None) => break,
                                Err(err) => {
                                    warn!(%err, "invalid msgpack frame from websocket client");
                                    ws_read_buf.clear();
                                    break;
                                }
                            }
                        }
                        if !nvim_exited && unix_write.flush().await.is_err() {
                            nvim_exited = true;
                        }
                        if nvim_exited {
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

    drop(ping_tx);
    drop(ws_out_tx);
    let _ = tokio::time::timeout(Duration::from_millis(50), &mut ws_writer).await;
    ws_writer.abort();

    if !nvim_exited {
        // Unblock any pending Neovim-originated rpcrequest calls before detaching the UI.
        for (msgid, _) in pending_nvim_requests.drain() {
            let err_resp =
                encode_rpc_response(msgid, Value::from("webnvim: client disconnected"), Value::Nil);
            if unix_write.write_all(&err_resp).await.is_err() {
                break;
            }
        }
        let _ = unix_write.flush().await;
        detach_ui_before_shutdown(&mut unix_write, &mut unix_read, &mut read_buf).await;
    }
    let _ = unix_write.shutdown().await;
}

async fn detach_ui_before_shutdown(
    unix_write: &mut tokio::net::unix::OwnedWriteHalf,
    unix_read: &mut tokio::net::unix::OwnedReadHalf,
    read_buf: &mut BytesMut,
) {
    let detach_req = encode_rpc_request(DETACH_MSGID, NVIM_UI_DETACH, Vec::new());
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
                if matches!(
                    inspect_rpc_frame(&frame, false, false),
                    Some(RpcFrameHeader::Response { msgid: DETACH_MSGID })
                ) {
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

    async fn spawn_ws_bridge_server(
        sock_path: std::path::PathBuf,
        heartbeat: HeartbeatConfig,
    ) -> (std::net::SocketAddr, tokio::task::JoinHandle<()>) {
        let app = Router::new().route(
            "/ws",
            get(move |ws: WebSocketUpgrade| {
                let path = sock_path.clone();
                async move {
                    ws.on_upgrade(move |socket| async move {
                        let unix = UnixStream::connect(&path).await.unwrap();
                        bridge_streams_with_config(
                            socket,
                            unix,
                            BridgeConfig {
                                heartbeat,
                                ..Default::default()
                            },
                            None,
                        )
                        .await;
                    })
                }
            }),
        );
        let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = tcp.local_addr().unwrap();
        let http_task = tokio::spawn(async move {
            let _ = axum::serve(tcp, app).await;
        });
        (addr, http_task)
    }

    fn encode_redraw_frame(payload_len: usize) -> Vec<u8> {
        let frame = Value::Array(vec![
            Value::from(2_u64),
            Value::from("redraw"),
            Value::Array(vec![Value::from("x".repeat(payload_len))]),
        ]);
        let mut encoded = Vec::new();
        rmpv::encode::write_value(&mut encoded, &frame).unwrap();
        encoded
    }

    fn try_take_rpc_request(buf: &mut BytesMut) -> Option<(u64, String)> {
        while let Ok(Some(len)) = next_msgpack_frame_len(buf) {
            let frame = buf.split_to(len);
            if let Some((msgid, method, _)) = decode_rpc_request(&frame) {
                return Some((msgid, method));
            }
        }
        None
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
                if let Some((msgid, method)) = try_take_rpc_request(&mut buf) {
                    let out = encode_rpc_response(msgid, Value::Nil, Value::Nil);
                    let _ = stream.write_all(&out).await;
                    let _ = detach_tx.send(method);
                    break;
                }
            }
        });

        let (addr, http_task) =
            spawn_ws_bridge_server(sock_path, HeartbeatConfig::default()).await;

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

    #[tokio::test]
    async fn bridge_delivers_ping_and_keeps_connection_alive_under_outbound_backpressure() {
        let dir = TempDir::new().unwrap();
        let sock_path = dir.path().join("mock-nvim-backpressure.sock");
        let unix_listener = UnixListener::bind(&sock_path).unwrap();

        let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
        let server_sock_task = tokio::spawn(async move {
            let (stream, _) = unix_listener.accept().await.unwrap();
            let (mut unix_r, mut unix_w) = stream.into_split();
            let encoded = encode_redraw_frame(2000);
            let mut buf = BytesMut::new();
            let mut tmp = [0_u8; 1024];

            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    res = unix_w.write_all(&encoded) => {
                        if res.is_err() {
                            break;
                        }
                    }
                    read_res = unix_r.read(&mut tmp) => {
                        match read_res {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                buf.put_slice(&tmp[..n]);
                                let _ = try_take_rpc_request(&mut buf);
                            }
                        }
                    }
                }
            }
        });

        let (addr, http_task) = spawn_ws_bridge_server(
            sock_path,
            HeartbeatConfig {
                interval: Duration::from_millis(80),
                timeout: Duration::from_millis(500),
            },
        )
        .await;

        let (mut ws, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();

        let mut ping_count = 0_usize;
        let mut binary_count = 0_usize;
        let wait_res = tokio::time::timeout(Duration::from_secs(5), async {
            while !(binary_count > WS_OUTBOUND_QUEUE_CAP && ping_count >= 2) {
                match ws.next().await {
                    Some(Ok(tokio_tungstenite::tungstenite::Message::Ping(_))) => {
                        ping_count += 1;
                    }
                    Some(Ok(tokio_tungstenite::tungstenite::Message::Binary(_))) => {
                        binary_count += 1;
                        if binary_count.is_multiple_of(64) {
                            tokio::time::sleep(Duration::from_millis(1)).await;
                        }
                    }
                    Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_)))
                    | None
                    | Some(Err(_)) => {
                        panic!(
                            "healthy websocket closed under outbound backpressure (pings={ping_count}, binaries={binary_count})"
                        );
                    }
                    Some(Ok(_)) => {}
                }
            }
        })
        .await;

        assert!(
            wait_res.is_ok(),
            "timed out waiting for outbound saturation and >= 2 Ping frames (pings={ping_count}, binaries={binary_count})"
        );
        assert!(
            binary_count > WS_OUTBOUND_QUEUE_CAP,
            "expected outbound queue saturation (> {WS_OUTBOUND_QUEUE_CAP} frames), got {binary_count}"
        );
        assert!(
            ping_count >= 2,
            "expected >= 2 Ping frames despite outbound backpressure, got {ping_count}"
        );

        let _ = stop_tx.send(());
        let _ = ws.close(None).await;
        let _ = server_sock_task.await;
        http_task.abort();
    }

    #[tokio::test]
    async fn bridge_closes_dead_peer_even_under_outbound_backpressure() {
        let dir = TempDir::new().unwrap();
        let sock_path = dir.path().join("mock-nvim-dead-backpressure.sock");
        let unix_listener = UnixListener::bind(&sock_path).unwrap();

        let (detach_tx, detach_rx) = tokio::sync::oneshot::channel::<String>();
        let server_sock_task = tokio::spawn(async move {
            let (stream, _) = unix_listener.accept().await.unwrap();
            let (mut unix_r, mut unix_w) = stream.into_split();
            let encoded = encode_redraw_frame(2000);
            let mut buf = BytesMut::new();
            let mut tmp = [0_u8; 1024];

            loop {
                tokio::select! {
                    res = unix_w.write_all(&encoded) => {
                        if res.is_err() {
                            break;
                        }
                    }
                    read_res = unix_r.read(&mut tmp) => {
                        match read_res {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                buf.put_slice(&tmp[..n]);
                                if let Some((msgid, method)) = try_take_rpc_request(&mut buf) {
                                    let out = encode_rpc_response(msgid, Value::Nil, Value::Nil);
                                    let _ = unix_w.write_all(&out).await;
                                    let _ = detach_tx.send(method);
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        });

        let (addr, http_task) = spawn_ws_bridge_server(
            sock_path,
            HeartbeatConfig {
                interval: Duration::from_millis(40),
                timeout: Duration::from_millis(80),
            },
        )
        .await;

        // Connect and intentionally stop polling `ws` to simulate a dead peer under heavy outbound traffic.
        let (_dead_ws, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();

        let method = tokio::time::timeout(Duration::from_secs(2), detach_rx)
            .await
            .expect("dead peer under outbound backpressure was not closed/detached")
            .expect("detach channel closed");
        assert_eq!(method, NVIM_UI_DETACH);

        let _ = server_sock_task.await;
        http_task.abort();
    }

    #[tokio::test]
    async fn bridge_times_out_unanswered_nvim_request_and_drops_late_response() {
        let dir = TempDir::new().unwrap();
        let sock_path = dir.path().join("mock-nvim-req.sock");
        let unix_listener = UnixListener::bind(&sock_path).unwrap();

        let (result_tx, result_rx) = tokio::sync::oneshot::channel::<(u64, Value, usize)>();
        let server_sock_task = tokio::spawn(async move {
            let (mut stream, _) = unix_listener.accept().await.unwrap();
            let encoded = encode_rpc_request(
                77,
                "webnvim_clipboard_get",
                vec![Value::Map(vec![(Value::from("register"), Value::from("+"))])],
            );
            stream.write_all(&encoded).await.unwrap();
            stream.flush().await.unwrap();

            let mut buf = BytesMut::new();
            let mut tmp = [0_u8; 1024];
            let mut responses_seen = 0_usize;
            let mut first_resp: Option<(u64, Value)> = None;
            let deadline = tokio::time::Instant::now() + Duration::from_millis(350);
            loop {
                match tokio::time::timeout_at(deadline, stream.read(&mut tmp)).await {
                    Ok(Ok(0)) | Err(_) => break,
                    Ok(Ok(n)) => {
                        buf.put_slice(&tmp[..n]);
                        while let Ok(Some(len)) = next_msgpack_frame_len(&buf) {
                            let frame = buf.split_to(len);
                            if let Some((msgid, err, _)) = decode_rpc_response(&frame) {
                                responses_seen += 1;
                                if first_resp.is_none() {
                                    first_resp = Some((msgid, err));
                                }
                            }
                        }
                    }
                    Ok(Err(_)) => break,
                }
            }
            let (msgid, err) = first_resp.expect("expected synthesized timeout response");
            let _ = result_tx.send((msgid, err, responses_seen));
        });

        let sock_for_ws = sock_path.clone();
        let app = Router::new().route(
            "/ws",
            get(move |ws: WebSocketUpgrade| {
                let path = sock_for_ws.clone();
                async move {
                    ws.on_upgrade(move |socket| async move {
                        let unix = UnixStream::connect(&path).await.unwrap();
                        bridge_streams_with_config(
                            socket,
                            unix,
                            BridgeConfig {
                                heartbeat: HeartbeatConfig::default(),
                                client_request_timeout: Duration::from_millis(80),
                                image_registry: None,
                            },
                            None,
                        )
                        .await;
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
        // Receive the forwarded RPC_REQUEST and intentionally ignore it past 80ms timeout
        let msg = tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(matches!(msg, tokio_tungstenite::tungstenite::Message::Binary(_)));

        tokio::time::sleep(Duration::from_millis(160)).await;

        // Send a late RPC_RESPONSE for msgid 77; bridge should drop it as stale
        let late_bytes = encode_rpc_response(
            77,
            Value::Nil,
            Value::Array(vec![Value::Array(vec![Value::from("late")]), Value::from("v")]),
        );
        ws.send(tokio_tungstenite::tungstenite::Message::Binary(
            late_bytes.into(),
        ))
        .await
        .unwrap();

        let (msgid, err, count) = tokio::time::timeout(Duration::from_secs(2), result_rx)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(msgid, 77);
        assert!(err.as_str().is_some_and(|s| s.contains("timed out")));
        assert_eq!(count, 1, "late response after timeout must be dropped");

        let _ = ws.close(None).await;
        let _ = server_sock_task.await;
        http_task.abort();
    }

    #[tokio::test]
    async fn bridge_unblocks_pending_nvim_request_on_websocket_close() {
        let dir = TempDir::new().unwrap();
        let sock_path = dir.path().join("mock-nvim-disconnect.sock");
        let unix_listener = UnixListener::bind(&sock_path).unwrap();

        let (events_tx, events_rx) = tokio::sync::oneshot::channel::<Vec<(u64, String)>>();
        let server_sock_task = tokio::spawn(async move {
            let (mut stream, _) = unix_listener.accept().await.unwrap();
            let encoded = encode_rpc_request(
                88,
                "webnvim_clipboard_get",
                vec![Value::Map(vec![(Value::from("register"), Value::from("+"))])],
            );
            stream.write_all(&encoded).await.unwrap();
            stream.flush().await.unwrap();

            let mut buf = BytesMut::new();
            let mut tmp = [0_u8; 1024];
            let mut observed = Vec::new();
            let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
            loop {
                match tokio::time::timeout_at(deadline, stream.read(&mut tmp)).await {
                    Ok(Ok(0)) | Err(_) => break,
                    Ok(Ok(n)) => {
                        buf.put_slice(&tmp[..n]);
                        while let Ok(Some(len)) = next_msgpack_frame_len(&buf) {
                            let frame = buf.split_to(len);
                            if let Some((msgid, err, _)) = decode_rpc_response(&frame) {
                                let err_msg = err.as_str().unwrap_or("").to_string();
                                observed.push((msgid, err_msg));
                            } else if let Some((msgid, method, _)) = decode_rpc_request(&frame) {
                                let out = encode_rpc_response(msgid, Value::Nil, Value::Nil);
                                let _ = stream.write_all(&out).await;
                                observed.push((msgid, method));
                                let _ = events_tx.send(observed);
                                return;
                            }
                        }
                    }
                    Ok(Err(_)) => break,
                }
            }
            let _ = events_tx.send(observed);
        });

        let sock_for_ws = sock_path.clone();
        let app = Router::new().route(
            "/ws",
            get(move |ws: WebSocketUpgrade| {
                let path = sock_for_ws.clone();
                async move {
                    ws.on_upgrade(move |socket| async move {
                        let unix = UnixStream::connect(&path).await.unwrap();
                        bridge_streams_with_config(
                            socket,
                            unix,
                            BridgeConfig {
                                heartbeat: HeartbeatConfig::default(),
                                client_request_timeout: Duration::from_secs(10),
                                image_registry: None,
                            },
                            None,
                        )
                        .await;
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
        // Wait for Neovim's RPC_REQUEST, then close the WebSocket before replying
        let msg = tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(matches!(msg, tokio_tungstenite::tungstenite::Message::Binary(_)));
        let _ = ws.close(None).await;

        let observed = tokio::time::timeout(Duration::from_secs(2), events_rx)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(observed.len(), 2);
        assert_eq!(
            observed[0],
            (88, "webnvim: client disconnected".to_string()),
            "pending request must be resolved before nvim_ui_detach"
        );
        assert_eq!(observed[1], (DETACH_MSGID, NVIM_UI_DETACH.to_string()));

        let _ = server_sock_task.await;
        http_task.abort();
    }

    #[test]
    fn inspect_rpc_frame_extracts_header_and_viewport_in_single_pass() {
        let attach = encode_rpc_request(
            10,
            NVIM_UI_ATTACH,
            vec![Value::from(0_u64), Value::from(100_000_u64), Value::Map(vec![])],
        );
        assert_eq!(
            inspect_rpc_frame(&attach, false, true),
            Some(RpcFrameHeader::Request {
                msgid: 10,
                viewport: Some((1, u16::MAX)),
            })
        );
        assert_eq!(
            inspect_rpc_frame(&attach, false, false),
            Some(RpcFrameHeader::Request {
                msgid: 10,
                viewport: None,
            })
        );

        let resize = encode_rpc_request(
            11,
            NVIM_UI_TRY_RESIZE,
            vec![Value::from(120_u64), Value::from(40_u64)],
        );
        assert_eq!(
            inspect_rpc_frame(&resize, false, true),
            Some(RpcFrameHeader::Request {
                msgid: 11,
                viewport: Some((120, 40)),
            })
        );

        let other_req = encode_rpc_request(12, "nvim_input", vec![Value::from("j")]);
        assert_eq!(
            inspect_rpc_frame(&other_req, false, true),
            Some(RpcFrameHeader::Request {
                msgid: 12,
                viewport: None,
            })
        );

        let resp = encode_rpc_response(12, Value::Nil, Value::from(true));
        assert_eq!(
            inspect_rpc_frame(&resp, false, true),
            Some(RpcFrameHeader::Response { msgid: 12 })
        );

        let img_notif = {
            let v = Value::Array(vec![
                Value::from(RPC_NOTIFICATION),
                Value::from(NOTIFY_IMAGE),
                Value::Array(vec![Value::from("payload")]),
            ]);
            let mut buf = Vec::new();
            rmpv::encode::write_value(&mut buf, &v).unwrap();
            buf
        };
        assert_eq!(inspect_rpc_frame(&img_notif, false, false), None);
        assert_eq!(
            inspect_rpc_frame(&img_notif, true, false),
            Some(RpcFrameHeader::ImageNotification {
                payload: Value::from("payload"),
            })
        );

        let redraw_notif = encode_redraw_frame(64);
        assert_eq!(inspect_rpc_frame(&redraw_notif, false, false), None);
        assert_eq!(inspect_rpc_frame(&redraw_notif, true, true), None);
        assert!(!should_decode_rpc_frame(&redraw_notif, true));
        assert!(!should_decode_rpc_frame(&redraw_notif, false));
        assert!(!should_decode_rpc_frame(&img_notif, false));
        assert!(should_decode_rpc_frame(&img_notif, true));
        assert!(should_decode_rpc_frame(&attach, false));
        assert!(should_decode_rpc_frame(&resp, false));

        let mode_notif = {
            let v = Value::Array(vec![
                Value::from(RPC_NOTIFICATION),
                Value::from("webnvim_mode"),
                Value::Array(vec![Value::from("n")]),
            ]);
            let mut buf = Vec::new();
            rmpv::encode::write_value(&mut buf, &v).unwrap();
            buf
        };
        assert!(!should_decode_rpc_frame(&mode_notif, true));
        assert_eq!(inspect_rpc_frame(&mode_notif, true, false), None);

        // Even with non-fixstr/non-fixarray header or trailing invalid marker in params,
        // the O(1) redraw fast path returns None without touching the payload.
        let redraw_with_uninspected_payload = [
            0x93, 0x02, 0xa6, b'r', b'e', b'd', b'r', b'a', b'w', 0xc1,
        ];
        assert!(!should_decode_rpc_frame(&redraw_with_uninspected_payload, true));
        assert_eq!(
            inspect_rpc_frame(&redraw_with_uninspected_payload, true, true),
            None
        );
    }

    #[test]
    fn skip_msgpack_value_covers_all_wire_types_truncation_and_errors() {
        assert_eq!(skip_msgpack_value(&[]), Ok(None));

        let samples: Vec<Vec<u8>> = vec![
            vec![0x00],                                         // pos fixint 0
            vec![0x7f],                                         // pos fixint 127
            vec![0xe0],                                         // neg fixint -32
            vec![0xff],                                         // neg fixint -1
            vec![0xc0],                                         // nil
            vec![0xc2],                                         // false
            vec![0xc3],                                         // true
            vec![0xcc, 0xab],                                   // uint8
            vec![0xcd, 0x12, 0x34],                             // uint16
            vec![0xce, 0x12, 0x34, 0x56, 0x78],                 // uint32
            vec![0xcf, 1, 2, 3, 4, 5, 6, 7, 8],                 // uint64
            vec![0xd0, 0x80],                                   // int8
            vec![0xd1, 0x80, 0x01],                             // int16
            vec![0xd2, 0x80, 0x00, 0x00, 0x01],                 // int32
            vec![0xd3, 0x80, 0, 0, 0, 0, 0, 0, 1],              // int64
            vec![0xca, 0x3f, 0x80, 0x00, 0x00],                 // float32
            vec![0xcb, 0x3f, 0xf0, 0, 0, 0, 0, 0, 0],           // float64
            vec![0xa0],                                         // empty fixstr
            vec![0xa3, b'a', b'b', b'c'],                       // fixstr
            vec![0xd9, 2, b'h', b'i'],                          // str8
            vec![0xda, 0, 3, b'x', b'y', b'z'],                 // str16
            vec![0xdb, 0, 0, 0, 2, b'o', b'k'],                 // str32
            vec![0xc4, 2, 0xde, 0xad],                          // bin8
            vec![0xc5, 0, 2, 0xbe, 0xef],                       // bin16
            vec![0xc6, 0, 0, 0, 2, 0xca, 0xfe],                 // bin32
            vec![0xd4, 1, 0x42],                                // fixext1
            vec![0xd5, 2, 1, 2],                                // fixext2
            vec![0xd6, 3, 1, 2, 3, 4],                          // fixext4
            vec![0xd7, 4, 1, 2, 3, 4, 5, 6, 7, 8],              // fixext8
            {
                let mut v = vec![0xd8, 5];
                v.extend_from_slice(&[9; 16]);
                v
            },                                                  // fixext16
            vec![0xc7, 3, -1_i8 as u8, 10, 20, 30],             // ext8
            vec![0xc8, 0, 2, 7, 10, 20],                        // ext16
            vec![0xc9, 0, 0, 0, 2, 8, 10, 20],                  // ext32
            vec![0x90],                                         // empty fixarray
            vec![0x92, 0x01, 0xa1, b'a'],                       // fixarray
            vec![0xdc, 0, 2, 0xc0, 0xc3],                       // array16
            vec![0xdd, 0, 0, 0, 2, 0xc2, 0x05],                 // array32
            vec![0x80],                                         // empty fixmap
            vec![0x81, 0xa1, b'k', 0x2a],                       // fixmap
            vec![0xde, 0, 1, 0xa1, b'a', 0x91, 0x01],           // map16
            vec![0xdf, 0, 0, 0, 1, 0xa1, b'b', 0x81, 0x01, 0x02], // map32
        ];

        for sample in &samples {
            // Every strict prefix must return Ok(None)
            for prefix_len in 0..sample.len() {
                assert_eq!(
                    skip_msgpack_value(&sample[..prefix_len]),
                    Ok(None),
                    "prefix_len={prefix_len} for {sample:02x?}"
                );
                assert_eq!(
                    next_msgpack_frame_len(&sample[..prefix_len]),
                    Ok(None)
                );
            }
            // Exact length must return Ok(Some(sample.len()))
            assert_eq!(
                skip_msgpack_value(sample),
                Ok(Some(sample.len())),
                "exact len for {sample:02x?}"
            );
            // Extra trailing byte must still return Ok(Some(sample.len()))
            let mut with_trailing = sample.clone();
            with_trailing.push(0xc1);
            assert_eq!(
                skip_msgpack_value(&with_trailing),
                Ok(Some(sample.len())),
                "with trailing for {sample:02x?}"
            );
        }

        // 0xc1 unused marker -> Err (both top-level and nested)
        assert!(skip_msgpack_value(&[0xc1]).is_err());
        assert!(skip_msgpack_value(&[0x91, 0xc1]).is_err());
        assert!(skip_msgpack_value(&[0x81, 0xa1, b'k', 0xc1]).is_err());
        assert!(next_msgpack_frame_len(&[0xc1]).is_err());

        // Huge declared sizes on truncated buffers immediately return Ok(None)
        assert_eq!(skip_msgpack_value(&[0xdd, 0xff, 0xff, 0xff, 0xff]), Ok(None));
        assert_eq!(skip_msgpack_value(&[0xdf, 0xff, 0xff, 0xff, 0xff]), Ok(None));
        assert_eq!(skip_msgpack_value(&[0xc6, 0xff, 0xff, 0xff, 0xff]), Ok(None));
        assert_eq!(skip_msgpack_value(&[0xc9, 0xff, 0xff, 0xff, 0xff, 0x01]), Ok(None));

        // Nesting depth boundary: 256 nested arrays + nil succeeds, 257 returns Err
        let mut depth_256 = vec![0x91; 256];
        depth_256.push(0xc0);
        assert_eq!(skip_msgpack_value(&depth_256), Ok(Some(257)));

        let mut depth_257 = vec![0x91; 257];
        depth_257.push(0xc0);
        assert!(skip_msgpack_value(&depth_257).is_err());
        assert!(next_msgpack_frame_len(&depth_257).is_err());
    }

    #[tokio::test]
    async fn call_rpc_request_roundtrips_skips_notifications_and_reports_errors() {
        let (mut client, mut server) = UnixStream::pair().unwrap();

        let server_task = tokio::spawn(async move {
            let mut buf = BytesMut::new();
            let mut tmp = [0_u8; 512];
            while let Ok(n) = server.read(&mut tmp).await {
                if n == 0 {
                    break;
                }
                buf.put_slice(&tmp[..n]);
                while let Some((msgid, method)) = try_take_rpc_request(&mut buf) {
                    // Emit an unrelated notification before replying
                    let notif = Value::Array(vec![
                        Value::from(RPC_NOTIFICATION),
                        Value::from("redraw"),
                        Value::Array(vec![]),
                    ]);
                    let mut out = Vec::new();
                    rmpv::encode::write_value(&mut out, &notif).unwrap();
                    if method == "fail_method" {
                        out.extend_from_slice(&encode_rpc_response(
                            msgid,
                            Value::from("boom"),
                            Value::Nil,
                        ));
                    } else {
                        out.extend_from_slice(&encode_rpc_response(
                            msgid,
                            Value::Nil,
                            Value::from(42_u64),
                        ));
                    }
                    server.write_all(&out).await.unwrap();
                }
            }
        });

        let ok = call_rpc_request(
            &mut client,
            1,
            "ok_method",
            vec![Value::from("arg")],
            Duration::from_secs(1),
        )
        .await
        .unwrap();
        assert_eq!(ok.as_u64(), Some(42));

        let err = call_rpc_request(
            &mut client,
            2,
            "fail_method",
            vec![],
            Duration::from_secs(1),
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("fail_method error"), "err: {err}");

        drop(client);
        let _ = server_task.await;
    }

    #[test]
    fn decode_rpc_request_and_response_parse_valid_and_reject_invalid_frames() {
        let req = encode_rpc_request(42, "nvim_eval", vec![Value::from("1 + 1")]);
        assert_eq!(
            decode_rpc_request(&req),
            Some((42, "nvim_eval".to_string(), vec![Value::from("1 + 1")]))
        );
        assert_eq!(decode_rpc_response(&req), None);

        let resp = encode_rpc_response(42, Value::Nil, Value::from(2_u64));
        assert_eq!(
            decode_rpc_response(&resp),
            Some((42, Value::Nil, Value::from(2_u64)))
        );
        assert_eq!(decode_rpc_request(&resp), None);

        let notif = {
            let v = Value::Array(vec![
                Value::from(RPC_NOTIFICATION),
                Value::from("redraw"),
                Value::Array(vec![]),
            ]);
            let mut buf = Vec::new();
            rmpv::encode::write_value(&mut buf, &v).unwrap();
            buf
        };
        assert_eq!(decode_rpc_request(&notif), None);
        assert_eq!(decode_rpc_response(&notif), None);
        assert_eq!(decode_rpc_request(&[0xFF]), None);
        assert_eq!(decode_rpc_response(&[0xFF]), None);
    }

    #[tokio::test]
    async fn ws_writer_batches_burst_into_single_flush_and_prioritizes_ping() {
        use std::pin::Pin;
        use std::sync::{Arc, Mutex};
        use std::task::{Context, Poll, Waker};

        #[derive(Default)]
        struct MockSinkState {
            sent: Vec<Message>,
            flush_calls: usize,
            pending_flushes_remaining: usize,
            waker: Option<Waker>,
        }

        struct MockSink {
            state: Arc<Mutex<MockSinkState>>,
        }

        impl Sink<Message> for MockSink {
            type Error = ();

            fn poll_ready(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Result<(), ()>> {
                Poll::Ready(Ok(()))
            }

            fn start_send(self: Pin<&mut Self>, item: Message) -> Result<(), ()> {
                self.state.lock().unwrap().sent.push(item);
                Ok(())
            }

            fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), ()>> {
                let mut guard = self.state.lock().unwrap();
                if guard.pending_flushes_remaining > 0 {
                    guard.pending_flushes_remaining -= 1;
                    guard.waker = Some(cx.waker().clone());
                    Poll::Pending
                } else {
                    guard.flush_calls += 1;
                    Poll::Ready(Ok(()))
                }
            }

            fn poll_close(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), ()>> {
                self.poll_flush(cx)
            }
        }

        // 1. Pre-queued burst of 20 frames flushes in a single poll_flush call.
        let state = Arc::new(Mutex::new(MockSinkState::default()));
        let (out_tx, out_rx) = mpsc::channel(WS_OUTBOUND_QUEUE_CAP);
        let (ping_tx, ping_rx) = mpsc::channel(1);
        for i in 0..20_u8 {
            out_tx
                .try_send(Message::Binary(Bytes::from(vec![i])))
                .unwrap();
        }
        drop(out_tx);
        drop(ping_tx);

        run_ws_writer(
            MockSink {
                state: Arc::clone(&state),
            },
            out_rx,
            ping_rx,
        )
        .await;

        {
            let guard = state.lock().unwrap();
            assert_eq!(guard.sent.len(), 20);
            assert_eq!(guard.flush_calls, 1, "20-frame burst should flush once");
        }

        // 2. Oversized burst (> WS_WRITE_BATCH_MAX) yields bounded batches and prioritizes Ping under backpressure.
        let state2 = Arc::new(Mutex::new(MockSinkState {
            pending_flushes_remaining: 1,
            ..Default::default()
        }));
        let (out_tx2, out_rx2) = mpsc::channel(WS_OUTBOUND_QUEUE_CAP);
        let (ping_tx2, ping_rx2) = mpsc::channel(1);
        let total_binary = WS_WRITE_BATCH_MAX * 2 + 5;
        for i in 0..total_binary {
            out_tx2
                .try_send(Message::Binary(Bytes::from(vec![(i & 0xff) as u8])))
                .unwrap();
        }

        let writer_task = tokio::spawn(run_ws_writer(
            MockSink {
                state: Arc::clone(&state2),
            },
            out_rx2,
            ping_rx2,
        ));

        // Let the first batch fill and pause on the simulated backpressured flush.
        tokio::task::yield_now().await;
        ping_tx2.try_send(()).unwrap();
        if let Some(waker) = state2.lock().unwrap().waker.take() {
            waker.wake();
        }

        out_tx2.send(Message::Close(None)).await.unwrap();
        drop(out_tx2);
        drop(ping_tx2);
        writer_task.await.unwrap();

        {
            let guard2 = state2.lock().unwrap();
            assert_eq!(
                guard2.sent.len(),
                total_binary + 2,
                "expected all binaries + 1 Ping + 1 Close"
            );
            let ping_pos = guard2
                .sent
                .iter()
                .position(|m| matches!(m, Message::Ping(_)))
                .expect("ping frame present");
            assert!(
                ping_pos <= WS_WRITE_BATCH_MAX,
                "ping frame should be emitted immediately after at most one batch ({WS_WRITE_BATCH_MAX}), got index {ping_pos}"
            );
            assert!(matches!(guard2.sent.last(), Some(Message::Close(None))));
            assert!(
                guard2.flush_calls >= 3,
                "expected bounded batch flushes (>= 3), got {}",
                guard2.flush_calls
            );
        }

        // 3. `run_ws_writer` exits immediately after flushing `Message::Close` even if
        // `ws_out_tx` and `ping_tx` remain open and contain a queued ping / trailing frame.
        let state3 = Arc::new(Mutex::new(MockSinkState::default()));
        let (out_tx3, out_rx3) = mpsc::channel(WS_OUTBOUND_QUEUE_CAP);
        let (ping_tx3, ping_rx3) = mpsc::channel(1);
        out_tx3
            .try_send(Message::Binary(Bytes::from_static(b"before")))
            .unwrap();
        out_tx3.try_send(Message::Close(None)).unwrap();
        out_tx3
            .try_send(Message::Binary(Bytes::from_static(b"after-close")))
            .unwrap();
        ping_tx3.try_send(()).unwrap();

        tokio::time::timeout(
            Duration::from_secs(1),
            run_ws_writer(
                MockSink {
                    state: Arc::clone(&state3),
                },
                out_rx3,
                ping_rx3,
            ),
        )
        .await
        .expect("run_ws_writer must exit after flushing Close even with open channels");

        let guard3 = state3.lock().unwrap();
        assert_eq!(guard3.flush_calls, 1);
        assert!(matches!(guard3.sent.last(), Some(Message::Close(None))));
        assert!(
            !guard3
                .sent
                .iter()
                .any(|m| matches!(m, Message::Binary(b) if b.as_ref() == b"after-close")),
            "must not send frames queued after Message::Close"
        );
        // Keep channels alive until after assertions to prove close_queued terminated the loop.
        drop(out_tx3);
        drop(ping_tx3);
    }

    #[tokio::test]
    async fn bridge_batches_large_redraw_burst_over_websocket() {
        let dir = TempDir::new().unwrap();
        let sock_path = dir.path().join("mock-nvim-large-burst.sock");
        let unix_listener = UnixListener::bind(&sock_path).unwrap();

        let frame = encode_redraw_frame(2048);
        let expected_frame_len = frame.len();
        let frame_count = 40_usize; // > 80 KB total in a single write
        let server_sock_task = tokio::spawn(async move {
            let (mut stream, _) = unix_listener.accept().await.unwrap();
            let mut burst = Vec::with_capacity(frame.len() * frame_count);
            for _ in 0..frame_count {
                burst.extend_from_slice(&frame);
            }
            stream.write_all(&burst).await.unwrap();
            stream.flush().await.unwrap();

            let mut buf = BytesMut::new();
            let mut tmp = [0_u8; 1024];
            while let Ok(n) = stream.read(&mut tmp).await {
                if n == 0 {
                    break;
                }
                buf.put_slice(&tmp[..n]);
                if let Some((msgid, _method)) = try_take_rpc_request(&mut buf) {
                    let out = encode_rpc_response(msgid, Value::Nil, Value::Nil);
                    let _ = stream.write_all(&out).await;
                    break;
                }
            }
        });

        let (addr, http_task) =
            spawn_ws_bridge_server(sock_path, HeartbeatConfig::default()).await;
        let (mut ws, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();

        let mut received = 0_usize;
        tokio::time::timeout(Duration::from_secs(3), async {
            while received < frame_count {
                match ws.next().await {
                    Some(Ok(tokio_tungstenite::tungstenite::Message::Binary(bytes))) => {
                        assert_eq!(bytes.len(), expected_frame_len);
                        received += 1;
                    }
                    Some(Ok(tokio_tungstenite::tungstenite::Message::Ping(_))) => {}
                    other => panic!("unexpected ws message: {other:?}"),
                }
            }
        })
        .await
        .expect("timed out waiting for batched redraw burst");
        assert_eq!(received, frame_count);

        let _ = ws.close(None).await;
        let _ = server_sock_task.await;
        http_task.abort();
    }
}
