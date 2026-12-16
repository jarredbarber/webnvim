use rustybuzz::UnicodeBuffer;

use crate::atlas::{GlyphAtlas, FONT_PRIMARY};
use crate::grid::{Grid, ResolvedStyle};
use crate::primitives::is_box_or_block;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ShapedPlacement {
    pub font_id: u8,
    pub glyph_id: u16,
    pub col: usize,
    pub x_px: f32,
    pub y_offset_px: f32,
    pub fg: u32,
    pub bold: bool,
    pub italic: bool,
}

#[inline]
fn is_non_text_cell(text: &str) -> bool {
    let Some(first) = text.chars().next() else {
        return true;
    };
    first == ' ' || first == '\0' || is_box_or_block(first)
}

/// Segments `row` into contiguous attributed runs sharing `(hl_id, font_id)` and split at
/// `cursor_col`, whitespace, and box/block primitives, then shapes each run with `rustybuzz`.
#[allow(clippy::too_many_arguments)]
pub fn shape_grid_row(
    grid: &Grid,
    row: usize,
    cw: f32,
    cursor_col: Option<usize>,
    cursor_is_block: bool,
    resolve_style: impl Fn(usize, u64, bool) -> ResolvedStyle,
    atlas: &GlyphAtlas,
    scratch_buf: &mut Option<UnicodeBuffer>,
    out: &mut Vec<ShapedPlacement>,
) {
    let cols = grid.cols;
    let mut col = 0;
    let mut run_text = String::new();
    let mut byte_to_col: Vec<(usize, usize)> = Vec::new();

    while col < cols {
        let Some(cell) = grid.cell(row, col) else {
            col += 1;
            continue;
        };

        if cell.text.is_empty() || is_non_text_cell(&cell.text) {
            col += 1;
            continue;
        }

        let run_hl_id = cell.hl_id;
        let run_font_id = atlas.resolve_font(&cell.text);
        let starts_at_cursor = cursor_col == Some(col);
        let style = resolve_style(col, run_hl_id, starts_at_cursor && cursor_is_block);

        run_text.clear();
        byte_to_col.clear();

        // Collect contiguous cells into `run_text`. Cursor cells are isolated to 1 logical cell
        // so programming ligatures never span onto or across the cursor.
        while col < cols {
            let Some(c) = grid.cell(row, col) else {
                break;
            };
            if c.text.is_empty() || is_non_text_cell(&c.text) {
                break;
            }
            let at_cursor = cursor_col == Some(col);
            if !starts_at_cursor && at_cursor {
                break;
            }
            if c.hl_id != run_hl_id {
                break;
            }
            let c_font = atlas.resolve_font(&c.text);
            if c_font != run_font_id {
                break;
            }

            byte_to_col.push((run_text.len(), col));
            run_text.push_str(&c.text);
            col += 1;

            // Consume trailing double-width continuation cell (`text == ""`) if present
            if col < cols
                && cursor_col != Some(col)
                && grid.cell(row, col).is_some_and(|next| next.text.is_empty())
            {
                col += 1;
            }

            if starts_at_cursor {
                break;
            }
        }

        if run_text.is_empty() {
            continue;
        }

        shape_run_into(
            atlas,
            run_font_id,
            &run_text,
            &byte_to_col,
            cw,
            style.fg,
            style.bold,
            style.italic,
            scratch_buf,
            out,
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn shape_run_into(
    atlas: &GlyphAtlas,
    font_id: u8,
    run_text: &str,
    byte_to_col: &[(usize, usize)],
    cw: f32,
    fg: u32,
    bold: bool,
    italic: bool,
    scratch_buf: &mut Option<UnicodeBuffer>,
    out: &mut Vec<ShapedPlacement>,
) {
    let face = atlas.face(font_id);
    let mut buf = scratch_buf.take().unwrap_or_default();
    buf.push_str(run_text);
    buf.guess_segment_properties();

    let glyph_buf = rustybuzz::shape(face, &[], buf);
    let units_per_em = face.units_per_em().max(1) as f32;
    let scale = atlas.font_scale_px(font_id) / units_per_em;

    let mut last_col: Option<usize> = None;
    let mut pen_x = 0.0_f32;

    for (info, pos) in glyph_buf
        .glyph_infos()
        .iter()
        .zip(glyph_buf.glyph_positions().iter())
    {
        let cluster = info.cluster as usize;
        let idx = byte_to_col
            .partition_point(|&(byte_off, _)| byte_off <= cluster)
            .saturating_sub(1);
        let col = byte_to_col.get(idx).map_or(0, |&(_, c)| c);

        if last_col != Some(col) {
            last_col = Some(col);
            pen_x = col as f32 * cw;
        }

        let x_offset_px = pos.x_offset as f32 * scale;
        let y_offset_px = pos.y_offset as f32 * scale;
        let x_advance_px = pos.x_advance as f32 * scale;

        let glyph_id = info.glyph_id as u16;
        // Skip empty spacer glyphs (e.g., glyph_id == 0 when primary font also missed,
        // or zero-ink ligature spacers will still be filtered at rasterization if gw == 0).
        if glyph_id != 0 || font_id != FONT_PRIMARY {
            out.push(ShapedPlacement {
                font_id,
                glyph_id,
                col,
                x_px: pen_x + x_offset_px,
                y_offset_px,
                fg,
                bold,
                italic,
            });
        }

        pen_x += x_advance_px;
    }

    *scratch_buf = Some(glyph_buf.clear());
}
