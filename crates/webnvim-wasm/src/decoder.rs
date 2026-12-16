use std::io::Cursor;

use rmpv::Value;
use webnvim_protocol::{REDRAW_METHOD, RPC_NOTIFICATION, RPC_REQUEST, RPC_RESPONSE};

use crate::grid::{
    CursorShape, EditorState, FloatAnchor, HlAttr, ModeInfo, PlacementKind, UnderlineStyle,
    WinViewport, WinViewportMargins, WindowPlacement,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameKind {
    Redraw { flushed: bool },
    Response { msgid: u64 },
    Request { msgid: u64, method: String },
    Notification { method: String },
}

fn value_to_u64(v: &Value) -> Option<u64> {
    match v {
        Value::Integer(i) => i
            .as_u64()
            .or_else(|| i.as_i64().filter(|&n| n >= 0).map(|n| n as u64)),
        _ => None,
    }
}

fn value_to_i64(v: &Value) -> Option<i64> {
    match v {
        Value::Integer(i) => i
            .as_i64()
            .or_else(|| i.as_u64().and_then(|n| i64::try_from(n).ok())),
        _ => None,
    }
}

fn value_to_f64(v: &Value) -> Option<f64> {
    match v {
        Value::F64(f) => Some(*f),
        Value::F32(f) => Some(*f as f64),
        Value::Integer(_) => value_to_i64(v).map(|n| n as f64),
        _ => None,
    }
}

fn value_to_handle(v: &Value) -> u64 {
    if let Some(id) = value_to_u64(v) {
        return id;
    }
    if let Value::Ext(_, data) = v {
        let mut cursor = Cursor::new(data.as_slice());
        if let Ok(inner) = rmpv::decode::read_value(&mut cursor) {
            if let Some(id) = value_to_u64(&inner) {
                return id;
            }
        }
        let mut hash = 0xcbf2_9ce4_8422_2325_u64;
        for &b in data {
            hash ^= b as u64;
            hash = hash.wrapping_mul(0x0100_0000_01b3);
        }
        return hash;
    }
    0
}

fn value_to_rgb(v: &Value) -> Option<u32> {
    value_to_i64(v)
        .filter(|&n| n >= 0)
        .map(|n| (n as u32) & 0x00FF_FFFF)
}

/// Decodes a single Msgpack-RPC binary frame and updates `EditorState` for `redraw` notifications.
pub fn decode_rpc_frame(bytes: &[u8], state: &mut EditorState) -> Result<FrameKind, String> {
    let mut cursor = Cursor::new(bytes);
    let root = rmpv::decode::read_value(&mut cursor)
        .map_err(|e| format!("failed to decode msgpack frame: {e}"))?;

    let arr = root
        .as_array()
        .ok_or_else(|| "msgpack-rpc frame is not an array".to_string())?;
    if arr.is_empty() {
        return Err("msgpack-rpc frame array is empty".to_string());
    }

    let msg_type = value_to_u64(&arr[0])
        .ok_or_else(|| "msgpack-rpc message type is not an integer".to_string())?;

    match msg_type {
        RPC_REQUEST => {
            if arr.len() < 4 {
                return Err("rpc request missing fields".to_string());
            }
            let msgid = value_to_u64(&arr[1]).unwrap_or(0);
            let method = arr[2].as_str().unwrap_or_default().to_string();
            Ok(FrameKind::Request { msgid, method })
        }
        RPC_RESPONSE => {
            if arr.len() < 4 {
                return Err("rpc response missing fields".to_string());
            }
            let msgid = value_to_u64(&arr[1]).unwrap_or(0);
            Ok(FrameKind::Response { msgid })
        }
        RPC_NOTIFICATION => {
            if arr.len() < 3 {
                return Err("rpc notification missing fields".to_string());
            }
            let method = arr[1].as_str().unwrap_or_default();
            if method != REDRAW_METHOD {
                return Ok(FrameKind::Notification {
                    method: method.to_string(),
                });
            }

            if state.pending_resync {
                state.reset_for_resync();
            }

            let events = arr[2]
                .as_array()
                .ok_or_else(|| "redraw params is not an array".to_string())?;
            let mut flushed = false;
            for event_group in events {
                let Some(group) = event_group.as_array() else {
                    continue;
                };
                let Some(event_name) = group.first().and_then(|v| v.as_str()) else {
                    continue;
                };
                if event_name == "flush" {
                    state.flush_count += 1;
                    flushed = true;
                    continue;
                }
                for args_val in &group[1..] {
                    let Some(args) = args_val.as_array() else {
                        continue;
                    };
                    apply_redraw_event(event_name, args, state);
                }
            }
            Ok(FrameKind::Redraw { flushed })
        }
        other => Err(format!("unknown msgpack-rpc type {other}")),
    }
}

fn apply_redraw_event(name: &str, args: &[Value], state: &mut EditorState) {
    match name {
        "grid_resize" => {
            if args.len() >= 3 {
                let grid_id = value_to_u64(&args[0]).unwrap_or(1);
                let width = value_to_u64(&args[1]).unwrap_or(80) as usize;
                let height = value_to_u64(&args[2]).unwrap_or(24) as usize;
                state.resize_grid(grid_id, width, height);
            }
        }
        "grid_clear" => {
            if !args.is_empty() {
                let grid_id = value_to_u64(&args[0]).unwrap_or(1);
                if let Some(entry) = state.grids.get_mut(&grid_id) {
                    entry.grid.clear();
                }
            }
        }
        "grid_line" => {
            if args.len() >= 4 {
                let grid_id = value_to_u64(&args[0]).unwrap_or(1);
                let row = value_to_u64(&args[1]).unwrap_or(0) as usize;
                let mut col = value_to_u64(&args[2]).unwrap_or(0) as usize;
                let Some(cells) = args[3].as_array() else {
                    return;
                };
                state.ensure_grid(grid_id);
                if let Some(entry) = state.grids.get_mut(&grid_id) {
                    entry.has_received_lines = true;
                }
                let grid = &mut state.grids.get_mut(&grid_id).expect("grid ensured").grid;
                let mut current_hl = 0_u64;
                for cell_val in cells {
                    let Some(cell_arr) = cell_val.as_array() else {
                        continue;
                    };
                    if cell_arr.is_empty() {
                        continue;
                    }
                    let text = cell_arr[0].as_str().unwrap_or(" ").to_string();
                    if cell_arr.len() >= 2 {
                        if let Some(hl) = value_to_u64(&cell_arr[1]) {
                            current_hl = hl;
                        }
                    }
                    let repeat = if cell_arr.len() >= 3 {
                        value_to_u64(&cell_arr[2]).unwrap_or(1) as usize
                    } else {
                        1
                    };
                    for _ in 0..repeat {
                        grid.set_cell(row, col, text.clone(), current_hl);
                        col += 1;
                    }
                }
            }
        }
        "grid_scroll" => {
            if args.len() >= 7 {
                let grid_id = value_to_u64(&args[0]).unwrap_or(1);
                let top = value_to_u64(&args[1]).unwrap_or(0) as usize;
                let bot = value_to_u64(&args[2]).unwrap_or(0) as usize;
                let left = value_to_u64(&args[3]).unwrap_or(0) as usize;
                let right = value_to_u64(&args[4]).unwrap_or(0) as usize;
                let rows = value_to_i64(&args[5]).unwrap_or(0) as isize;
                let cols = value_to_i64(&args[6]).unwrap_or(0) as isize;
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
        }
        "grid_cursor_goto" => {
            if args.len() >= 3 {
                let grid_id = value_to_u64(&args[0]).unwrap_or(1);
                let row = value_to_u64(&args[1]).unwrap_or(0) as usize;
                let col = value_to_u64(&args[2]).unwrap_or(0) as usize;
                state.cursor_grid = grid_id;
                state.cursor_row = row;
                state.cursor_col = col;
            }
        }
        "grid_destroy" => {
            if !args.is_empty() {
                let grid_id = value_to_u64(&args[0]).unwrap_or(0);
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
        }
        "win_pos" => {
            if args.len() >= 6 {
                let grid_id = value_to_u64(&args[0]).unwrap_or(0);
                if grid_id == 0 {
                    return;
                }
                let win = value_to_handle(&args[1]);
                let start_row = value_to_u64(&args[2]).unwrap_or(0) as usize;
                let start_col = value_to_u64(&args[3]).unwrap_or(0) as usize;
                let width = value_to_u64(&args[4]).unwrap_or(0) as usize;
                let height = value_to_u64(&args[5]).unwrap_or(0) as usize;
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
        "win_float_pos" => {
            if args.len() >= 8 {
                let grid_id = value_to_u64(&args[0]).unwrap_or(0);
                if grid_id == 0 {
                    return;
                }
                let win = value_to_handle(&args[1]);
                let anchor = FloatAnchor::parse(args[2].as_str().unwrap_or("NW"));
                let anchor_grid = value_to_u64(&args[3]).unwrap_or(1);
                let anchor_row = value_to_f64(&args[4]).unwrap_or(0.0);
                let anchor_col = value_to_f64(&args[5]).unwrap_or(0.0);
                let focusable = args[6].as_bool().unwrap_or(true);
                let zindex = value_to_i64(&args[7]).unwrap_or(50);
                let compindex = args.get(8).and_then(value_to_i64).unwrap_or(0);
                let screen_row = args.get(9).and_then(value_to_f64);
                let screen_col = args.get(10).and_then(value_to_f64);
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
        "win_external_pos" => {
            if args.len() >= 2 {
                let grid_id = value_to_u64(&args[0]).unwrap_or(0);
                if grid_id > 1 {
                    let win = value_to_handle(&args[1]);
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
        }
        "win_hide" => {
            if !args.is_empty() {
                let grid_id = value_to_u64(&args[0]).unwrap_or(0);
                if grid_id > 1 {
                    if let Some(p) = state.placements.get_mut(&grid_id) {
                        p.hidden = true;
                    }
                    state.batch_scroll.remove(&grid_id);
                    state.removed_anim_grids.push(grid_id);
                }
            }
        }
        "win_close" => {
            if !args.is_empty() {
                let grid_id = value_to_u64(&args[0]).unwrap_or(0);
                if grid_id > 1 {
                    state.placements.remove(&grid_id);
                    state.pending_placements.remove(&grid_id);
                    state.batch_scroll.remove(&grid_id);
                    state.removed_anim_grids.push(grid_id);
                }
            }
        }
        "win_viewport" => {
            if args.len() >= 6 {
                let grid_id = value_to_u64(&args[0]).unwrap_or(0);
                if grid_id == 0 {
                    return;
                }
                let win = value_to_handle(&args[1]);
                let topline = value_to_u64(&args[2]).unwrap_or(0);
                let botline = value_to_u64(&args[3]).unwrap_or(0);
                let curline = value_to_u64(&args[4]).unwrap_or(0);
                let curcol = value_to_u64(&args[5]).unwrap_or(0);
                let line_count = args.get(6).and_then(value_to_u64).unwrap_or(0);
                let scroll_delta = args.get(7).and_then(value_to_i64).unwrap_or(0);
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
        "win_viewport_margins" => {
            if args.len() >= 6 {
                let grid_id = value_to_u64(&args[0]).unwrap_or(0);
                if grid_id == 0 {
                    return;
                }
                let win = value_to_handle(&args[1]);
                let top = value_to_u64(&args[2]).unwrap_or(0) as u16;
                let bottom = value_to_u64(&args[3]).unwrap_or(0) as u16;
                let left = value_to_u64(&args[4]).unwrap_or(0) as u16;
                let right = value_to_u64(&args[5]).unwrap_or(0) as u16;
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
        "msg_set_pos" => {
            if args.len() >= 4 {
                let grid_id = value_to_u64(&args[0]).unwrap_or(0);
                if grid_id <= 1 {
                    return;
                }
                let row = value_to_u64(&args[1]).unwrap_or(0) as usize;
                let scrolled = args[2].as_bool().unwrap_or(false);
                let sep_char = args[3].as_str().unwrap_or(" ").to_string();
                let zindex = args.get(4).and_then(value_to_i64).unwrap_or(200);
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
        "default_colors_set" => {
            if args.len() >= 3 {
                if let Some(fg) = value_to_rgb(&args[0]) {
                    state.default_colors.fg = fg;
                }
                if let Some(bg) = value_to_rgb(&args[1]) {
                    state.default_colors.bg = bg;
                }
                if let Some(sp) = value_to_rgb(&args[2]) {
                    state.default_colors.sp = sp;
                }
                state.hl_version = state.hl_version.wrapping_add(1);
            }
        }
        "hl_attr_define" => {
            if args.len() >= 2 {
                let id = value_to_u64(&args[0]).unwrap_or(0);
                let mut attr = HlAttr::default();
                if let Some(map) = args[1].as_map() {
                    for (k, v) in map {
                        let Some(key) = k.as_str() else {
                            continue;
                        };
                        match key {
                            "foreground" => attr.fg = value_to_rgb(v),
                            "background" => attr.bg = value_to_rgb(v),
                            "special" => attr.sp = value_to_rgb(v),
                            "reverse" => attr.reverse = v.as_bool().unwrap_or(false),
                            "bold" => attr.bold = v.as_bool().unwrap_or(false),
                            "italic" => attr.italic = v.as_bool().unwrap_or(false),
                            "underline" if v.as_bool().unwrap_or(false) => {
                                attr.underline = UnderlineStyle::Single;
                            }
                            "underdouble" if v.as_bool().unwrap_or(false) => {
                                attr.underline = UnderlineStyle::Double;
                            }
                            "undercurl" if v.as_bool().unwrap_or(false) => {
                                attr.underline = UnderlineStyle::Curl;
                            }
                            "underdotted" if v.as_bool().unwrap_or(false) => {
                                attr.underline = UnderlineStyle::Dotted;
                            }
                            "underdashed" if v.as_bool().unwrap_or(false) => {
                                attr.underline = UnderlineStyle::Dashed;
                            }
                            "strikethrough" => attr.strikethrough = v.as_bool().unwrap_or(false),
                            _ => {}
                        }
                    }
                }
                state.hl_attrs.insert(id, attr);
                state.hl_version = state.hl_version.wrapping_add(1);
            }
        }
        "mode_info_set" => {
            if args.len() >= 2 {
                state.cursor_style_enabled = args[0].as_bool().unwrap_or(true);
                if let Some(list) = args[1].as_array() {
                    let mut modes = Vec::with_capacity(list.len());
                    for item in list {
                        let mut info = ModeInfo::default();
                        if let Some(map) = item.as_map() {
                            for (k, v) in map {
                                let Some(key) = k.as_str() else {
                                    continue;
                                };
                                match key {
                                    "name" => {
                                        if let Some(s) = v.as_str() {
                                            info.name = s.to_string();
                                        }
                                    }
                                    "short_name" => {
                                        if let Some(s) = v.as_str() {
                                            info.short_name = s.to_string();
                                        }
                                    }
                                    "cursor_shape" => {
                                        info.cursor_shape = match v.as_str() {
                                            Some("vertical") => CursorShape::Vertical,
                                            Some("horizontal") => CursorShape::Horizontal,
                                            _ => CursorShape::Block,
                                        };
                                    }
                                    "cell_percentage" => {
                                        info.cell_percentage =
                                            value_to_u64(v).unwrap_or(0) as u16;
                                    }
                                    "attr_id" => {
                                        info.attr_id = value_to_u64(v).unwrap_or(0);
                                    }
                                    _ => {}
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
        }
        "mode_change" if args.len() >= 2 => {
            if let Some(mode) = args[0].as_str() {
                state.current_mode_name = mode.to_string();
            }
            if let Some(idx) = value_to_u64(&args[1]) {
                state.current_mode_idx = idx as usize;
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
