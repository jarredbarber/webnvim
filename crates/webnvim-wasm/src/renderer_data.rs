use crate::atlas::GlyphAtlas;
use crate::grid::{CursorShape, EditorState};

/// Floats per background or overlay quad: `[x, y, w, h, r, g, b, a]`.
pub const QUAD_STRIDE_FLOATS: usize = 8;

/// Floats per glyph instance: `[x, y, w, h, u0, v0, u1, v1, r, g, b, a]`.
pub const GLYPH_STRIDE_FLOATS: usize = 12;

#[inline]
pub fn rgb_to_rgba_f32(rgb: u32) -> [f32; 4] {
    let r = ((rgb >> 16) & 0xFF) as f32 / 255.0;
    let g = ((rgb >> 8) & 0xFF) as f32 / 255.0;
    let b = (rgb & 0xFF) as f32 / 255.0;
    [r, g, b, 1.0]
}

#[derive(Default)]
pub struct InstanceBuffers {
    pub bg_instances: Vec<f32>,
    pub glyph_instances: Vec<f32>,
    pub overlay_instances: Vec<f32>,
}

impl InstanceBuffers {
    pub fn rebuild(&mut self, state: &EditorState, atlas: &mut GlyphAtlas) {
        for _attempt in 0..3 {
            let start_gen = atlas.generation;
            self.bg_instances.clear();
            self.glyph_instances.clear();
            self.overlay_instances.clear();

            if self.rebuild_pass(state, atlas, start_gen) {
                return;
            }
        }
    }

    fn rebuild_pass(&mut self, state: &EditorState, atlas: &mut GlyphAtlas, start_gen: u64) -> bool {
        let cw = atlas.cell_width;
        let ch = atlas.cell_height;
        let baseline = atlas.baseline;
        let default_bg = state.default_colors.bg;
        let default_fg = state.default_colors.fg;
        let mode = state.current_mode();
        let is_block_cursor = !state.cursor_style_enabled || mode.cursor_shape == CursorShape::Block;

        for row in 0..state.grid.rows {
            let y = row as f32 * ch;
            for col in 0..state.grid.cols {
                let Some(cell) = state.grid.cell(row, col) else {
                    continue;
                };
                let x = col as f32 * cw;
                let (mut fg, mut bg) = state.resolve_colors(cell.hl_id);

                let is_cursor = state.cursor_grid == 1
                    && row == state.cursor_row
                    && col == state.cursor_col;

                if is_cursor && is_block_cursor {
                    // Block cursor swaps/highlights the cell
                    if mode.attr_id > 0 {
                        let (cfg, cbg) = state.resolve_colors(mode.attr_id);
                        fg = cbg;
                        bg = cfg;
                    } else {
                        bg = default_fg;
                        fg = default_bg;
                    }
                }

                if bg != default_bg || (is_cursor && is_block_cursor) {
                    let c = rgb_to_rgba_f32(bg);
                    self.bg_instances
                        .extend_from_slice(&[x, y, cw, ch, c[0], c[1], c[2], c[3]]);
                }

                if let Some(first_ch) = cell.text.chars().next() {
                    if first_ch != ' ' && first_ch != '\0' {
                        let glyph = atlas.get_or_rasterize(first_ch);
                        if atlas.generation != start_gen {
                            return false;
                        }
                        if glyph.width > 0 && glyph.height > 0 {
                            let gx = x + glyph.left as f32;
                            let gy = y + baseline - glyph.top as f32;
                            let gw = glyph.width as f32;
                            let gh = glyph.height as f32;
                            let fc = rgb_to_rgba_f32(fg);
                            self.glyph_instances.extend_from_slice(&[
                                gx, gy, gw, gh, glyph.u0, glyph.v0, glyph.u1, glyph.v1, fc[0],
                                fc[1], fc[2], fc[3],
                            ]);
                        }
                    }
                }

                if is_cursor && !is_block_cursor {
                    let pct = (mode.cell_percentage.clamp(10, 100) as f32) / 100.0;
                    let cc = rgb_to_rgba_f32(default_fg);
                    match mode.cursor_shape {
                        CursorShape::Vertical => {
                            let w = (cw * pct).max(2.0);
                            self.overlay_instances
                                .extend_from_slice(&[x, y, w, ch, cc[0], cc[1], cc[2], cc[3]]);
                        }
                        CursorShape::Horizontal => {
                            let h = (ch * pct).max(2.0);
                            self.overlay_instances.extend_from_slice(&[
                                x,
                                y + ch - h,
                                cw,
                                h,
                                cc[0],
                                cc[1],
                                cc[2],
                                cc[3],
                            ]);
                        }
                        CursorShape::Block => {}
                    }
                }
            }
        }
        true
    }
}
