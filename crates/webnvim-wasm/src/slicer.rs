use webnvim_protocol::msgpack::{next_msgpack_frame_len, MsgpackError};

/// Streaming Msgpack frame-boundary splitter that buffers only incomplete trailing bytes
/// across arbitrary `stdout` chunks and scans complete in-place chunks without copying.
#[derive(Default)]
pub struct MsgpackStreamSlicer {
    buf: Vec<u8>,
}

impl MsgpackStreamSlicer {
    /// Creates an empty stream slicer.
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the number of incomplete trailing bytes currently buffered.
    pub fn buffered_len(&self) -> usize {
        self.buf.len()
    }

    /// Discards any buffered incomplete frame bytes.
    pub fn clear(&mut self) {
        self.buf.clear();
    }

    /// Feeds `chunk` and invokes `on_frame` for every complete Msgpack frame in stream order.
    ///
    /// Retains any trailing incomplete frame bytes until subsequent chunks complete it.
    /// If a malformed Msgpack marker (`0xc1`) or nesting depth overflow occurs, clears
    /// buffered stream state and halts scanning the corrupted segment.
    pub fn push_with(&mut self, chunk: &[u8], mut on_frame: impl FnMut(&[u8])) {
        if chunk.is_empty() && self.buf.is_empty() {
            return;
        }

        if self.buf.is_empty() {
            match Self::drain_slice(chunk, &mut on_frame) {
                Some(consumed) if consumed < chunk.len() => {
                    self.buf.extend_from_slice(&chunk[consumed..]);
                }
                Some(_) | None => {}
            }
            return;
        }

        self.buf.extend_from_slice(chunk);
        match Self::drain_slice(&self.buf, &mut on_frame) {
            Some(consumed) => {
                if consumed >= self.buf.len() {
                    self.buf.clear();
                } else if consumed > 0 {
                    let remaining = self.buf.len() - consumed;
                    self.buf.copy_within(consumed.., 0);
                    self.buf.truncate(remaining);
                }
            }
            None => {
                self.buf.clear();
            }
        }
    }

    fn drain_slice(data: &[u8], on_frame: &mut impl FnMut(&[u8])) -> Option<usize> {
        let mut pos = 0;
        while pos < data.len() {
            let slice = data.get(pos..)?;
            match next_msgpack_frame_len(slice) {
                Ok(Some(len)) if len > 0 => {
                    let end = pos.checked_add(len)?;
                    let frame = data.get(pos..end)?;
                    on_frame(frame);
                    pos = end;
                }
                Ok(Some(_)) => return None,
                Ok(None) | Err(MsgpackError::UnexpectedEof) => return Some(pos),
                Err(
                    MsgpackError::InvalidMarker
                    | MsgpackError::MaxDepthExceeded
                    | MsgpackError::InvalidUtf8,
                ) => return None,
            }
        }
        Some(pos)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_single_concatenated_and_byte_split_frames() {
        let f1 = vec![0x93, 0x02, 0xa6, b'r', b'e', b'd', b'r', b'a', b'w', 0x90];
        let f2 = vec![0x94, 0x01, 0x07, 0xc0, 0x01];
        let f3 = vec![0x93, 0x02, 0xa4, b'p', b'i', b'n', b'g', 0x91, 0x2a];

        // Concatenated in one chunk -> zero-copy path leaves buffer empty
        let mut combined = Vec::new();
        combined.extend_from_slice(&f1);
        combined.extend_from_slice(&f2);
        combined.extend_from_slice(&f3);

        let mut slicer = MsgpackStreamSlicer::new();
        let mut out = Vec::new();
        slicer.push_with(&combined, |frame| out.push(frame.to_vec()));
        assert_eq!(out, vec![f1.clone(), f2.clone(), f3.clone()]);
        assert_eq!(slicer.buffered_len(), 0);

        // Byte-by-byte streaming across chunks
        let mut out_bytes = Vec::new();
        for &b in &combined {
            slicer.push_with(&[b], |frame| out_bytes.push(frame.to_vec()));
        }
        assert_eq!(out_bytes, vec![f1, f2, f3]);
        assert_eq!(slicer.buffered_len(), 0);
    }

    #[test]
    fn handles_partial_prefix_followed_by_multiple_frames_and_recovers_from_invalid_marker() {
        let f1 = vec![0x93, 0x02, 0xa2, b'o', b'k', 0x90];
        let f2 = vec![0x94, 0x01, 0x01, 0xc0, 0xc3];

        let mut slicer = MsgpackStreamSlicer::new();
        let mut out = Vec::new();

        slicer.push_with(&f1[..3], |frame| out.push(frame.to_vec()));
        assert!(out.is_empty());
        assert_eq!(slicer.buffered_len(), 3);

        let mut rest = Vec::new();
        rest.extend_from_slice(&f1[3..]);
        rest.extend_from_slice(&f2);
        rest.extend_from_slice(&[0x92, 0x01]); // trailing incomplete array(2)

        slicer.push_with(&rest, |frame| out.push(frame.to_vec()));
        assert_eq!(out, vec![f1.clone(), f2]);
        assert_eq!(slicer.buffered_len(), 2);

        // Corrupted marker resets buffered state cleanly
        slicer.push_with(&[0xc1], |frame| out.push(frame.to_vec()));
        assert_eq!(slicer.buffered_len(), 0);

        // Subsequent valid frame decodes normally
        out.clear();
        slicer.push_with(&f1, |frame| out.push(frame.to_vec()));
        assert_eq!(out, vec![f1]);
    }
}
