use std::io;

use tokio::io::{AsyncRead, AsyncReadExt};

pub(crate) const DEFAULT_STREAM_CHUNK_SIZE: usize = 8 * 1024;

pub(crate) async fn read_stream<R: AsyncRead + Unpin>(
    stream: &mut Option<R>,
    buf: &mut [u8],
) -> io::Result<usize> {
    match stream.as_mut() {
        Some(reader) => reader.read(buf).await,
        None => Ok(0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn read_stream_reads_until_eof_and_handles_none() {
        use tokio::io::AsyncWriteExt;

        let mut none_stream: Option<tokio::io::DuplexStream> = None;
        let mut buf = [0_u8; 16];
        assert_eq!(
            read_stream(&mut none_stream, &mut buf)
                .await
                .unwrap_or_else(|e| panic!("none read: {e}")),
            0
        );

        let (mut writer, reader) = tokio::io::duplex(64);
        let mut stream = Some(reader);
        writer
            .write_all(b"hello")
            .await
            .unwrap_or_else(|e| panic!("write: {e}"));
        drop(writer);

        let n = read_stream(&mut stream, &mut buf)
            .await
            .unwrap_or_else(|e| panic!("read: {e}"));
        assert_eq!(buf.get(..n), Some(b"hello".as_slice()));
        assert_eq!(
            read_stream(&mut stream, &mut buf)
                .await
                .unwrap_or_else(|e| panic!("eof read: {e}")),
            0
        );
    }
}
