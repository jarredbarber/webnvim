use crate::grid::UnderlineStyle;

/// Floats per procedural primitive instance:
/// `[x, y, w, h, r, g, b, a, kind, param0, param1, param2]`.
pub const PRIMITIVE_STRIDE_FLOATS: usize = 12;

pub const PRIM_SOLID: f32 = 0.0;
pub const PRIM_SHADE: f32 = 1.0;
pub const PRIM_DIAGONAL: f32 = 2.0;
pub const PRIM_ARC: f32 = 3.0;
pub const PRIM_UNDERCURL: f32 = 4.0;
pub const PRIM_UNDERDOTTED: f32 = 5.0;
pub const PRIM_UNDERDASHED: f32 = 6.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Weight {
    None = 0,
    Light = 1,
    Heavy = 2,
    Double = 3,
}

#[derive(Debug, Clone, Copy)]
pub struct PrimitiveMetrics {
    pub cw: f32,
    pub ch: f32,
    pub baseline: f32,
    pub font_size_px: f32,
}

#[inline]
pub fn is_box_or_block(ch: char) -> bool {
    ('\u{2500}'..='\u{257F}').contains(&ch) || ('\u{2580}'..='\u{259F}').contains(&ch)
}

#[inline]
fn push_prim(
    out: &mut Vec<f32>,
    rect: [f32; 4],
    color: [f32; 4],
    kind: f32,
    params: [f32; 3],
) {
    if rect[2] <= 0.0 || rect[3] <= 0.0 {
        return;
    }
    out.extend_from_slice(&[
        rect[0], rect[1], rect[2], rect[3], color[0], color[1], color[2], color[3], kind,
        params[0], params[1], params[2],
    ]);
}

#[inline]
fn push_solid(out: &mut Vec<f32>, x: f32, y: f32, w: f32, h: f32, color: [f32; 4]) {
    push_prim(out, [x, y, w, h], color, PRIM_SOLID, [0.0, 0.0, 0.0]);
}

#[inline]
fn stroke_light(font_size_px: f32) -> f32 {
    (font_size_px * 0.08).clamp(1.0, 3.0).round()
}

#[inline]
fn stroke_heavy(t_light: f32) -> f32 {
    (t_light * 2.0).max(t_light + 1.0)
}

/// Emits procedural primitives for `U+2500..=U+257F` and `U+2580..=U+259F`.
/// Returns `true` if `ch` was handled as a procedural primitive.
pub fn emit_box_or_block(
    ch: char,
    x: f32,
    y: f32,
    m: &PrimitiveMetrics,
    color: [f32; 4],
    out: &mut Vec<f32>,
) -> bool {
    let code = ch as u32;
    if (0x2500..=0x257F).contains(&code) {
        emit_box_drawing(code, x, y, m, color, out);
        return true;
    }
    if (0x2580..=0x259F).contains(&code) {
        emit_block_element(code, x, y, m.cw, m.ch, color, out);
        return true;
    }
    false
}

/// Emits procedural underline/undercurl/underdouble/underdotted/underdashed primitives.
pub fn emit_underline(
    style: UnderlineStyle,
    rect: [f32; 3], // [x, y, w]
    m: &PrimitiveMetrics,
    phase_px: f32,
    color: [f32; 4],
    out: &mut Vec<f32>,
) {
    let [x, y, w] = rect;
    if style == UnderlineStyle::None || w <= 0.0 {
        return;
    }
    let t = stroke_light(m.font_size_px);
    let ul_y = (y + m.baseline + (m.font_size_px * 0.14).max(1.5))
        .round()
        .min(y + m.ch - t);

    match style {
        UnderlineStyle::None => {}
        UnderlineStyle::Single => {
            push_solid(out, x, ul_y, w, t, color);
        }
        UnderlineStyle::Double => {
            let gap = (t * 1.5).round().max(1.0);
            let top_y = (ul_y - gap).max(y);
            let bot_y = (top_y + t + gap).min(y + m.ch - t);
            push_solid(out, x, top_y, w, t, color);
            push_solid(out, x, bot_y, w, t, color);
        }
        UnderlineStyle::Curl => {
            let curl_h = (m.ch * 0.22).clamp(3.0, 7.0).round();
            let curl_y = (y + m.baseline + 1.0).round().min(y + m.ch - curl_h);
            push_prim(
                out,
                [x, curl_y, w, curl_h],
                color,
                PRIM_UNDERCURL,
                [m.cw.max(4.0), t, phase_px],
            );
        }
        UnderlineStyle::Dotted => {
            let dot_h = (t * 1.5).max(2.0).round();
            let dot_y = ul_y.min(y + m.ch - dot_h);
            let pitch = (m.cw / 3.0).max(3.0);
            push_prim(
                out,
                [x, dot_y, w, dot_h],
                color,
                PRIM_UNDERDOTTED,
                [pitch, (t * 0.65).max(0.8), phase_px],
            );
        }
        UnderlineStyle::Dashed => {
            let pitch = (m.cw * 0.5).max(4.0);
            push_prim(
                out,
                [x, ul_y, w, t],
                color,
                PRIM_UNDERDASHED,
                [pitch, 0.6, phase_px],
            );
        }
    }
}

/// Emits a procedural strikethrough line primitive.
pub fn emit_strikethrough(
    rect: [f32; 3], // [x, y, w]
    m: &PrimitiveMetrics,
    color: [f32; 4],
    out: &mut Vec<f32>,
) {
    let [x, y, w] = rect;
    if w <= 0.0 {
        return;
    }
    let t = stroke_light(m.font_size_px);
    let strike_y = (y + m.baseline - m.font_size_px * 0.28)
        .round()
        .clamp(y, y + m.ch - t);
    push_solid(out, x, strike_y, w, t, color);
}

fn emit_box_drawing(
    code: u32,
    x: f32,
    y: f32,
    m: &PrimitiveMetrics,
    color: [f32; 4],
    out: &mut Vec<f32>,
) {
    let cw = m.cw;
    let ch_px = m.ch;
    let t_light = stroke_light(m.font_size_px);
    let t_heavy = stroke_heavy(t_light);

    // Special dashed box-drawing segments (2, 3, or 4 dashes)
    match code {
        0x2504..=0x250B | 0x254C..=0x254F => {
            let is_vert = matches!(code, 0x2506 | 0x2507 | 0x250A | 0x250B | 0x254E | 0x254F);
            let is_heavy = (code & 1) == 1;
            let count = match code {
                0x254C..=0x254F => 2,
                0x2504..=0x2507 => 3,
                _ => 4,
            };
            let t = if is_heavy { t_heavy } else { t_light };
            if is_vert {
                let vx = (x + cw * 0.5 - t * 0.5).round();
                let step = ch_px / count as f32;
                let dash_h = (step * 0.6).max(1.0);
                for i in 0..count {
                    let dy = y + i as f32 * step + (step - dash_h) * 0.5;
                    push_solid(out, vx, dy, t, dash_h, color);
                }
            } else {
                let hy = (y + ch_px * 0.5 - t * 0.5).round();
                let step = cw / count as f32;
                let dash_w = (step * 0.6).max(1.0);
                for i in 0..count {
                    let dx = x + i as f32 * step + (step - dash_w) * 0.5;
                    push_solid(out, dx, hy, dash_w, t, color);
                }
            }
            return;
        }
        // Rounded corners ╭ ╮ ╯ ╰
        0x256D..=0x2570 => {
            let corner = (code - 0x256D) as f32;
            push_prim(
                out,
                [x, y, cw, ch_px],
                color,
                PRIM_ARC,
                [corner, t_light, 0.0],
            );
            return;
        }
        // Diagonals ╱ ╲ ╳
        0x2571..=0x2573 => {
            if code == 0x2571 || code == 0x2573 {
                push_prim(
                    out,
                    [x, y, cw, ch_px],
                    color,
                    PRIM_DIAGONAL,
                    [0.0, t_light, 0.0],
                );
            }
            if code == 0x2572 || code == 0x2573 {
                push_prim(
                    out,
                    [x, y, cw, ch_px],
                    color,
                    PRIM_DIAGONAL,
                    [1.0, t_light, 0.0],
                );
            }
            return;
        }
        _ => {}
    }

    let (l, r, u, d) = box_arms(code);
    emit_box_arms(x, y, cw, ch_px, t_light, t_heavy, l, r, u, d, color, out);
}

#[allow(clippy::too_many_arguments)]
fn emit_box_arms(
    x: f32,
    y: f32,
    cw: f32,
    ch_px: f32,
    t_light: f32,
    t_heavy: f32,
    l: Weight,
    r: Weight,
    u: Weight,
    d: Weight,
    color: [f32; 4],
    out: &mut Vec<f32>,
) {
    use Weight::*;

    let cx = x + cw * 0.5;
    let cy = y + ch_px * 0.5;
    let gap = (t_light * 1.5).round().max(1.0);

    // Light/heavy center-aligned stroke coordinates
    let vx_l = (cx - t_light * 0.5).round();
    let vx_h = (cx - t_heavy * 0.5).round();
    let hy_l = (cy - t_light * 0.5).round();
    let hy_h = (cy - t_heavy * 0.5).round();

    // Double-line track coordinates (vx0 < vx1, hy0 < hy1)
    let vx0 = (cx - gap * 0.5 - t_light).round();
    let vx1 = vx0 + t_light + gap;
    let hy0 = (cy - gap * 0.5 - t_light).round();
    let hy1 = hy0 + t_light + gap;

    let arm_thick = |w: Weight| match w {
        Heavy => t_heavy,
        Light | Double => t_light,
        None => 0.0,
    };

    // Maximum vertical/horizontal extent across the center junction so mixed-weight
    // corners join flush with no notch.
    let v_span_left = match (u, d) {
        (Double, _) | (_, Double) => vx0,
        (Heavy, _) | (_, Heavy) => vx_h,
        _ => vx_l,
    };
    let v_span_right = match (u, d) {
        (Double, _) | (_, Double) => vx1 + t_light,
        (Heavy, _) | (_, Heavy) => vx_h + t_heavy,
        _ => vx_l + t_light,
    };
    let h_span_top = match (l, r) {
        (Double, _) | (_, Double) => hy0,
        (Heavy, _) | (_, Heavy) => hy_h,
        _ => hy_l,
    };
    let h_span_bot = match (l, r) {
        (Double, _) | (_, Double) => hy1 + t_light,
        (Heavy, _) | (_, Heavy) => hy_h + t_heavy,
        _ => hy_l + t_light,
    };

    // Left arm
    match l {
        None => {}
        Light | Heavy => {
            let t = arm_thick(l);
            let hy = if l == Heavy { hy_h } else { hy_l };
            let end_x = if u != None || d != None {
                v_span_right
            } else {
                cx
            };
            push_solid(out, x, hy, end_x - x, t, color);
        }
        Double => {
            let top_end = if u == Double {
                vx0 + t_light
            } else if d == Double {
                vx1 + t_light
            } else if u != None || d != None {
                v_span_right
            } else {
                cx
            };
            let bot_end = if d == Double {
                vx0 + t_light
            } else if u == Double {
                vx1 + t_light
            } else if u != None || d != None {
                v_span_right
            } else {
                cx
            };
            push_solid(out, x, hy0, top_end - x, t_light, color);
            push_solid(out, x, hy1, bot_end - x, t_light, color);
        }
    }

    // Right arm
    match r {
        None => {}
        Light | Heavy => {
            let t = arm_thick(r);
            let hy = if r == Heavy { hy_h } else { hy_l };
            let start_x = if u != None || d != None {
                v_span_left
            } else {
                cx
            };
            push_solid(out, start_x, hy, (x + cw) - start_x, t, color);
        }
        Double => {
            let top_start = if u == Double {
                vx1
            } else if d == Double {
                vx0
            } else if u != None || d != None {
                v_span_left
            } else {
                cx
            };
            let bot_start = if d == Double {
                vx1
            } else if u == Double {
                vx0
            } else if u != None || d != None {
                v_span_left
            } else {
                cx
            };
            push_solid(out, top_start, hy0, (x + cw) - top_start, t_light, color);
            push_solid(out, bot_start, hy1, (x + cw) - bot_start, t_light, color);
        }
    }

    // Up arm
    match u {
        None => {}
        Light | Heavy => {
            let t = arm_thick(u);
            let vx = if u == Heavy { vx_h } else { vx_l };
            let end_y = if l != None || r != None {
                h_span_bot
            } else {
                cy
            };
            push_solid(out, vx, y, t, end_y - y, color);
        }
        Double => {
            let left_end = if l == Double {
                hy0 + t_light
            } else if r == Double {
                hy1 + t_light
            } else if l != None || r != None {
                h_span_bot
            } else {
                cy
            };
            let right_end = if r == Double {
                hy0 + t_light
            } else if l == Double {
                hy1 + t_light
            } else if l != None || r != None {
                h_span_bot
            } else {
                cy
            };
            push_solid(out, vx0, y, t_light, left_end - y, color);
            push_solid(out, vx1, y, t_light, right_end - y, color);
        }
    }

    // Down arm
    match d {
        None => {}
        Light | Heavy => {
            let t = arm_thick(d);
            let vx = if d == Heavy { vx_h } else { vx_l };
            let start_y = if l != None || r != None {
                h_span_top
            } else {
                cy
            };
            push_solid(out, vx, start_y, t, (y + ch_px) - start_y, color);
        }
        Double => {
            let left_start = if l == Double {
                hy1
            } else if r == Double {
                hy0
            } else if l != None || r != None {
                h_span_top
            } else {
                cy
            };
            let right_start = if r == Double {
                hy1
            } else if l == Double {
                hy0
            } else if l != None || r != None {
                h_span_top
            } else {
                cy
            };
            push_solid(out, vx0, left_start, t_light, (y + ch_px) - left_start, color);
            push_solid(out, vx1, right_start, t_light, (y + ch_px) - right_start, color);
        }
    }
}

/// Maps `U+2500..=U+257F` (excluding dashed/arc/diagonal codes handled separately) to
/// `(left, right, up, down)` weights.
fn box_arms(code: u32) -> (Weight, Weight, Weight, Weight) {
    use Weight::*;
    const W12: [Weight; 2] = [Light, Heavy];

    match code {
        0x2500 => (Light, Light, None, None),
        0x2501 => (Heavy, Heavy, None, None),
        0x2502 => (None, None, Light, Light),
        0x2503 => (None, None, Heavy, Heavy),
        0x250C..=0x250F => {
            let i = (code - 0x250C) as usize;
            (None, W12[i & 1], None, W12[(i >> 1) & 1])
        }
        0x2510..=0x2513 => {
            let i = (code - 0x2510) as usize;
            (W12[i & 1], None, None, W12[(i >> 1) & 1])
        }
        0x2514..=0x2517 => {
            let i = (code - 0x2514) as usize;
            (None, W12[i & 1], W12[(i >> 1) & 1], None)
        }
        0x2518..=0x251B => {
            let i = (code - 0x2518) as usize;
            (W12[i & 1], None, W12[(i >> 1) & 1], None)
        }
        0x251C..=0x2523 => {
            let (u, d, r) = tee_ud_weights((code - 0x251C) as usize);
            (None, r, u, d)
        }
        0x2524..=0x252B => {
            let (u, d, l) = tee_ud_weights((code - 0x2524) as usize);
            (l, None, u, d)
        }
        0x252C..=0x2533 => {
            let (l, r, d) = tee_lr_weights((code - 0x252C) as usize);
            (l, r, None, d)
        }
        0x2534..=0x253B => {
            let (l, r, u) = tee_lr_weights((code - 0x2534) as usize);
            (l, r, u, None)
        }
        0x253C..=0x254B => cross_weights((code - 0x253C) as usize),
        0x2550 => (Double, Double, None, None),
        0x2551 => (None, None, Double, Double),
        0x2552 => (None, Double, None, Light),
        0x2553 => (None, Light, None, Double),
        0x2554 => (None, Double, None, Double),
        0x2555 => (Double, None, None, Light),
        0x2556 => (Light, None, None, Double),
        0x2557 => (Double, None, None, Double),
        0x2558 => (None, Double, Light, None),
        0x2559 => (None, Light, Double, None),
        0x255A => (None, Double, Double, None),
        0x255B => (Double, None, Light, None),
        0x255C => (Light, None, Double, None),
        0x255D => (Double, None, Double, None),
        0x255E => (None, Double, Light, Light),
        0x255F => (None, Light, Double, Double),
        0x2560 => (None, Double, Double, Double),
        0x2561 => (Double, None, Light, Light),
        0x2562 => (Light, None, Double, Double),
        0x2563 => (Double, None, Double, Double),
        0x2564 => (Double, Double, None, Light),
        0x2565 => (Light, Light, None, Double),
        0x2566 => (Double, Double, None, Double),
        0x2567 => (Double, Double, Light, None),
        0x2568 => (Light, Light, Double, None),
        0x2569 => (Double, Double, Double, None),
        0x256A => (Double, Double, Light, Light),
        0x256B => (Light, Light, Double, Double),
        0x256C => (Double, Double, Double, Double),
        0x2574 => (Light, None, None, None),
        0x2575 => (None, None, Light, None),
        0x2576 => (None, Light, None, None),
        0x2577 => (None, None, None, Light),
        0x2578 => (Heavy, None, None, None),
        0x2579 => (None, None, Heavy, None),
        0x257A => (None, Heavy, None, None),
        0x257B => (None, None, None, Heavy),
        0x257C => (Light, Heavy, None, None),
        0x257D => (None, None, Light, Heavy),
        0x257E => (Heavy, Light, None, None),
        0x257F => (None, None, Heavy, Light),
        _ => (None, None, None, None),
    }
}

fn tee_ud_weights(idx: usize) -> (Weight, Weight, Weight) {
    use Weight::*;
    const TABLE: [(Weight, Weight, Weight); 8] = [
        (Light, Light, Light),
        (Light, Light, Heavy),
        (Heavy, Light, Light),
        (Light, Heavy, Light),
        (Heavy, Heavy, Light),
        (Heavy, Light, Heavy),
        (Light, Heavy, Heavy),
        (Heavy, Heavy, Heavy),
    ];
    TABLE[idx & 7]
}

fn tee_lr_weights(idx: usize) -> (Weight, Weight, Weight) {
    use Weight::*;
    const TABLE: [(Weight, Weight, Weight); 8] = [
        (Light, Light, Light),
        (Heavy, Light, Light),
        (Light, Heavy, Light),
        (Heavy, Heavy, Light),
        (Light, Light, Heavy),
        (Heavy, Light, Heavy),
        (Light, Heavy, Heavy),
        (Heavy, Heavy, Heavy),
    ];
    TABLE[idx & 7]
}

fn cross_weights(idx: usize) -> (Weight, Weight, Weight, Weight) {
    use Weight::*;
    const TABLE: [(Weight, Weight, Weight, Weight); 16] = [
        (Light, Light, Light, Light),
        (Heavy, Light, Light, Light),
        (Light, Heavy, Light, Light),
        (Heavy, Heavy, Light, Light),
        (Light, Light, Heavy, Light),
        (Light, Light, Light, Heavy),
        (Light, Light, Heavy, Heavy),
        (Heavy, Light, Heavy, Light),
        (Light, Heavy, Heavy, Light),
        (Heavy, Light, Light, Heavy),
        (Light, Heavy, Light, Heavy),
        (Heavy, Heavy, Heavy, Light),
        (Heavy, Heavy, Light, Heavy),
        (Heavy, Light, Heavy, Heavy),
        (Light, Heavy, Heavy, Heavy),
        (Heavy, Heavy, Heavy, Heavy),
    ];
    TABLE[idx & 15]
}

fn emit_block_element(
    code: u32,
    x: f32,
    y: f32,
    cw: f32,
    ch_px: f32,
    color: [f32; 4],
    out: &mut Vec<f32>,
) {
    match code {
        // ▀ Upper half
        0x2580 => push_solid(out, x, y, cw, (ch_px * 0.5).round(), color),
        // ▁..█ Lower 1/8 .. 8/8
        0x2581..=0x2588 => {
            let frac = (code - 0x2580) as f32 / 8.0;
            let h = (ch_px * frac).round().max(1.0);
            push_solid(out, x, y + ch_px - h, cw, h, color);
        }
        // ▉..▏ Left 7/8 .. 1/8
        0x2589..=0x258F => {
            let frac = (0x2590 - code) as f32 / 8.0;
            let w = (cw * frac).round().max(1.0);
            push_solid(out, x, y, w, ch_px, color);
        }
        // ▐ Right half
        0x2590 => {
            let left_w = (cw * 0.5).round();
            push_solid(out, x + left_w, y, cw - left_w, ch_px, color);
        }
        // ░▒▓ Shade blocks (25%, 50%, 75%)
        0x2591..=0x2593 => {
            let density = (code - 0x2590) as f32 * 0.25;
            push_prim(out, [x, y, cw, ch_px], color, PRIM_SHADE, [density, 0.0, 0.0]);
        }
        // ▔ Upper 1/8
        0x2594 => {
            let h = (ch_px / 8.0).round().max(1.0);
            push_solid(out, x, y, cw, h, color);
        }
        // ▕ Right 1/8
        0x2595 => {
            let w = (cw / 8.0).round().max(1.0);
            push_solid(out, x + cw - w, y, w, ch_px, color);
        }
        // ▖..▟ Quadrants (bitmask: TL=1, TR=2, BL=4, BR=8)
        0x2596..=0x259F => {
            const MASK: [u8; 10] = [
                0b0100, // ▖ BL
                0b1000, // ▗ BR
                0b0001, // ▘ TL
                0b1101, // ▙ TL+BL+BR
                0b1001, // ▚ TL+BR
                0b0111, // ▛ TL+TR+BL
                0b1011, // ▜ TL+TR+BR
                0b0010, // ▝ TR
                0b0110, // ▞ TR+BL
                0b1110, // ▟ TR+BL+BR
            ];
            let m = MASK[(code - 0x2596) as usize];
            let hw = (cw * 0.5).round();
            let hh = (ch_px * 0.5).round();
            let rw = cw - hw;
            let bh = ch_px - hh;
            if (m & 0b0001) != 0 {
                push_solid(out, x, y, hw, hh, color);
            }
            if (m & 0b0010) != 0 {
                push_solid(out, x + hw, y, rw, hh, color);
            }
            if (m & 0b0100) != 0 {
                push_solid(out, x, y + hh, hw, bh, color);
            }
            if (m & 0b1000) != 0 {
                push_solid(out, x + hw, y + hh, rw, bh, color);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emits_valid_primitives_for_all_box_drawing_and_block_elements() {
        let color = [1.0, 1.0, 1.0, 1.0];
        let m = PrimitiveMetrics {
            cw: 9.0,
            ch: 24.0,
            baseline: 17.0,
            font_size_px: 14.0,
        };
        for code in 0x2500_u32..=0x259F_u32 {
            let ch = char::from_u32(code).unwrap();
            assert!(is_box_or_block(ch));
            let mut out = Vec::new();
            let handled = emit_box_or_block(ch, 0.0, 0.0, &m, color, &mut out);
            assert!(handled, "code U+{code:04X} not handled");
            assert!(
                !out.is_empty() && out.len() % PRIMITIVE_STRIDE_FLOATS == 0,
                "code U+{code:04X} produced invalid buffer len {}",
                out.len()
            );
        }
        assert!(!is_box_or_block('A'));
    }
}
