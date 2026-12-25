use rustybuzz::UnicodeBuffer;

use crate::atlas::{GlyphAtlas, FONT_FALLBACK, FONT_PRIMARY};
use crate::grid::{Cell, ResolvedStyle};
use crate::placeholder::PLACEHOLDER;
use crate::primitives::is_box_or_block;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ShapedPlacement {
    pub font_id: u8,
    pub glyph_id: u32,
    pub col: usize,
    pub x_px: f32,
    pub y_offset_px: f32,
    pub fg: u32,
    pub bold: bool,
    pub italic: bool,
}

#[inline]
pub(crate) fn is_non_text_cell(text: &str) -> bool {
    let Some(first) = text.chars().next() else {
        return true;
    };
    first == ' ' || first == '\0' || first == PLACEHOLDER || is_box_or_block(first)
}

#[cold]
#[inline(never)]
fn emit_fallback_placement(
    atlas: &mut GlyphAtlas,
    text: &str,
    span_cols: u8,
    col: usize,
    cw: f32,
    style: ResolvedStyle,
    out: &mut Vec<ShapedPlacement>,
) {
    let glyph_id = atlas.intern_fallback(text, span_cols);
    out.push(ShapedPlacement {
        font_id: FONT_FALLBACK,
        glyph_id,
        col,
        x_px: col as f32 * cw,
        y_offset_px: 0.0,
        fg: style.fg,
        bold: style.bold,
        italic: style.italic,
    });
}

/// Segments a slice of `Cell`s into contiguous attributed runs sharing `(hl_id, font_id)` and
/// split at `cursor_col`, whitespace, and box/block primitives, then shapes each run with `rustybuzz`
/// or interns browser fallback clusters (`FONT_FALLBACK`).
#[allow(clippy::too_many_arguments)]
pub fn shape_row_cells(
    cells: &[Cell],
    cw: f32,
    cursor_col: Option<usize>,
    cursor_is_block: bool,
    resolve_style: impl Fn(usize, u64, bool) -> ResolvedStyle,
    atlas: &mut GlyphAtlas,
    scratch_buf: &mut Option<UnicodeBuffer>,
    run_text: &mut String,
    byte_to_col: &mut Vec<(usize, usize)>,
    out: &mut Vec<ShapedPlacement>,
) {
    let cols = cells.len();
    let mut col = 0;

    while col < cols {
        let cell = &cells[col];

        if cell.text.is_empty() || is_non_text_cell(&cell.text) {
            col += 1;
            continue;
        }

        let run_hl_id = cell.hl_id;
        let run_font_id = atlas.resolve_font(&cell.text);
        let starts_at_cursor = cursor_col == Some(col);
        let style = resolve_style(col, run_hl_id, starts_at_cursor && cursor_is_block);

        if run_font_id == FONT_FALLBACK {
            let has_continuation = col + 1 < cols
                && cells.get(col + 1).is_some_and(|next| next.text.is_empty());
            let span_cols = if has_continuation { 2 } else { 1 };
            emit_fallback_placement(atlas, &cell.text, span_cols, col, cw, style, out);
            col += 1;
            if has_continuation {
                col += 1;
            }
            continue;
        }

        run_text.clear();
        byte_to_col.clear();

        // Collect contiguous cells into `run_text`. Cursor cells are isolated to 1 logical cell
        // so programming ligatures never span onto or across the cursor.
        while col < cols {
            let c = &cells[col];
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
                && cells.get(col).is_some_and(|next| next.text.is_empty())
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
            run_text,
            byte_to_col,
            cw,
            style.fg,
            style.bold,
            style.italic,
            scratch_buf,
            out,
        );
    }
}

#[inline]
pub(crate) fn is_ligature_candidate_byte(b: u8) -> bool {
    matches!(
        b,
        b'-' | b'='
            | b'>'
            | b'<'
            | b'!'
            | b':'
            | b'/'
            | b'*'
            | b'+'
            | b'~'
            | b'&'
            | b'|'
            | b'?'
            | b'#'
            | b'$'
            | b'@'
            | b'^'
            | b'%'
            | b'\\'
    )
}

#[inline]
fn can_use_ascii_fast_path(font_id: u8, run_text: &str, byte_to_col: &[(usize, usize)]) -> bool {
    if font_id != FONT_PRIMARY {
        return false;
    }
    let bytes = run_text.as_bytes();
    if bytes.is_empty() || byte_to_col.len() != bytes.len() {
        return false;
    }
    if bytes.len() == 1 {
        return (0x21..=0x7E).contains(&bytes[0]);
    }
    bytes
        .iter()
        .all(|&b| (0x21..=0x7E).contains(&b) && !is_ligature_candidate_byte(b))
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
    if can_use_ascii_fast_path(font_id, run_text, byte_to_col) {
        for (&b, &(_, col)) in run_text.as_bytes().iter().zip(byte_to_col.iter()) {
            let glyph_id = atlas.ascii_glyph_ids[b as usize];
            if glyph_id != 0 {
                out.push(ShapedPlacement {
                    font_id: FONT_PRIMARY,
                    glyph_id: glyph_id as u32,
                    col,
                    x_px: col as f32 * cw,
                    y_offset_px: 0.0,
                    fg,
                    bold,
                    italic,
                });
            }
        }
        return;
    }

    shape_run_rustybuzz(
        atlas,
        font_id,
        run_text,
        byte_to_col,
        cw,
        fg,
        bold,
        italic,
        scratch_buf,
        out,
    );
}

#[allow(clippy::too_many_arguments)]
fn shape_run_rustybuzz(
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
    let Some(face) = atlas.face(font_id) else {
        return;
    };
    let mut buf = scratch_buf.take().unwrap_or_default();
    buf.push_str(run_text);
    buf.guess_segment_properties();

    let glyph_buf = rustybuzz::shape(&face, &[], buf);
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

        let glyph_id = info.glyph_id;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::atlas::FONT_NERD_SYMBOLS;
    use crate::grid::Grid;

    fn assert_placements_match_rustybuzz(atlas: &mut GlyphAtlas, text: &str, cw: f32) {
        let mut grid = Grid::new(text.chars().count().max(1), 1);
        for (col, ch) in text.chars().enumerate() {
            grid.set_cell(0, col, ch.to_string(), 0);
        }
        let resolve = |_col: usize, _hl: u64, _cur: bool| ResolvedStyle {
            fg: 0xFFFFFF,
            bg: 0x000000,
            sp: 0xFFFFFF,
            blend: 0,
            bold: false,
            italic: false,
            underline: crate::grid::UnderlineStyle::None,
            strikethrough: false,
        };
        let mut fast_out = Vec::new();
        let mut scratch = None;
        let mut run_text = String::new();
        let mut byte_to_col = Vec::new();
        shape_row_cells(
            grid.row_cells(0),
            cw,
            None,
            false,
            resolve,
            atlas,
            &mut scratch,
            &mut run_text,
            &mut byte_to_col,
            &mut fast_out,
        );

        let mut rb_out = Vec::new();
        let mut col = 0;
        for part in text.split(' ') {
            if !part.is_empty() {
                let mut byte_to_col = Vec::new();
                for (off, _) in part.char_indices() {
                    byte_to_col.push((off, col));
                    col += 1;
                }
                shape_run_rustybuzz(
                    atlas,
                    FONT_PRIMARY,
                    part,
                    &byte_to_col,
                    cw,
                    0xFFFFFF,
                    false,
                    false,
                    &mut scratch,
                    &mut rb_out,
                );
            }
            col += 1;
        }
        assert_eq!(fast_out, rb_out, "mismatch for text: {text:?}");
    }

    #[test]
    fn ascii_fast_path_matches_rustybuzz_for_single_chars_and_non_ligature_runs() {
        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        let cw = atlas.cell_width;

        // Every single printable ASCII character (len == 1) matches rustybuzz
        for b in 0x21_u8..=0x7E_u8 {
            let s = String::from(b as char);
            assert_eq!(atlas.resolve_font(&s), FONT_PRIMARY);
            assert_placements_match_rustybuzz(&mut atlas, &s, cw);
        }

        // Multi-character non-ligature ASCII runs match rustybuzz identically
        assert_placements_match_rustybuzz(
            &mut atlas,
            "ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz 0123456789 _()[]{}\"';.,",
            cw,
        );
    }

    #[test]
    fn ascii_fast_path_preserves_ligatures_and_nerd_font_fallback() {
        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        assert!(!atlas.load_nerd_font(crate::atlas::TEST_NERD_FONT_BYTES));
        let cw = atlas.cell_width;

        // Ligature runs still route through rustybuzz::shape() and produce ligature glyphs
        let mut grid = Grid::new(10, 1);
        for (col, ch) in "-> !== ==>".chars().enumerate() {
            grid.set_cell(0, col, ch.to_string(), 0);
        }
        let mut scratch = None;
        let mut run_text = String::new();
        let mut byte_to_col = Vec::new();
        let mut out = Vec::new();
        shape_row_cells(
            grid.row_cells(0),
            cw,
            None,
            false,
            |_, _, _| ResolvedStyle {
                fg: 0xFFFFFF,
                bg: 0x000000,
                sp: 0xFFFFFF,
                blend: 0,
                bold: false,
                italic: false,
                underline: crate::grid::UnderlineStyle::None,
                strikethrough: false,
            },
            &mut atlas,
            &mut scratch,
            &mut run_text,
            &mut byte_to_col,
            &mut out,
        );
        let unshaped_hyphen = atlas.ascii_glyph_ids[b'-' as usize] as u32;
        let unshaped_gt = atlas.ascii_glyph_ids[b'>' as usize] as u32;
        assert!(
            out.iter()
                .any(|p| p.glyph_id != unshaped_hyphen && p.glyph_id != unshaped_gt),
            "expected ligature glyph in {out:?}"
        );

        // Nerd Font icon resolves to FONT_NERD_SYMBOLS and shapes cleanly
        assert_eq!(atlas.resolve_font("\u{f121}"), FONT_NERD_SYMBOLS);
        let mut nerd_grid = Grid::new(2, 1);
        nerd_grid.set_cell(0, 0, "\u{f121}", 0);
        out.clear();
        shape_row_cells(
            nerd_grid.row_cells(0),
            cw,
            None,
            false,
            |_, _, _| ResolvedStyle {
                fg: 0xFFFFFF,
                bg: 0x000000,
                sp: 0xFFFFFF,
                blend: 0,
                bold: false,
                italic: false,
                underline: crate::grid::UnderlineStyle::None,
                strikethrough: false,
            },
            &mut atlas,
            &mut scratch,
            &mut run_text,
            &mut byte_to_col,
            &mut out,
        );
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].font_id, FONT_NERD_SYMBOLS);
    }

    #[test]
    fn shapes_cjk_double_width_emoji_combining_and_unmapped_as_fallback_placements() {
        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        let cw = atlas.cell_width;

        // Row: [漢][""][👋🏽][""][x\u{20DD}][\u{10FFFD}][A]
        let mut grid = Grid::new(7, 1);
        grid.set_cell(0, 0, "漢", 0);
        grid.set_cell(0, 1, "", 0);
        grid.set_cell(0, 2, "👋🏽", 0);
        grid.set_cell(0, 3, "", 0);
        grid.set_cell(0, 4, "x\u{20DD}", 0);
        grid.set_cell(0, 5, "\u{10FFFD}", 0);
        grid.set_cell(0, 6, "A", 0);

        let mut scratch = None;
        let mut run_text = String::new();
        let mut byte_to_col = Vec::new();
        let mut out = Vec::new();
        shape_row_cells(
            grid.row_cells(0),
            cw,
            None,
            false,
            |_, _, _| ResolvedStyle {
                fg: 0xFFFFFF,
                bg: 0x000000,
                sp: 0xFFFFFF,
                blend: 0,
                bold: false,
                italic: false,
                underline: crate::grid::UnderlineStyle::None,
                strikethrough: false,
            },
            &mut atlas,
            &mut scratch,
            &mut run_text,
            &mut byte_to_col,
            &mut out,
        );

        assert_eq!(out.len(), 5, "expected 5 placements, got {out:?}");
        // Col 0: CJK double-width
        assert_eq!(out[0].font_id, FONT_FALLBACK);
        assert_eq!(out[0].col, 0);
        assert_eq!(atlas.fallback_span_cols(out[0].glyph_id), Some(2));
        // Col 2: Emoji double-width
        assert_eq!(out[1].font_id, FONT_FALLBACK);
        assert_eq!(out[1].col, 2);
        assert_eq!(atlas.fallback_span_cols(out[1].glyph_id), Some(2));
        // Col 4: Combining cluster single-width
        assert_eq!(out[2].font_id, FONT_FALLBACK);
        assert_eq!(out[2].col, 4);
        assert_eq!(atlas.fallback_span_cols(out[2].glyph_id), Some(1));
        // Col 5: Unmapped codepoint single-width
        assert_eq!(out[3].font_id, FONT_FALLBACK);
        assert_eq!(out[3].col, 5);
        assert_eq!(atlas.fallback_span_cols(out[3].glyph_id), Some(1));
        // Col 6: ASCII 'A' in primary font at col 6
        assert_eq!(out[4].font_id, FONT_PRIMARY);
        assert_eq!(out[4].col, 6);
        assert!((out[4].x_px - 6.0 * cw).abs() < 1e-4);
    }

    #[test]
    fn combining_marks_on_primary_base_either_position_cleanly_or_fallback() {
        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        let cw = atlas.cell_width;
        let mut grid = Grid::new(6, 1);
        grid.set_cell(0, 0, "e\u{0301}", 0);
        grid.set_cell(0, 1, "a\u{0308}\u{0323}", 0);
        grid.set_cell(0, 2, "Z\u{0335}", 0);
        grid.set_cell(0, 3, "x\u{20DD}", 0);

        let mut scratch = None;
        let mut run_text = String::new();
        let mut byte_to_col = Vec::new();
        let mut out = Vec::new();
        shape_row_cells(
            grid.row_cells(0),
            cw,
            None,
            false,
            |_, _, _| ResolvedStyle {
                fg: 0xFFFFFF,
                bg: 0x000000,
                sp: 0xFFFFFF,
                blend: 0,
                bold: false,
                italic: false,
                underline: crate::grid::UnderlineStyle::None,
                strikethrough: false,
            },
            &mut atlas,
            &mut scratch,
            &mut run_text,
            &mut byte_to_col,
            &mut out,
        );
        // Every cluster must emit at least one visible placement and stay within its cell column
        for col in 0..4 {
            let cell_placements: Vec<_> = out.iter().filter(|p| p.col == col).collect();
            assert!(!cell_placements.is_empty(), "missing placement at col {col}");
            for p in cell_placements {
                assert_ne!(p.glyph_id, 0, "glyph_id == 0 leaked at col {col}: {p:?}");
                assert!(
                    p.x_px >= (col as f32 - 0.5) * cw && p.x_px <= (col as f32 + 1.5) * cw,
                    "out-of-cell placement at col {col}: {p:?} (cw={cw})"
                );
            }
        }
    }
}
