use std::io::{self, Cursor};
use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket};
use bytes::{BufMut, BytesMut};
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tracing::{debug, warn};

use crate::session::NvimSession;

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

/// Bridges binary Msgpack-RPC frames between an Axum WebSocket and Neovim's Unix RPC socket.
pub async fn bridge_websocket(ws: WebSocket, session: Arc<NvimSession>) {
    let unix = match session.connect().await {
        Ok(stream) => stream,
        Err(err) => {
            warn!(error = %err, "failed to connect to nvim unix socket");
            return;
        }
    };

    let (mut ws_tx, mut ws_rx) = ws.split();
    let (mut unix_read, mut unix_write) = unix.into_split();

    let mut to_ws = tokio::spawn(async move {
        let mut buf = BytesMut::with_capacity(16 * 1024);
        let mut tmp = [0_u8; 8192];
        loop {
            while let Some(frame_len) = match next_msgpack_frame_len(&buf) {
                Ok(v) => v,
                Err(err) => {
                    warn!(%err, "msgpack framing error");
                    return;
                }
            } {
                let frame = buf.split_to(frame_len).freeze();
                if ws_tx.send(Message::Binary(frame)).await.is_err() {
                    return;
                }
            }

            match unix_read.read(&mut tmp).await {
                Ok(0) => {
                    debug!("nvim unix socket closed");
                    let _ = ws_tx.send(Message::Close(None)).await;
                    return;
                }
                Ok(n) => {
                    buf.put_slice(&tmp[..n]);
                }
                Err(err) => {
                    debug!(error = %err, "nvim unix socket read error");
                    return;
                }
            }
        }
    });

    let mut to_nvim = tokio::spawn(async move {
        while let Some(msg_res) = ws_rx.next().await {
            match msg_res {
                Ok(Message::Binary(data)) => {
                    if unix_write.write_all(&data).await.is_err() {
                        break;
                    }
                    if unix_write.flush().await.is_err() {
                        break;
                    }
                }
                Ok(Message::Close(_)) => break,
                Ok(Message::Ping(_)) | Ok(Message::Pong(_)) | Ok(Message::Text(_)) => {}
                Err(err) => {
                    debug!(error = %err, "websocket receive error");
                    break;
                }
            }
        }
        let _ = unix_write.shutdown().await;
    });

    tokio::select! {
        _ = &mut to_ws => {
            to_nvim.abort();
        }
        _ = &mut to_nvim => {
            to_ws.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rmpv::Value;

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
}
