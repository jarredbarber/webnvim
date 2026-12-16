use webnvim_protocol::{REDRAW_METHOD, RPC_NOTIFICATION, RPC_REQUEST, RPC_RESPONSE};

use crate::grid::{
    CellText, CursorShape, EditorState, FloatAnchor, HlAttr, ModeInfo, PlacementKind,
    UnderlineStyle, WinViewport, WinViewportMargins, WindowPlacement,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameKind {
    Redraw { flushed: bool },
    Response { msgid: u64 },
    Request { msgid: u64, method: String },
    Notification { method: String },
}

const MAX_SKIP_DEPTH: usize = 64;

struct MsgpackCursor<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> MsgpackCursor<'a> {
    #[inline]
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    #[inline]
    fn peek_byte(&self) -> Result<u8, String> {
        self.buf
            .get(self.pos)
            .copied()
            .ok_or_else(|| "failed to decode msgpack frame: unexpected EOF".to_string())
    }

    #[inline]
    fn read_byte(&mut self) -> Result<u8, String> {
        let b = self.peek_byte()?;
        self.pos += 1;
        Ok(b)
    }

    #[inline]
    fn read_slice(&mut self, len: usize) -> Result<&'a [u8], String> {
        let end = self
            .pos
            .checked_add(len)
            .filter(|&e| e <= self.buf.len())
            .ok_or_else(|| "failed to decode msgpack frame: unexpected EOF".to_string())?;
        let slice = &self.buf[self.pos..end];
        self.pos = end;
        Ok(slice)
    }

    #[inline]
    fn read_u8(&mut self) -> Result<u8, String> {
        self.read_byte()
    }

    #[inline]
    fn read_u16(&mut self) -> Result<u16, String> {
        let s = self.read_slice(2)?;
        Ok(u16::from_be_bytes([s[0], s[1]]))
    }

    #[inline]
    fn read_u32(&mut self) -> Result<u32, String> {
        let s = self.read_slice(4)?;
        Ok(u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
    }

    #[inline]
    fn read_u64_raw(&mut self) -> Result<u64, String> {
        let s = self.read_slice(8)?;
        Ok(u64::from_be_bytes([
            s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7],
        ]))
    }

    #[inline]
    fn read_array_len(&mut self) -> Result<Option<usize>, String> {
        let marker = self.peek_byte()?;
        match marker {
            0x90..=0x9f => {
                self.pos += 1;
                Ok(Some((marker & 0x0f) as usize))
            }
            0xdc => {
                self.pos += 1;
                Ok(Some(self.read_u16()? as usize))
            }
            0xdd => {
                self.pos += 1;
                Ok(Some(self.read_u32()? as usize))
            }
            _ => {
                self.skip_value(0)?;
                Ok(None)
            }
        }
    }

    #[inline]
    fn read_map_len(&mut self) -> Result<Option<usize>, String> {
        let marker = self.peek_byte()?;
        match marker {
            0x80..=0x8f => {
                self.pos += 1;
                Ok(Some((marker & 0x0f) as usize))
            }
            0xde => {
                self.pos += 1;
                Ok(Some(self.read_u16()? as usize))
            }
            0xdf => {
                self.pos += 1;
                Ok(Some(self.read_u32()? as usize))
            }
            _ => {
                self.skip_value(0)?;
                Ok(None)
            }
        }
    }

    #[inline]
    fn read_str(&mut self) -> Result<Option<&'a str>, String> {
        let marker = self.peek_byte()?;
        let len = match marker {
            0xa0..=0xbf => {
                self.pos += 1;
                (marker & 0x1f) as usize
            }
            0xd9 => {
                self.pos += 1;
                self.read_u8()? as usize
            }
            0xda => {
                self.pos += 1;
                self.read_u16()? as usize
            }
            0xdb => {
                self.pos += 1;
                self.read_u32()? as usize
            }
            _ => {
                self.skip_value(0)?;
                return Ok(None);
            }
        };
        let bytes = self.read_slice(len)?;
        let s = std::str::from_utf8(bytes)
            .map_err(|e| format!("failed to decode msgpack utf8 string: {e}"))?;
        Ok(Some(s))
    }

    #[inline]
    fn read_i64(&mut self) -> Result<Option<i64>, String> {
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
                Ok(Some(self.read_u8()? as i64))
            }
            0xcd => {
                self.pos += 1;
                Ok(Some(self.read_u16()? as i64))
            }
            0xce => {
                self.pos += 1;
                Ok(Some(self.read_u32()? as i64))
            }
            0xcf => {
                self.pos += 1;
                Ok(i64::try_from(self.read_u64_raw()?).ok())
            }
            0xd0 => {
                self.pos += 1;
                Ok(Some((self.read_u8()? as i8) as i64))
            }
            0xd1 => {
                self.pos += 1;
                Ok(Some((self.read_u16()? as i16) as i64))
            }
            0xd2 => {
                self.pos += 1;
                Ok(Some((self.read_u32()? as i32) as i64))
            }
            0xd3 => {
                self.pos += 1;
                Ok(Some(self.read_u64_raw()? as i64))
            }
            _ => {
                self.skip_value(0)?;
                Ok(None)
            }
        }
    }

    #[inline]
    fn read_u64(&mut self) -> Result<Option<u64>, String> {
        let marker = self.peek_byte()?;
        match marker {
            0x00..=0x7f => {
                self.pos += 1;
                Ok(Some(marker as u64))
            }
            0xcc => {
                self.pos += 1;
                Ok(Some(self.read_u8()? as u64))
            }
            0xcd => {
                self.pos += 1;
                Ok(Some(self.read_u16()? as u64))
            }
            0xce => {
                self.pos += 1;
                Ok(Some(self.read_u32()? as u64))
            }
            0xcf => {
                self.pos += 1;
                Ok(Some(self.read_u64_raw()?))
            }
            0xe0..=0xff => {
                self.pos += 1;
                Ok(None)
            }
            0xd0 => {
                self.pos += 1;
                let v = self.read_u8()? as i8;
                Ok((v >= 0).then_some(v as u64))
            }
            0xd1 => {
                self.pos += 1;
                let v = self.read_u16()? as i16;
                Ok((v >= 0).then_some(v as u64))
            }
            0xd2 => {
                self.pos += 1;
                let v = self.read_u32()? as i32;
                Ok((v >= 0).then_some(v as u64))
            }
            0xd3 => {
                self.pos += 1;
                let v = self.read_u64_raw()? as i64;
                Ok((v >= 0).then_some(v as u64))
            }
            _ => {
                self.skip_value(0)?;
                Ok(None)
            }
        }
    }

    #[inline]
    fn read_f64(&mut self) -> Result<Option<f64>, String> {
        let marker = self.peek_byte()?;
        match marker {
            0xca => {
                self.pos += 1;
                let bits = self.read_u32()?;
                Ok(Some(f32::from_bits(bits) as f64))
            }
            0xcb => {
                self.pos += 1;
                let bits = self.read_u64_raw()?;
                Ok(Some(f64::from_bits(bits)))
            }
            _ => Ok(self.read_i64()?.map(|n| n as f64)),
        }
    }

    #[inline]
    fn read_bool(&mut self) -> Result<Option<bool>, String> {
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
                self.skip_value(0)?;
                Ok(None)
            }
        }
    }

    #[inline]
    fn read_rgb(&mut self) -> Result<Option<u32>, String> {
        Ok(self
            .read_i64()?
            .filter(|&n| n >= 0)
            .map(|n| (n as u32) & 0x00FF_FFFF))
    }

    fn read_handle(&mut self) -> Result<u64, String> {
        let marker = self.peek_byte()?;
        let ext_len = match marker {
            0xd4 => Some(1_usize),
            0xd5 => Some(2),
            0xd6 => Some(4),
            0xd7 => Some(8),
            0xd8 => Some(16),
            0xc7 => {
                self.pos += 1;
                Some(self.read_u8()? as usize)
            }
            0xc8 => {
                self.pos += 1;
                Some(self.read_u16()? as usize)
            }
            0xc9 => {
                self.pos += 1;
                Some(self.read_u32()? as usize)
            }
            _ => None,
        };
        if let Some(len) = ext_len {
            if matches!(marker, 0xd4..=0xd8) {
                self.pos += 1;
            }
            let _ext_type = self.read_u8()?;
            let data = self.read_slice(len)?;
            let mut inner = MsgpackCursor::new(data);
            if let Ok(Some(id)) = inner.read_u64() {
                return Ok(id);
            }
            let mut hash = 0xcbf2_9ce4_8422_2325_u64;
            for &b in data {
                hash ^= b as u64;
                hash = hash.wrapping_mul(0x0100_0000_01b3);
            }
            return Ok(hash);
        }
        Ok(self.read_u64()?.unwrap_or(0))
    }

    fn skip_value(&mut self, depth: usize) -> Result<(), String> {
        if depth > MAX_SKIP_DEPTH {
            return Err("failed to decode msgpack frame: nesting too deep".to_string());
        }
        let marker = self.read_byte()?;
        match marker {
            0x00..=0x7f | 0xc0 | 0xc2 | 0xc3 | 0xe0..=0xff => Ok(()),
            0xc1 => Err("failed to decode msgpack frame: invalid marker 0xc1".to_string()),
            0xa0..=0xbf => {
                let len = (marker & 0x1f) as usize;
                self.read_slice(len)?;
                Ok(())
            }
            0xcc | 0xd0 => {
                self.read_slice(1)?;
                Ok(())
            }
            0xcd | 0xd1 | 0xd4 => {
                self.read_slice(2)?;
                Ok(())
            }
            0xd5 => {
                self.read_slice(3)?;
                Ok(())
            }
            0xce | 0xd2 | 0xca => {
                self.read_slice(4)?;
                Ok(())
            }
            0xd6 => {
                self.read_slice(5)?;
                Ok(())
            }
            0xcf | 0xd3 | 0xcb => {
                self.read_slice(8)?;
                Ok(())
            }
            0xd7 => {
                self.read_slice(9)?;
                Ok(())
            }
            0xd8 => {
                self.read_slice(17)?;
                Ok(())
            }
            0xc4 | 0xd9 => {
                let len = self.read_u8()? as usize;
                self.read_slice(len)?;
                Ok(())
            }
            0xc5 | 0xda => {
                let len = self.read_u16()? as usize;
                self.read_slice(len)?;
                Ok(())
            }
            0xc6 | 0xdb => {
                let len = self.read_u32()? as usize;
                self.read_slice(len)?;
                Ok(())
            }
            0xc7 => {
                let len = self.read_u8()? as usize;
                self.read_u8()?;
                self.read_slice(len)?;
                Ok(())
            }
            0xc8 => {
                let len = self.read_u16()? as usize;
                self.read_u8()?;
                self.read_slice(len)?;
                Ok(())
            }
            0xc9 => {
                let len = self.read_u32()? as usize;
                self.read_u8()?;
                self.read_slice(len)?;
                Ok(())
            }
            0x90..=0x9f => {
                let len = (marker & 0x0f) as usize;
                for _ in 0..len {
                    self.skip_value(depth + 1)?;
                }
                Ok(())
            }
            0xdc => {
                let len = self.read_u16()? as usize;
                for _ in 0..len {
                    self.skip_value(depth + 1)?;
                }
                Ok(())
            }
            0xdd => {
                let len = self.read_u32()? as usize;
                for _ in 0..len {
                    self.skip_value(depth + 1)?;
                }
                Ok(())
            }
            0x80..=0x8f => {
                let len = (marker & 0x0f) as usize;
                for _ in 0..len {
                    self.skip_value(depth + 1)?;
                    self.skip_value(depth + 1)?;
                }
                Ok(())
            }
            0xde => {
                let len = self.read_u16()? as usize;
                for _ in 0..len {
                    self.skip_value(depth + 1)?;
                    self.skip_value(depth + 1)?;
                }
                Ok(())
            }
            0xdf => {
                let len = self.read_u32()? as usize;
                for _ in 0..len {
                    self.skip_value(depth + 1)?;
                    self.skip_value(depth + 1)?;
                }
                Ok(())
            }
        }
    }

    #[inline]
    fn skip_remaining(&mut self, count: usize) -> Result<(), String> {
        for _ in 0..count {
            self.skip_value(0)?;
        }
        Ok(())
    }
}

/// Decodes a single Msgpack-RPC binary frame and updates `EditorState` for `redraw` notifications
/// using zero-copy slice streaming without allocating an intermediate `Value` tree.
pub fn decode_rpc_frame(bytes: &[u8], state: &mut EditorState) -> Result<FrameKind, String> {
    let mut c = MsgpackCursor::new(bytes);
    let arr_len = c
        .read_array_len()?
        .ok_or_else(|| "msgpack-rpc frame is not an array".to_string())?;
    if arr_len == 0 {
        return Err("msgpack-rpc frame array is empty".to_string());
    }

    let msg_type = c
        .read_u64()?
        .ok_or_else(|| "msgpack-rpc message type is not an integer".to_string())?;

    match msg_type {
        RPC_REQUEST => {
            if arr_len < 4 {
                return Err("rpc request missing fields".to_string());
            }
            let msgid = c.read_u64()?.unwrap_or(0);
            let method = c.read_str()?.unwrap_or_default().to_string();
            Ok(FrameKind::Request { msgid, method })
        }
        RPC_RESPONSE => {
            if arr_len < 4 {
                return Err("rpc response missing fields".to_string());
            }
            let msgid = c.read_u64()?.unwrap_or(0);
            Ok(FrameKind::Response { msgid })
        }
        RPC_NOTIFICATION => {
            if arr_len < 3 {
                return Err("rpc notification missing fields".to_string());
            }
            let method = c.read_str()?.unwrap_or_default();
            if method != REDRAW_METHOD {
                return Ok(FrameKind::Notification {
                    method: method.to_string(),
                });
            }

            if state.pending_resync {
                state.reset_for_resync();
            }

            let events_len = c
                .read_array_len()?
                .ok_or_else(|| "redraw params is not an array".to_string())?;
            let mut flushed = false;
            for _ in 0..events_len {
                let Some(group_len) = c.read_array_len()? else {
                    continue;
                };
                if group_len == 0 {
                    continue;
                }
                let Some(event_name) = c.read_str()? else {
                    c.skip_remaining(group_len - 1)?;
                    continue;
                };
                if event_name == "flush" {
                    state.flush_count += 1;
                    flushed = true;
                    c.skip_remaining(group_len - 1)?;
                    continue;
                }
                for _ in 1..group_len {
                    let Some(args_len) = c.read_array_len()? else {
                        continue;
                    };
                    apply_redraw_event(event_name, args_len, &mut c, state)?;
                }
            }
            Ok(FrameKind::Redraw { flushed })
        }
        other => Err(format!("unknown msgpack-rpc type {other}")),
    }
}

fn apply_redraw_event(
    name: &str,
    args_len: usize,
    c: &mut MsgpackCursor<'_>,
    state: &mut EditorState,
) -> Result<(), String> {
    let mut consumed = 0;
    match name {
        "grid_resize" if args_len >= 3 => {
            let grid_id = c.read_u64()?.unwrap_or(1);
            let width = c.read_u64()?.unwrap_or(80) as usize;
            let height = c.read_u64()?.unwrap_or(24) as usize;
            consumed = 3;
            state.resize_grid(grid_id, width, height);
        }
        "grid_clear" if args_len >= 1 => {
            let grid_id = c.read_u64()?.unwrap_or(1);
            consumed = 1;
            if let Some(entry) = state.grids.get_mut(&grid_id) {
                entry.grid.clear();
            }
        }
        "grid_line" if args_len >= 4 => {
            let grid_id = c.read_u64()?.unwrap_or(1);
            let row = c.read_u64()?.unwrap_or(0) as usize;
            let mut col = c
                .read_u64()?
                .map_or(0, |v| usize::try_from(v).unwrap_or(usize::MAX));
            consumed = 4;
            let Some(cells_len) = c.read_array_len()? else {
                return c.skip_remaining(args_len - consumed);
            };
            state.ensure_grid(grid_id);
            if let Some(entry) = state.grids.get_mut(&grid_id) {
                entry.has_received_lines = true;
            }
            let grid = &mut state.grids.get_mut(&grid_id).expect("grid ensured").grid;
            let mut current_hl = 0_u64;
            for _ in 0..cells_len {
                let Some(cell_len) = c.read_array_len()? else {
                    continue;
                };
                if cell_len == 0 {
                    continue;
                }
                let text = c.read_str()?.unwrap_or(" ");
                let mut cell_consumed = 1;
                if cell_len >= 2 {
                    if let Some(hl) = c.read_u64()? {
                        current_hl = hl;
                    }
                    cell_consumed = 2;
                }
                let repeat = if cell_len >= 3 {
                    cell_consumed = 3;
                    c.read_u64()?
                        .map_or(1, |v| usize::try_from(v).unwrap_or(usize::MAX))
                } else {
                    1
                };
                c.skip_remaining(cell_len - cell_consumed)?;

                let count = repeat.min(grid.cols.saturating_sub(col));
                if count == 1 {
                    grid.set_cell(row, col, text, current_hl);
                } else if count > 1 {
                    let cell_text = CellText::from_text(text);
                    for offset in 0..count {
                        grid.set_cell_text(row, col + offset, cell_text.clone(), current_hl);
                    }
                }
                col = col.saturating_add(repeat);
            }
        }
        "grid_scroll" if args_len >= 7 => {
            let grid_id = c.read_u64()?.unwrap_or(1);
            let top = c.read_u64()?.unwrap_or(0) as usize;
            let bot = c.read_u64()?.unwrap_or(0) as usize;
            let left = c.read_u64()?.unwrap_or(0) as usize;
            let right = c.read_u64()?.unwrap_or(0) as usize;
            let rows = c.read_i64()?.unwrap_or(0) as isize;
            let cols = c.read_i64()?.unwrap_or(0) as isize;
            consumed = 7;
            if let Some(entry) = state.grids.get_mut(&grid_id) {
                entry.grid.scroll(top, bot, left, right, rows, cols);
            }
            if rows != 0 {
                let batch = state.batch_scroll.entry(grid_id).or_default();
                batch.has_grid_scroll = true;
                batch.grid_scroll_rows = batch.grid_scroll_rows.saturating_add(rows as i64);
                batch.grid_scroll_top = top;
                batch.grid_scroll_bot = bot;
            }
        }
        "grid_cursor_goto" if args_len >= 3 => {
            let grid_id = c.read_u64()?.unwrap_or(1);
            let row = c.read_u64()?.unwrap_or(0) as usize;
            let col = c.read_u64()?.unwrap_or(0) as usize;
            consumed = 3;
            state.cursor_grid = grid_id;
            state.cursor_row = row;
            state.cursor_col = col;
        }
        "grid_destroy" if args_len >= 1 => {
            let grid_id = c.read_u64()?.unwrap_or(0);
            consumed = 1;
            if grid_id > 1 {
                state.placements.remove(&grid_id);
                state.grids.remove(&grid_id);
                state.viewports.remove(&grid_id);
                state.viewport_margins.remove(&grid_id);
                state.pending_placements.remove(&grid_id);
                state.batch_scroll.remove(&grid_id);
                state.removed_anim_grids.push(grid_id);
            }
        }
        "win_pos" if args_len >= 6 => {
            let grid_id = c.read_u64()?.unwrap_or(0);
            let win = c.read_handle()?;
            let start_row = c.read_u64()?.unwrap_or(0) as usize;
            let start_col = c.read_u64()?.unwrap_or(0) as usize;
            let width = c.read_u64()?.unwrap_or(0) as usize;
            let height = c.read_u64()?.unwrap_or(0) as usize;
            consumed = 6;
            if grid_id != 0 {
                state.ensure_grid(grid_id);
                state.pending_placements.remove(&grid_id);
                state.placements.insert(
                    grid_id,
                    WindowPlacement {
                        kind: PlacementKind::Split {
                            win,
                            start_row,
                            start_col,
                            width,
                            height,
                        },
                        hidden: false,
                    },
                );
            }
        }
        "win_float_pos" if args_len >= 8 => {
            let grid_id = c.read_u64()?.unwrap_or(0);
            let win = c.read_handle()?;
            let anchor = FloatAnchor::parse(c.read_str()?.unwrap_or("NW"));
            let anchor_grid = c.read_u64()?.unwrap_or(1);
            let anchor_row = c.read_f64()?.unwrap_or(0.0);
            let anchor_col = c.read_f64()?.unwrap_or(0.0);
            let focusable = c.read_bool()?.unwrap_or(true);
            let zindex = c.read_i64()?.unwrap_or(50);
            consumed = 8;
            let compindex = if args_len >= 9 {
                consumed = 9;
                c.read_i64()?.unwrap_or(0)
            } else {
                0
            };
            let screen_row = if args_len >= 10 {
                consumed = 10;
                c.read_f64()?
            } else {
                None
            };
            let screen_col = if args_len >= 11 {
                consumed = 11;
                c.read_f64()?
            } else {
                None
            };
            if grid_id != 0 {
                let order = state.next_seq();
                state.ensure_grid(grid_id);
                state.pending_placements.remove(&grid_id);
                state.placements.insert(
                    grid_id,
                    WindowPlacement {
                        kind: PlacementKind::Float {
                            win,
                            anchor,
                            anchor_grid,
                            anchor_row,
                            anchor_col,
                            focusable,
                            zindex,
                            compindex,
                            screen_row,
                            screen_col,
                            order,
                        },
                        hidden: false,
                    },
                );
            }
        }
        "win_external_pos" if args_len >= 2 => {
            let grid_id = c.read_u64()?.unwrap_or(0);
            let win = c.read_handle()?;
            consumed = 2;
            if grid_id > 1 {
                state.pending_placements.remove(&grid_id);
                state.placements.insert(
                    grid_id,
                    WindowPlacement {
                        kind: PlacementKind::External { win },
                        hidden: false,
                    },
                );
            }
        }
        "win_hide" if args_len >= 1 => {
            let grid_id = c.read_u64()?.unwrap_or(0);
            consumed = 1;
            if grid_id > 1 {
                if let Some(p) = state.placements.get_mut(&grid_id) {
                    p.hidden = true;
                }
                state.batch_scroll.remove(&grid_id);
                state.removed_anim_grids.push(grid_id);
            }
        }
        "win_close" if args_len >= 1 => {
            let grid_id = c.read_u64()?.unwrap_or(0);
            consumed = 1;
            if grid_id > 1 {
                state.placements.remove(&grid_id);
                state.pending_placements.remove(&grid_id);
                state.batch_scroll.remove(&grid_id);
                state.removed_anim_grids.push(grid_id);
            }
        }
        "win_viewport" if args_len >= 6 => {
            let grid_id = c.read_u64()?.unwrap_or(0);
            let win = c.read_handle()?;
            let topline = c.read_u64()?.unwrap_or(0);
            let botline = c.read_u64()?.unwrap_or(0);
            let curline = c.read_u64()?.unwrap_or(0);
            let curcol = c.read_u64()?.unwrap_or(0);
            consumed = 6;
            let line_count = if args_len >= 7 {
                consumed = 7;
                c.read_u64()?.unwrap_or(0)
            } else {
                0
            };
            let scroll_delta = if args_len >= 8 {
                consumed = 8;
                c.read_i64()?.unwrap_or(0)
            } else {
                0
            };
            if grid_id != 0 {
                let prev = state.viewports.get(&grid_id).copied();
                let batch = state.batch_scroll.entry(grid_id).or_default();
                if !batch.had_viewport {
                    batch.prev_viewport = prev;
                    batch.had_viewport = true;
                }
                state.viewports.insert(
                    grid_id,
                    WinViewport {
                        win,
                        topline,
                        botline,
                        curline,
                        curcol,
                        line_count,
                        scroll_delta,
                    },
                );
            }
        }
        "win_viewport_margins" if args_len >= 6 => {
            let grid_id = c.read_u64()?.unwrap_or(0);
            let win = c.read_handle()?;
            let top = c.read_u64()?.unwrap_or(0) as u16;
            let bottom = c.read_u64()?.unwrap_or(0) as u16;
            let left = c.read_u64()?.unwrap_or(0) as u16;
            let right = c.read_u64()?.unwrap_or(0) as u16;
            consumed = 6;
            if grid_id != 0 {
                state.viewport_margins.insert(
                    grid_id,
                    WinViewportMargins {
                        win,
                        top,
                        bottom,
                        left,
                        right,
                    },
                );
            }
        }
        "msg_set_pos" if args_len >= 4 => {
            let grid_id = c.read_u64()?.unwrap_or(0);
            let row = c.read_u64()?.unwrap_or(0) as usize;
            let scrolled = c.read_bool()?.unwrap_or(false);
            let sep_char = c.read_str()?.unwrap_or(" ").to_string();
            consumed = 4;
            let zindex = if args_len >= 5 {
                consumed = 5;
                c.read_i64()?.unwrap_or(200)
            } else {
                200
            };
            if grid_id > 1 {
                let order = state.next_seq();
                state.ensure_grid(grid_id);
                state.pending_placements.remove(&grid_id);
                state.placements.insert(
                    grid_id,
                    WindowPlacement {
                        kind: PlacementKind::Message {
                            row,
                            scrolled,
                            sep_char,
                            zindex,
                            order,
                        },
                        hidden: false,
                    },
                );
            }
        }
        "default_colors_set" if args_len >= 3 => {
            if let Some(fg) = c.read_rgb()? {
                state.default_colors.fg = fg;
            }
            if let Some(bg) = c.read_rgb()? {
                state.default_colors.bg = bg;
            }
            if let Some(sp) = c.read_rgb()? {
                state.default_colors.sp = sp;
            }
            consumed = 3;
            state.hl_version = state.hl_version.wrapping_add(1);
        }
        "hl_attr_define" if args_len >= 2 => {
            let id = c.read_u64()?.unwrap_or(0);
            consumed = 2;
            let mut attr = HlAttr::default();
            if let Some(map_len) = c.read_map_len()? {
                for _ in 0..map_len {
                    let Some(key) = c.read_str()? else {
                        c.skip_value(0)?;
                        continue;
                    };
                    match key {
                        "foreground" => attr.fg = c.read_rgb()?,
                        "background" => attr.bg = c.read_rgb()?,
                        "special" => attr.sp = c.read_rgb()?,
                        "reverse" => attr.reverse = c.read_bool()?.unwrap_or(false),
                        "bold" => attr.bold = c.read_bool()?.unwrap_or(false),
                        "italic" => attr.italic = c.read_bool()?.unwrap_or(false),
                        "underline" => {
                            if c.read_bool()?.unwrap_or(false) {
                                attr.underline = UnderlineStyle::Single;
                            }
                        }
                        "underdouble" => {
                            if c.read_bool()?.unwrap_or(false) {
                                attr.underline = UnderlineStyle::Double;
                            }
                        }
                        "undercurl" => {
                            if c.read_bool()?.unwrap_or(false) {
                                attr.underline = UnderlineStyle::Curl;
                            }
                        }
                        "underdotted" => {
                            if c.read_bool()?.unwrap_or(false) {
                                attr.underline = UnderlineStyle::Dotted;
                            }
                        }
                        "underdashed" => {
                            if c.read_bool()?.unwrap_or(false) {
                                attr.underline = UnderlineStyle::Dashed;
                            }
                        }
                        "strikethrough" => attr.strikethrough = c.read_bool()?.unwrap_or(false),
                        _ => c.skip_value(0)?,
                    }
                }
            }
            state.hl_attrs.insert(id, attr);
            state.hl_version = state.hl_version.wrapping_add(1);
        }
        "mode_info_set" if args_len >= 2 => {
            state.cursor_style_enabled = c.read_bool()?.unwrap_or(true);
            consumed = 2;
            if let Some(list_len) = c.read_array_len()? {
                let bounded_cap = list_len.min(c.buf.len().saturating_sub(c.pos));
                let mut modes = Vec::with_capacity(bounded_cap);
                for _ in 0..list_len {
                    let mut info = ModeInfo::default();
                    if let Some(map_len) = c.read_map_len()? {
                        for _ in 0..map_len {
                            let Some(key) = c.read_str()? else {
                                c.skip_value(0)?;
                                continue;
                            };
                            match key {
                                "name" => {
                                    if let Some(s) = c.read_str()? {
                                        info.name = s.to_string();
                                    }
                                }
                                "short_name" => {
                                    if let Some(s) = c.read_str()? {
                                        info.short_name = s.to_string();
                                    }
                                }
                                "cursor_shape" => {
                                    info.cursor_shape = match c.read_str()? {
                                        Some("vertical") => CursorShape::Vertical,
                                        Some("horizontal") => CursorShape::Horizontal,
                                        _ => CursorShape::Block,
                                    };
                                }
                                "cell_percentage" => {
                                    info.cell_percentage = c.read_u64()?.unwrap_or(0) as u16;
                                }
                                "attr_id" => {
                                    info.attr_id = c.read_u64()?.unwrap_or(0);
                                }
                                _ => c.skip_value(0)?,
                            }
                        }
                    }
                    modes.push(info);
                }
                if !modes.is_empty() {
                    state.modes = modes;
                }
            }
            state.hl_version = state.hl_version.wrapping_add(1);
        }
        "mode_change" if args_len >= 2 => {
            if let Some(mode) = c.read_str()? {
                state.current_mode_name = mode.to_string();
            }
            if let Some(idx) = c.read_u64()? {
                state.current_mode_idx = idx as usize;
            }
            consumed = 2;
        }
        _ => {}
    }
    c.skip_remaining(args_len - consumed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rmpv::Value;

    fn encode_val(val: &Value) -> Vec<u8> {
        let mut buf = Vec::new();
        rmpv::encode::write_value(&mut buf, val).expect("encode msgpack value");
        buf
    }

    #[test]
    fn decode_rpc_frame_rejects_malformed_and_invalid_frames() {
        let mut state = EditorState::default();

        // Malformed msgpack bytes (0xc1 is never-used msgpack tag; truncated fixarray)
        assert!(decode_rpc_frame(&[0xc1], &mut state).is_err());
        assert!(decode_rpc_frame(&[0x94, 0x00, 0x01], &mut state).is_err());

        // Non-array frame
        let non_array = encode_val(&Value::from(42));
        let err = decode_rpc_frame(&non_array, &mut state).unwrap_err();
        assert!(err.contains("not an array"), "unexpected err: {err}");

        // Empty array
        let empty = encode_val(&Value::Array(vec![]));
        let err = decode_rpc_frame(&empty, &mut state).unwrap_err();
        assert!(err.contains("empty"), "unexpected err: {err}");

        // Non-integer message type
        let bad_type = encode_val(&Value::Array(vec![
            Value::from("request"),
            Value::from(1),
            Value::from("nvim_eval"),
            Value::Array(vec![]),
        ]));
        let err = decode_rpc_frame(&bad_type, &mut state).unwrap_err();
        assert!(err.contains("not an integer"), "unexpected err: {err}");

        // Truncated request (< 4 elements)
        let short_req = encode_val(&Value::Array(vec![
            Value::from(RPC_REQUEST),
            Value::from(1),
            Value::from("nvim_eval"),
        ]));
        let err = decode_rpc_frame(&short_req, &mut state).unwrap_err();
        assert!(err.contains("request"), "unexpected err: {err}");

        // Truncated response (< 4 elements)
        let short_resp = encode_val(&Value::Array(vec![
            Value::from(RPC_RESPONSE),
            Value::from(1),
            Value::Nil,
        ]));
        let err = decode_rpc_frame(&short_resp, &mut state).unwrap_err();
        assert!(err.contains("response"), "unexpected err: {err}");

        // Truncated notification (< 3 elements)
        let short_notif = encode_val(&Value::Array(vec![
            Value::from(RPC_NOTIFICATION),
            Value::from("redraw"),
        ]));
        let err = decode_rpc_frame(&short_notif, &mut state).unwrap_err();
        assert!(err.contains("notification"), "unexpected err: {err}");

        // Non-array redraw params
        let bad_redraw_params = encode_val(&Value::Array(vec![
            Value::from(RPC_NOTIFICATION),
            Value::from(REDRAW_METHOD),
            Value::from("not-an-array"),
        ]));
        let err = decode_rpc_frame(&bad_redraw_params, &mut state).unwrap_err();
        assert!(err.contains("redraw params"), "unexpected err: {err}");

        // Unknown RPC type tag
        let unknown_type = encode_val(&Value::Array(vec![
            Value::from(99),
            Value::from(1),
            Value::from(2),
            Value::from(3),
        ]));
        let err = decode_rpc_frame(&unknown_type, &mut state).unwrap_err();
        assert!(err.contains("unknown msgpack-rpc type 99"), "unexpected err: {err}");
    }

    #[test]
    fn decode_rpc_frame_handles_non_redraw_frames_and_unflushed_redraw() {
        let mut state = EditorState::default();

        let req = encode_val(&Value::Array(vec![
            Value::from(RPC_REQUEST),
            Value::from(7),
            Value::from("nvim_eval"),
            Value::Array(vec![Value::from("1+1")]),
        ]));
        assert_eq!(
            decode_rpc_frame(&req, &mut state).unwrap(),
            FrameKind::Request {
                msgid: 7,
                method: "nvim_eval".to_string(),
            }
        );

        let resp = encode_val(&Value::Array(vec![
            Value::from(RPC_RESPONSE),
            Value::from(9),
            Value::Nil,
            Value::from("ok"),
        ]));
        assert_eq!(
            decode_rpc_frame(&resp, &mut state).unwrap(),
            FrameKind::Response { msgid: 9 }
        );

        let notif = encode_val(&Value::Array(vec![
            Value::from(RPC_NOTIFICATION),
            Value::from("webnvim_mode"),
            Value::Array(vec![Value::from("insert")]),
        ]));
        assert_eq!(
            decode_rpc_frame(&notif, &mut state).unwrap(),
            FrameKind::Notification {
                method: "webnvim_mode".to_string(),
            }
        );

        // Redraw without flush returns flushed = false and does not bump flush_count
        let unflushed = encode_val(&Value::Array(vec![
            Value::from(RPC_NOTIFICATION),
            Value::from(REDRAW_METHOD),
            Value::Array(vec![Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(12), Value::from(4)]),
            ])]),
        ]));
        assert_eq!(
            decode_rpc_frame(&unflushed, &mut state).unwrap(),
            FrameKind::Redraw { flushed: false }
        );
        assert_eq!(state.flush_count, 0);
        assert_eq!(state.grid(1).unwrap().cols, 12);
        assert_eq!(state.grid(1).unwrap().rows, 4);
    }

    #[test]
    fn decode_rpc_frame_applies_grid_clear_downward_scroll_and_reverse_hl_attr() {
        let mut state = EditorState::default();

        let setup = encode_val(&Value::Array(vec![
            Value::from(RPC_NOTIFICATION),
            Value::from(REDRAW_METHOD),
            Value::Array(vec![
                Value::Array(vec![
                    Value::from("default_colors_set"),
                    Value::Array(vec![
                        Value::from(0xDD_EE_FF),
                        Value::from(0x10_20_30),
                        Value::from(0xFF_44_44),
                    ]),
                ]),
                Value::Array(vec![
                    Value::from("hl_attr_define"),
                    Value::Array(vec![
                        Value::from(4),
                        Value::Map(vec![(Value::from("reverse"), Value::from(true))]),
                    ]),
                ]),
                Value::Array(vec![
                    Value::from("grid_resize"),
                    Value::Array(vec![Value::from(1), Value::from(6), Value::from(4)]),
                ]),
                Value::Array(vec![
                    Value::from("grid_line"),
                    Value::Array(vec![
                        Value::from(1),
                        Value::from(0),
                        Value::from(0),
                        Value::Array(vec![
                            Value::Array(vec![Value::from("T"), Value::from(4)]),
                            Value::Array(vec![Value::from("O")]),
                            Value::Array(vec![Value::from("P")]),
                        ]),
                    ]),
                ]),
                Value::Array(vec![
                    Value::from("grid_scroll"),
                    Value::Array(vec![
                        Value::from(1),
                        Value::from(0),
                        Value::from(4),
                        Value::from(0),
                        Value::from(6),
                        Value::from(-1),
                        Value::from(0),
                    ]),
                ]),
                Value::Array(vec![Value::from("flush")]),
            ]),
        ]));

        assert_eq!(
            decode_rpc_frame(&setup, &mut state).unwrap(),
            FrameKind::Redraw { flushed: true }
        );
        // "TOP" shifted down from row 0 to row 1; row 0 cleared to spaces
        assert_eq!(state.grid(1).unwrap().row_text(0), "      ");
        assert!(state.grid(1).unwrap().row_text(1).starts_with("TOP"));
        assert_eq!(state.grid(1).unwrap().cell(1, 0).unwrap().hl_id, 4);
        // reverse: true swapped default fg/bg
        assert_eq!(state.resolve_colors(4), (0x10_20_30, 0xDD_EE_FF));

        // grid_clear on non-primary grid (2) leaves grid 1 intact; grid_clear on grid 1 clears all cells
        let clear_other_then_primary = encode_val(&Value::Array(vec![
            Value::from(RPC_NOTIFICATION),
            Value::from(REDRAW_METHOD),
            Value::Array(vec![
                Value::Array(vec![
                    Value::from("grid_clear"),
                    Value::Array(vec![Value::from(2)]),
                ]),
                Value::Array(vec![Value::from("flush")]),
            ]),
        ]));
        assert_eq!(
            decode_rpc_frame(&clear_other_then_primary, &mut state).unwrap(),
            FrameKind::Redraw { flushed: true }
        );
        assert!(state.grid(1).unwrap().row_text(1).starts_with("TOP"));

        let clear_primary = encode_val(&Value::Array(vec![
            Value::from(RPC_NOTIFICATION),
            Value::from(REDRAW_METHOD),
            Value::Array(vec![
                Value::Array(vec![
                    Value::from("grid_clear"),
                    Value::Array(vec![Value::from(1)]),
                ]),
                Value::Array(vec![Value::from("flush")]),
            ]),
        ]));
        assert_eq!(
            decode_rpc_frame(&clear_primary, &mut state).unwrap(),
            FrameKind::Redraw { flushed: true }
        );
        for r in 0..4 {
            assert_eq!(state.grid(1).unwrap().row_text(r), "      ");
            for c in 0..6 {
                assert_eq!(state.grid(1).unwrap().cell(r, c).unwrap().hl_id, 0);
            }
        }
    }

    #[test]
    fn decode_rpc_frame_recovers_cleanly_across_split_flush_vsplit_and_float_frames() {
        let mut state = EditorState::default();

        // Initial single-window attach: root grid 1 + active split grid 2 placed and drawn
        let initial = encode_val(&Value::Array(vec![
            Value::from(RPC_NOTIFICATION),
            Value::from(REDRAW_METHOD),
            Value::Array(vec![
                Value::Array(vec![
                    Value::from("grid_resize"),
                    Value::Array(vec![Value::from(1), Value::from(80), Value::from(24)]),
                    Value::Array(vec![Value::from(2), Value::from(80), Value::from(23)]),
                ]),
                Value::Array(vec![
                    Value::from("win_pos"),
                    Value::Array(vec![
                        Value::from(2),
                        Value::from(1000),
                        Value::from(0),
                        Value::from(0),
                        Value::from(80),
                        Value::from(23),
                    ]),
                ]),
                Value::Array(vec![
                    Value::from("grid_line"),
                    Value::Array(vec![
                        Value::from(2),
                        Value::from(0),
                        Value::from(0),
                        Value::Array(vec![
                            Value::Array(vec![Value::from("L")]),
                            Value::Array(vec![Value::from("E")]),
                            Value::Array(vec![Value::from("F")]),
                            Value::Array(vec![Value::from("T")]),
                        ]),
                    ]),
                ]),
                Value::Array(vec![Value::from("flush")]),
            ]),
        ]));
        assert_eq!(
            decode_rpc_frame(&initial, &mut state).unwrap(),
            FrameKind::Redraw { flushed: true }
        );
        assert!(!state.has_unplaced_grids());
        assert!(!state.needs_multigrid_resync());

        // Split-flush Frame 1 (:vsplit): grid_resize(3) -> flush without win_pos yet
        let vsplit_resize_only = encode_val(&Value::Array(vec![
            Value::from(RPC_NOTIFICATION),
            Value::from(REDRAW_METHOD),
            Value::Array(vec![
                Value::Array(vec![
                    Value::from("grid_resize"),
                    Value::Array(vec![Value::from(2), Value::from(39), Value::from(23)]),
                    Value::Array(vec![Value::from(3), Value::from(40), Value::from(23)]),
                ]),
                Value::Array(vec![Value::from("flush")]),
            ]),
        ]));
        assert_eq!(
            decode_rpc_frame(&vsplit_resize_only, &mut state).unwrap(),
            FrameKind::Redraw { flushed: true }
        );
        // Transiently unplaced between split-flush frames; grid 2 remains placed
        assert!(state.has_unplaced_grids());
        assert!(state.needs_multigrid_resync());
        assert!(!state.pending_placements.contains(&2));
        assert!(state.pending_placements.contains(&3));

        // Split-flush Frame 2: win_pos(3) + grid_line(3) -> flush
        let vsplit_place_and_draw = encode_val(&Value::Array(vec![
            Value::from(RPC_NOTIFICATION),
            Value::from(REDRAW_METHOD),
            Value::Array(vec![
                Value::Array(vec![
                    Value::from("win_pos"),
                    Value::Array(vec![
                        Value::from(3),
                        Value::from(1001),
                        Value::from(0),
                        Value::from(40),
                        Value::from(40),
                        Value::from(23),
                    ]),
                ]),
                Value::Array(vec![
                    Value::from("grid_line"),
                    Value::Array(vec![
                        Value::from(3),
                        Value::from(0),
                        Value::from(0),
                        Value::Array(vec![
                            Value::Array(vec![Value::from("R")]),
                            Value::Array(vec![Value::from("I")]),
                            Value::Array(vec![Value::from("G")]),
                            Value::Array(vec![Value::from("H")]),
                            Value::Array(vec![Value::from("T")]),
                        ]),
                    ]),
                ]),
                Value::Array(vec![Value::from("flush")]),
            ]),
        ]));
        assert_eq!(
            decode_rpc_frame(&vsplit_place_and_draw, &mut state).unwrap(),
            FrameKind::Redraw { flushed: true }
        );
        assert!(!state.has_unplaced_grids());
        assert!(!state.needs_multigrid_resync());
        assert!(state.grid(2).unwrap().row_text(0).starts_with("LEFT"));
        assert!(state.grid(3).unwrap().row_text(0).starts_with("RIGHT"));
        assert_eq!(state.visible_layers().len(), 3);

        // Split-flush Float Frame 1: grid_resize(4) -> flush without win_float_pos yet
        let float_resize_only = encode_val(&Value::Array(vec![
            Value::from(RPC_NOTIFICATION),
            Value::from(REDRAW_METHOD),
            Value::Array(vec![
                Value::Array(vec![
                    Value::from("grid_resize"),
                    Value::Array(vec![Value::from(4), Value::from(12), Value::from(4)]),
                ]),
                Value::Array(vec![Value::from("flush")]),
            ]),
        ]));
        assert_eq!(
            decode_rpc_frame(&float_resize_only, &mut state).unwrap(),
            FrameKind::Redraw { flushed: true }
        );
        assert!(state.has_unplaced_grids());
        assert!(state.needs_multigrid_resync());

        // Split-flush Float Frame 2: win_float_pos(4) + grid_line(4) -> flush
        let float_place_and_draw = encode_val(&Value::Array(vec![
            Value::from(RPC_NOTIFICATION),
            Value::from(REDRAW_METHOD),
            Value::Array(vec![
                Value::Array(vec![
                    Value::from("win_float_pos"),
                    Value::Array(vec![
                        Value::from(4),
                        Value::from(1002),
                        Value::from("NW"),
                        Value::from(1),
                        Value::from(2.0),
                        Value::from(5.0),
                        Value::from(false),
                        Value::from(50),
                    ]),
                ]),
                Value::Array(vec![
                    Value::from("grid_line"),
                    Value::Array(vec![
                        Value::from(4),
                        Value::from(0),
                        Value::from(0),
                        Value::Array(vec![
                            Value::Array(vec![Value::from("F")]),
                            Value::Array(vec![Value::from("L")]),
                            Value::Array(vec![Value::from("T")]),
                        ]),
                    ]),
                ]),
                Value::Array(vec![Value::from("flush")]),
            ]),
        ]));
        assert_eq!(
            decode_rpc_frame(&float_place_and_draw, &mut state).unwrap(),
            FrameKind::Redraw { flushed: true }
        );
        assert!(!state.has_unplaced_grids());
        assert!(!state.needs_multigrid_resync());
        assert!(state.grid(4).unwrap().row_text(0).starts_with("FLT"));
        assert_eq!(state.visible_layers().len(), 4);
    }

    #[test]
    fn decode_rpc_frame_guards_ext32_overflow_mode_info_set_oom_and_grid_line_repeat_bounds() {
        let mut state = EditorState::default();

        // 1. ext32 (0xc9) claiming u32::MAX bytes inside skipped event args must return Err (no usize wrap)
        // Frame: [2, "redraw", [["unknown_ev", [<ext32 type=0 len=u32::MAX>]]]]
        let mut ext32_frame = vec![
            0x93, 0x02, 0xa6, b'r', b'e', b'd', b'r', b'a', b'w', 0x91, 0x92, 0xaa, b'u', b'n',
            b'k', b'n', b'o', b'w', b'n', b'_', b'e', b'v', 0x91, 0xc9, 0xff, 0xff, 0xff, 0xff,
            0x00,
        ];
        assert!(decode_rpc_frame(&ext32_frame, &mut state).is_err());
        // Truncated before ext type byte also returns Err
        ext32_frame.pop();
        assert!(decode_rpc_frame(&ext32_frame, &mut state).is_err());

        // 2. Truncated mode_info_set with array32 (0xdd) claiming u32::MAX modes must return Err without OOM
        // Frame: [2, "redraw", [["mode_info_set", [true, <array32 len=u32::MAX>]]]]
        let mode_oom_frame = vec![
            0x93, 0x02, 0xa6, b'r', b'e', b'd', b'r', b'a', b'w', 0x91, 0x92, 0xad, b'm', b'o',
            b'd', b'e', b'_', b'i', b'n', b'f', b'o', b'_', b's', b'e', b't', 0x92, 0xc3, 0xdd,
            0xff, 0xff, 0xff, 0xff,
        ];
        assert!(decode_rpc_frame(&mode_oom_frame, &mut state).is_err());

        // 3. grid_line with huge repeat and near-u32::MAX col must stay bounded and never wrap col
        let huge_repeat = encode_val(&Value::Array(vec![
            Value::from(RPC_NOTIFICATION),
            Value::from(REDRAW_METHOD),
            Value::Array(vec![
                Value::Array(vec![
                    Value::from("grid_resize"),
                    Value::Array(vec![Value::from(1), Value::from(8), Value::from(2)]),
                ]),
                Value::Array(vec![
                    Value::from("grid_line"),
                    Value::Array(vec![
                        Value::from(1),
                        Value::from(0),
                        Value::from(2),
                        Value::Array(vec![Value::Array(vec![
                            Value::from("Z"),
                            Value::from(1),
                            Value::from(u64::MAX),
                        ])]),
                    ]),
                    Value::Array(vec![
                        Value::from(1),
                        Value::from(1),
                        Value::from(u32::MAX as u64 - 1),
                        Value::Array(vec![Value::Array(vec![
                            Value::from("W"),
                            Value::from(1),
                            Value::from(10),
                        ])]),
                    ]),
                ]),
                Value::Array(vec![Value::from("flush")]),
            ]),
        ]));
        assert_eq!(
            decode_rpc_frame(&huge_repeat, &mut state).unwrap(),
            FrameKind::Redraw { flushed: true }
        );
        assert_eq!(state.grid(1).unwrap().row_text(0), "  ZZZZZZ");
        assert_eq!(state.grid(1).unwrap().row_text(1), "        ");
    }
}
