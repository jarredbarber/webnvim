use core::fmt;

/// Maximum container nesting depth permitted when scanning or skipping Msgpack values.
pub const MAX_MSGPACK_DEPTH: usize = 256;

/// Error returned when decoding or skipping Msgpack wire primitives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MsgpackError {
    /// Input ended before a complete Msgpack value or primitive could be decoded.
    UnexpectedEof,
    /// Encountered reserved unused Msgpack marker `0xc1`.
    InvalidMarker,
    /// Container nesting exceeded [`MAX_MSGPACK_DEPTH`].
    MaxDepthExceeded,
    /// String payload contained invalid UTF-8 bytes.
    InvalidUtf8,
}

impl fmt::Display for MsgpackError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnexpectedEof => f.write_str("failed to decode msgpack frame: unexpected EOF"),
            Self::InvalidMarker => f.write_str("failed to decode msgpack frame: invalid marker 0xc1"),
            Self::MaxDepthExceeded => {
                f.write_str("failed to decode msgpack frame: exceeded maximum nesting depth")
            }
            Self::InvalidUtf8 => f.write_str("failed to decode msgpack utf8 string"),
        }
    }
}

impl std::error::Error for MsgpackError {}

/// Zero-allocation cursor over a borrowed Msgpack wire buffer.
#[derive(Debug, Clone)]
pub struct MsgpackCursor<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> MsgpackCursor<'a> {
    /// Creates a cursor positioned at the start of `buf`.
    #[inline]
    pub fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    /// Returns the current byte offset within the underlying slice.
    #[inline]
    pub fn position(&self) -> usize {
        self.pos
    }

    /// Returns the number of unread bytes remaining in the buffer.
    #[inline]
    pub fn remaining(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }

    #[inline]
    fn peek_byte(&self) -> Result<u8, MsgpackError> {
        self.buf
            .get(self.pos)
            .copied()
            .ok_or(MsgpackError::UnexpectedEof)
    }

    #[inline]
    fn read_byte(&mut self) -> Result<u8, MsgpackError> {
        let b = self.peek_byte()?;
        self.pos += 1;
        Ok(b)
    }

    #[inline]
    fn skip_bytes(&mut self, len: usize) -> Result<(), MsgpackError> {
        let end = self
            .pos
            .checked_add(len)
            .filter(|&e| e <= self.buf.len())
            .ok_or(MsgpackError::UnexpectedEof)?;
        self.pos = end;
        Ok(())
    }

    #[inline]
    fn read_slice(&mut self, len: usize) -> Result<&'a [u8], MsgpackError> {
        let start = self.pos;
        self.skip_bytes(len)?;
        Ok(&self.buf[start..self.pos])
    }

    #[inline]
    fn read_be_u16(&mut self) -> Result<u16, MsgpackError> {
        let s = self.read_slice(2)?;
        Ok(u16::from_be_bytes([s[0], s[1]]))
    }

    #[inline]
    fn read_be_u32(&mut self) -> Result<u32, MsgpackError> {
        let s = self.read_slice(4)?;
        Ok(u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
    }

    #[inline]
    fn read_be_u64(&mut self) -> Result<u64, MsgpackError> {
        let s = self.read_slice(8)?;
        Ok(u64::from_be_bytes([
            s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7],
        ]))
    }

    #[inline]
    fn read_len_u32(&mut self) -> Result<usize, MsgpackError> {
        let len = self.read_be_u32()?;
        usize::try_from(len).map_err(|_| MsgpackError::UnexpectedEof)
    }

    /// Reads an array length if the next value is a Msgpack array.
    ///
    /// If the next value is a different valid Msgpack type, skips that value and returns `Ok(None)`.
    #[inline]
    pub fn read_array_len(&mut self) -> Result<Option<usize>, MsgpackError> {
        let marker = self.peek_byte()?;
        match marker {
            0x90..=0x9f => {
                self.pos += 1;
                Ok(Some((marker & 0x0f) as usize))
            }
            0xdc => {
                self.pos += 1;
                Ok(Some(self.read_be_u16()? as usize))
            }
            0xdd => {
                self.pos += 1;
                Ok(Some(self.read_len_u32()?))
            }
            _ => {
                self.skip_value()?;
                Ok(None)
            }
        }
    }

    /// Reads a map length (entry pair count) if the next value is a Msgpack map.
    ///
    /// If the next value is a different valid Msgpack type, skips that value and returns `Ok(None)`.
    #[inline]
    pub fn read_map_len(&mut self) -> Result<Option<usize>, MsgpackError> {
        let marker = self.peek_byte()?;
        match marker {
            0x80..=0x8f => {
                self.pos += 1;
                Ok(Some((marker & 0x0f) as usize))
            }
            0xde => {
                self.pos += 1;
                Ok(Some(self.read_be_u16()? as usize))
            }
            0xdf => {
                self.pos += 1;
                Ok(Some(self.read_len_u32()?))
            }
            _ => {
                self.skip_value()?;
                Ok(None)
            }
        }
    }

    /// Reads a UTF-8 string slice if the next value is a Msgpack `str`.
    ///
    /// If the next value is a different valid Msgpack type, skips that value and returns `Ok(None)`.
    #[inline]
    pub fn read_str(&mut self) -> Result<Option<&'a str>, MsgpackError> {
        let marker = self.peek_byte()?;
        let len = match marker {
            0xa0..=0xbf => {
                self.pos += 1;
                (marker & 0x1f) as usize
            }
            0xd9 => {
                self.pos += 1;
                self.read_byte()? as usize
            }
            0xda => {
                self.pos += 1;
                self.read_be_u16()? as usize
            }
            0xdb => {
                self.pos += 1;
                self.read_len_u32()?
            }
            _ => {
                self.skip_value()?;
                return Ok(None);
            }
        };
        let bytes = self.read_slice(len)?;
        let s = core::str::from_utf8(bytes).map_err(|_| MsgpackError::InvalidUtf8)?;
        Ok(Some(s))
    }

    /// Reads a signed 64-bit integer if the next value fits in `i64`.
    ///
    /// If the next value is a `uint64` above `i64::MAX` or another valid Msgpack type, advances
    /// past that value and returns `Ok(None)`.
    #[inline]
    pub fn read_i64(&mut self) -> Result<Option<i64>, MsgpackError> {
        let marker = self.peek_byte()?;
        match marker {
            0x00..=0x7f => {
                self.pos += 1;
                Ok(Some(marker as i64))
            }
            0xe0..=0xff => {
                self.pos += 1;
                Ok(Some((marker as i8) as i64))
            }
            0xcc => {
                self.pos += 1;
                Ok(Some(self.read_byte()? as i64))
            }
            0xcd => {
                self.pos += 1;
                Ok(Some(self.read_be_u16()? as i64))
            }
            0xce => {
                self.pos += 1;
                Ok(Some(self.read_be_u32()? as i64))
            }
            0xcf => {
                self.pos += 1;
                Ok(i64::try_from(self.read_be_u64()?).ok())
            }
            0xd0 => {
                self.pos += 1;
                Ok(Some((self.read_byte()? as i8) as i64))
            }
            0xd1 => {
                self.pos += 1;
                Ok(Some((self.read_be_u16()? as i16) as i64))
            }
            0xd2 => {
                self.pos += 1;
                Ok(Some((self.read_be_u32()? as i32) as i64))
            }
            0xd3 => {
                self.pos += 1;
                Ok(Some(self.read_be_u64()? as i64))
            }
            _ => {
                self.skip_value()?;
                Ok(None)
            }
        }
    }

    /// Reads an unsigned 64-bit integer if the next value is a non-negative Msgpack integer.
    ///
    /// If the next value is negative or another valid Msgpack type, advances past that value and
    /// returns `Ok(None)`.
    #[inline]
    pub fn read_u64(&mut self) -> Result<Option<u64>, MsgpackError> {
        let marker = self.peek_byte()?;
        match marker {
            0x00..=0x7f => {
                self.pos += 1;
                Ok(Some(marker as u64))
            }
            0xcc => {
                self.pos += 1;
                Ok(Some(self.read_byte()? as u64))
            }
            0xcd => {
                self.pos += 1;
                Ok(Some(self.read_be_u16()? as u64))
            }
            0xce => {
                self.pos += 1;
                Ok(Some(self.read_be_u32()? as u64))
            }
            0xcf => {
                self.pos += 1;
                Ok(Some(self.read_be_u64()?))
            }
            0xe0..=0xff => {
                self.pos += 1;
                Ok(None)
            }
            0xd0 => {
                self.pos += 1;
                Ok(u64::try_from(self.read_byte()? as i8).ok())
            }
            0xd1 => {
                self.pos += 1;
                Ok(u64::try_from(self.read_be_u16()? as i16).ok())
            }
            0xd2 => {
                self.pos += 1;
                Ok(u64::try_from(self.read_be_u32()? as i32).ok())
            }
            0xd3 => {
                self.pos += 1;
                Ok(u64::try_from(self.read_be_u64()? as i64).ok())
            }
            _ => {
                self.skip_value()?;
                Ok(None)
            }
        }
    }

    /// Reads a 64-bit float from a Msgpack `float32`, `float64`, or `i64`-representable integer.
    ///
    /// If the next value is another valid Msgpack type, advances past that value and returns `Ok(None)`.
    #[inline]
    pub fn read_f64(&mut self) -> Result<Option<f64>, MsgpackError> {
        let marker = self.peek_byte()?;
        match marker {
            0xca => {
                self.pos += 1;
                let bits = self.read_be_u32()?;
                Ok(Some(f32::from_bits(bits) as f64))
            }
            0xcb => {
                self.pos += 1;
                let bits = self.read_be_u64()?;
                Ok(Some(f64::from_bits(bits)))
            }
            _ => Ok(self.read_i64()?.map(|n| n as f64)),
        }
    }

    /// Reads a boolean if the next value is `true` (`0xc3`) or `false` (`0xc2`).
    ///
    /// If the next value is another valid Msgpack type, skips that value and returns `Ok(None)`.
    #[inline]
    pub fn read_bool(&mut self) -> Result<Option<bool>, MsgpackError> {
        let marker = self.peek_byte()?;
        match marker {
            0xc2 => {
                self.pos += 1;
                Ok(Some(false))
            }
            0xc3 => {
                self.pos += 1;
                Ok(Some(true))
            }
            _ => {
                self.skip_value()?;
                Ok(None)
            }
        }
    }

    /// Attempts to read a Msgpack `ext` value (`fixext1..16`, `ext8`, `ext16`, `ext32`).
    ///
    /// Returns `Ok(Some((ext_type, payload)))` if the next value is an `ext` type, or `Ok(None)`
    /// without advancing the cursor if the next marker is a different Msgpack type.
    #[inline]
    pub fn try_read_ext(&mut self) -> Result<Option<(i8, &'a [u8])>, MsgpackError> {
        let marker = self.peek_byte()?;
        let len = match marker {
            0xd4 => {
                self.pos += 1;
                1_usize
            }
            0xd5 => {
                self.pos += 1;
                2
            }
            0xd6 => {
                self.pos += 1;
                4
            }
            0xd7 => {
                self.pos += 1;
                8
            }
            0xd8 => {
                self.pos += 1;
                16
            }
            0xc7 => {
                self.pos += 1;
                self.read_byte()? as usize
            }
            0xc8 => {
                self.pos += 1;
                self.read_be_u16()? as usize
            }
            0xc9 => {
                self.pos += 1;
                self.read_len_u32()?
            }
            _ => return Ok(None),
        };
        let ext_type = self.read_byte()? as i8;
        let payload = self.read_slice(len)?;
        Ok(Some((ext_type, payload)))
    }

    /// Skips one complete Msgpack value at the current cursor position.
    #[inline]
    pub fn skip_value(&mut self) -> Result<(), MsgpackError> {
        self.skip_value_at_depth(0)
    }

    fn skip_value_at_depth(&mut self, depth: usize) -> Result<(), MsgpackError> {
        if depth > MAX_MSGPACK_DEPTH {
            return Err(MsgpackError::MaxDepthExceeded);
        }
        let marker = self.peek_byte()?;
        match marker {
            0x00..=0x7f | 0xc0 | 0xc2 | 0xc3 | 0xe0..=0xff => {
                self.pos += 1;
                Ok(())
            }
            0xc1 => Err(MsgpackError::InvalidMarker),
            0xcc | 0xd0 => {
                self.pos += 1;
                self.skip_bytes(1)
            }
            0xcd | 0xd1 => {
                self.pos += 1;
                self.skip_bytes(2)
            }
            0xca | 0xce | 0xd2 => {
                self.pos += 1;
                self.skip_bytes(4)
            }
            0xcb | 0xcf | 0xd3 => {
                self.pos += 1;
                self.skip_bytes(8)
            }
            0xa0..=0xbf => {
                self.pos += 1;
                self.skip_bytes((marker & 0x1f) as usize)
            }
            0xc4 | 0xd9 => {
                self.pos += 1;
                let len = self.read_byte()? as usize;
                self.skip_bytes(len)
            }
            0xc5 | 0xda => {
                self.pos += 1;
                let len = self.read_be_u16()? as usize;
                self.skip_bytes(len)
            }
            0xc6 | 0xdb => {
                self.pos += 1;
                let len = self.read_len_u32()?;
                self.skip_bytes(len)
            }
            0xd4..=0xd8 | 0xc7..=0xc9 => {
                self.try_read_ext()?;
                Ok(())
            }
            0x90..=0x9f | 0xdc | 0xdd => {
                let len = self.read_array_len()?.unwrap_or(0);
                for _ in 0..len {
                    self.skip_value_at_depth(depth + 1)?;
                }
                Ok(())
            }
            0x80..=0x8f | 0xde | 0xdf => {
                let len = self.read_map_len()?.unwrap_or(0);
                for _ in 0..len {
                    self.skip_value_at_depth(depth + 1)?;
                    self.skip_value_at_depth(depth + 1)?;
                }
                Ok(())
            }
        }
    }

    /// Skips `count` consecutive Msgpack values at the current cursor position.
    #[inline]
    pub fn skip_values(&mut self, count: usize) -> Result<(), MsgpackError> {
        for _ in 0..count {
            self.skip_value()?;
        }
        Ok(())
    }
}

/// Zero-allocation cursor scanner that returns the byte length of one complete Msgpack value
/// at the start of `buf`, `Ok(None)` if truncated, or `Err` on `0xc1` or excessive nesting depth.
pub fn skip_msgpack_value(buf: &[u8]) -> Result<Option<usize>, MsgpackError> {
    let mut cursor = MsgpackCursor::new(buf);
    match cursor.skip_value() {
        Ok(()) => Ok(Some(cursor.position())),
        Err(MsgpackError::UnexpectedEof) => Ok(None),
        Err(err) => Err(err),
    }
}

/// Attempts to extract one complete Msgpack value slice from `buf`.
///
/// Returns `Ok(Some(len))` when a full value is buffered, `Ok(None)` if more bytes are needed,
/// or `Err` on malformed Msgpack (`0xc1` or nesting depth > [`MAX_MSGPACK_DEPTH`]).
pub fn next_msgpack_frame_len(buf: &[u8]) -> Result<Option<usize>, MsgpackError> {
    skip_msgpack_value(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skip_and_frame_len_cover_all_wire_types_truncation_and_errors() {
        assert_eq!(skip_msgpack_value(&[]), Ok(None));
        assert_eq!(next_msgpack_frame_len(&[]), Ok(None));

        let samples: Vec<Vec<u8>> = vec![
            vec![0x00],
            vec![0x7f],
            vec![0xe0],
            vec![0xff],
            vec![0xc0],
            vec![0xc2],
            vec![0xc3],
            vec![0xcc, 0xab],
            vec![0xcd, 0x12, 0x34],
            vec![0xce, 0x12, 0x34, 0x56, 0x78],
            vec![0xcf, 1, 2, 3, 4, 5, 6, 7, 8],
            vec![0xd0, 0x80],
            vec![0xd1, 0x80, 0x01],
            vec![0xd2, 0x80, 0x00, 0x00, 0x01],
            vec![0xd3, 0x80, 0, 0, 0, 0, 0, 0, 1],
            vec![0xca, 0x3f, 0x80, 0x00, 0x00],
            vec![0xcb, 0x3f, 0xf0, 0, 0, 0, 0, 0, 0],
            vec![0xa0],
            vec![0xa3, b'a', b'b', b'c'],
            vec![0xd9, 2, b'h', b'i'],
            vec![0xda, 0, 3, b'x', b'y', b'z'],
            vec![0xdb, 0, 0, 0, 2, b'o', b'k'],
            vec![0xc4, 2, 0xde, 0xad],
            vec![0xc5, 0, 2, 0xbe, 0xef],
            vec![0xc6, 0, 0, 0, 2, 0xca, 0xfe],
            vec![0xd4, 1, 0x42],
            vec![0xd5, 2, 1, 2],
            vec![0xd6, 3, 1, 2, 3, 4],
            vec![0xd7, 4, 1, 2, 3, 4, 5, 6, 7, 8],
            {
                let mut v = vec![0xd8, 5];
                v.extend_from_slice(&[9; 16]);
                v
            },
            vec![0xc7, 3, -1_i8 as u8, 10, 20, 30],
            vec![0xc8, 0, 2, 7, 10, 20],
            vec![0xc9, 0, 0, 0, 2, 8, 10, 20],
            vec![0x90],
            vec![0x92, 0x01, 0xa1, b'a'],
            vec![0xdc, 0, 2, 0xc0, 0xc3],
            vec![0xdd, 0, 0, 0, 2, 0xc2, 0x05],
            vec![0x80],
            vec![0x81, 0xa1, b'k', 0x2a],
            vec![0xde, 0, 1, 0xa1, b'a', 0x91, 0x01],
            vec![0xdf, 0, 0, 0, 1, 0xa1, b'b', 0x81, 0x01, 0x02],
        ];

        for sample in &samples {
            for prefix_len in 0..sample.len() {
                assert_eq!(
                    skip_msgpack_value(&sample[..prefix_len]),
                    Ok(None),
                    "prefix_len={prefix_len} for {sample:02x?}"
                );
                assert_eq!(
                    MsgpackCursor::new(&sample[..prefix_len]).skip_value(),
                    Err(MsgpackError::UnexpectedEof),
                    "cursor prefix_len={prefix_len} for {sample:02x?}"
                );
            }
            assert_eq!(skip_msgpack_value(sample), Ok(Some(sample.len())));
            let mut with_trailing = sample.clone();
            with_trailing.push(0xc1);
            assert_eq!(skip_msgpack_value(&with_trailing), Ok(Some(sample.len())));
        }

        // Complete-frame decode error vs incomplete-frame EOF
        assert_eq!(skip_msgpack_value(&[0xc1]), Err(MsgpackError::InvalidMarker));
        assert_eq!(
            skip_msgpack_value(&[0x91, 0xc1]),
            Err(MsgpackError::InvalidMarker)
        );
        assert_eq!(
            skip_msgpack_value(&[0x81, 0xa1, b'k', 0xc1]),
            Err(MsgpackError::InvalidMarker)
        );

        // Huge declared sizes on truncated buffers (including ext32 u32::MAX overflow guard on wasm32)
        assert_eq!(skip_msgpack_value(&[0xdd, 0xff, 0xff, 0xff, 0xff]), Ok(None));
        assert_eq!(skip_msgpack_value(&[0xdf, 0xff, 0xff, 0xff, 0xff]), Ok(None));
        assert_eq!(skip_msgpack_value(&[0xc6, 0xff, 0xff, 0xff, 0xff]), Ok(None));
        assert_eq!(skip_msgpack_value(&[0xdb, 0xff, 0xff, 0xff, 0xff]), Ok(None));
        assert_eq!(skip_msgpack_value(&[0xc9, 0xff, 0xff, 0xff, 0xff]), Ok(None));
        assert_eq!(
            skip_msgpack_value(&[0xc9, 0xff, 0xff, 0xff, 0xff, 0x00]),
            Ok(None)
        );
        assert_eq!(
            MsgpackCursor::new(&[0xc9, 0xff, 0xff, 0xff, 0xff, 0x00]).skip_value(),
            Err(MsgpackError::UnexpectedEof)
        );

        // Nesting depth boundary: 256 nested arrays + nil succeeds, 257 fails
        let mut depth_256 = vec![0x91; MAX_MSGPACK_DEPTH];
        depth_256.push(0xc0);
        assert_eq!(
            skip_msgpack_value(&depth_256),
            Ok(Some(MAX_MSGPACK_DEPTH + 1))
        );

        let mut depth_257 = vec![0x91; MAX_MSGPACK_DEPTH + 1];
        depth_257.push(0xc0);
        assert_eq!(
            skip_msgpack_value(&depth_257),
            Err(MsgpackError::MaxDepthExceeded)
        );
        assert_eq!(
            next_msgpack_frame_len(&depth_257),
            Err(MsgpackError::MaxDepthExceeded)
        );
    }

    #[test]
    fn cursor_primitives_read_values_and_skip_mismatches() {
        // Sequence: [array16(2): str8("ok"), map16(1): fixstr("k") -> true, neg_fixint(-5),
        //            int16(300), uint64(u64::MAX), float32(1.5), float64(-2.25), nil, fixext2(3, [7, 8])]
        let buf = [
            0xdc, 0x00, 0x02, // array16 len 2
            0xd9, 0x02, b'o', b'k', // str8 "ok"
            0xde, 0x00, 0x01, // map16 len 1
            0xa1, b'k', // fixstr "k"
            0xc3, // true
            0xfb, // -5 (neg fixint)
            0xd1, 0x01, 0x2c, // int16 300
            0xcf, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, // uint64::MAX
            0xca, 0x3f, 0xc0, 0x00, 0x00, // float32 1.5
            0xcb, 0xc0, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, // float64 -2.25
            0xc0, // nil
            0xd5, 0x03, 0x07, 0x08, // fixext2 type=3 data=[7, 8]
        ];
        let mut c = MsgpackCursor::new(&buf);
        assert_eq!(c.remaining(), buf.len());
        assert_eq!(c.read_array_len(), Ok(Some(2)));
        assert_eq!(c.read_str(), Ok(Some("ok")));
        assert_eq!(c.read_map_len(), Ok(Some(1)));
        assert_eq!(c.read_str(), Ok(Some("k")));
        assert_eq!(c.read_bool(), Ok(Some(true)));

        // Type mismatches skip cleanly and keep cursor aligned:
        // neg fixint -5 -> read_u64 returns Ok(None) and consumes the byte
        assert_eq!(c.read_u64(), Ok(None));
        // positive int16 300 -> read_u64 returns Ok(Some(300))
        assert_eq!(c.read_u64(), Ok(Some(300)));
        // uint64::MAX -> read_i64 returns Ok(None) and consumes 9 bytes
        assert_eq!(c.read_i64(), Ok(None));
        // float32 1.5 -> read_f64
        assert_eq!(c.read_f64(), Ok(Some(1.5)));
        // float64 -2.25 -> read_f64
        assert_eq!(c.read_f64(), Ok(Some(-2.25)));
        // nil -> try_read_ext returns Ok(None) WITHOUT advancing cursor, then read_str skips nil
        let pos_before_nil = c.position();
        assert_eq!(c.try_read_ext(), Ok(None));
        assert_eq!(c.position(), pos_before_nil);
        assert_eq!(c.read_str(), Ok(None));
        // fixext2 -> try_read_ext returns Ok(Some((3, &[7, 8])))
        assert_eq!(c.try_read_ext(), Ok(Some((3, &[7_u8, 8][..]))));
        assert_eq!(c.remaining(), 0);
    }

    #[test]
    fn cursor_rejects_invalid_utf8_and_truncated_ext() {
        let bad_utf8 = [0xa2, 0xff, 0xfe];
        let mut c = MsgpackCursor::new(&bad_utf8);
        assert_eq!(c.read_str(), Err(MsgpackError::InvalidUtf8));

        let trunc_ext32 = [0xc9, 0x00, 0x00, 0x00, 0x04, 0x01, 0xaa];
        let mut c2 = MsgpackCursor::new(&trunc_ext32);
        assert_eq!(c2.try_read_ext(), Err(MsgpackError::UnexpectedEof));
    }
}
