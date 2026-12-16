use std::io::Cursor;

use rmpv::Value;
use webnvim_protocol::{REDRAW_METHOD, RPC_NOTIFICATION, RPC_REQUEST, RPC_RESPONSE};

use crate::grid::{CursorShape, EditorState, HlAttr, ModeInfo, UnderlineStyle};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameKind {
    Redraw { flushed: bool },
    Response { msgid: u64 },
    Request { msgid: u64, method: String },
    Notification { method: String },
}

fn value_to_u64(v: &Value) -> Option<u64> {
    match v {
        Value::Integer(i) => i.as_u64().or_else(|| i.as_i64().filter(|&n| n >= 0).map(|n| n as u64)),
        _ => None,
    }
}

fn value_to_i64(v: &Value) -> Option<i64> {
    match v {
        Value::Integer(i) => i.as_i64().or_else(|| i.as_u64().and_then(|n| i64::try_from(n).ok())),
        _ => None,
    }
}

fn value_to_rgb(v: &Value) -> Option<u32> {
    value_to_i64(v).filter(|&n| n >= 0).map(|n| (n as u32) & 0x00FF_FFFF)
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
                if grid_id == 1 {
                    let width = value_to_u64(&args[1]).unwrap_or(80) as usize;
                    let height = value_to_u64(&args[2]).unwrap_or(24) as usize;
                    state.grid.resize(width, height);
                }
            }
        }
        "grid_clear" => {
            if !args.is_empty() && value_to_u64(&args[0]).unwrap_or(1) == 1 {
                state.grid.clear();
            }
        }
        "grid_line" => {
            if args.len() >= 4 {
                let grid_id = value_to_u64(&args[0]).unwrap_or(1);
                if grid_id != 1 {
                    return;
                }
                let row = value_to_u64(&args[1]).unwrap_or(0) as usize;
                let mut col = value_to_u64(&args[2]).unwrap_or(0) as usize;
                let Some(cells) = args[3].as_array() else {
                    return;
                };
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
                        state.grid.set_cell(row, col, text.clone(), current_hl);
                        col += 1;
                    }
                }
            }
        }
        "grid_scroll" => {
            if args.len() >= 7 {
                let grid_id = value_to_u64(&args[0]).unwrap_or(1);
                if grid_id != 1 {
                    return;
                }
                let top = value_to_u64(&args[1]).unwrap_or(0) as usize;
                let bot = value_to_u64(&args[2]).unwrap_or(0) as usize;
                let left = value_to_u64(&args[3]).unwrap_or(0) as usize;
                let right = value_to_u64(&args[4]).unwrap_or(0) as usize;
                let rows = value_to_i64(&args[5]).unwrap_or(0) as isize;
                let cols = value_to_i64(&args[6]).unwrap_or(0) as isize;
                state.grid.scroll(top, bot, left, right, rows, cols);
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
