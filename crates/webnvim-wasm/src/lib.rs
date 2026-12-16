pub mod atlas;
pub mod decoder;
pub mod grid;
pub mod primitives;
pub mod renderer_data;
pub mod shaper;

use wasm_bindgen::prelude::*;

use crate::atlas::GlyphAtlas;
use crate::decoder::{decode_rpc_frame, FrameKind};
use crate::grid::EditorState;
use crate::primitives::PRIMITIVE_STRIDE_FLOATS;
use crate::renderer_data::{rgb_to_rgba_f32, InstanceBuffers, GLYPH_STRIDE_FLOATS, QUAD_STRIDE_FLOATS};

#[wasm_bindgen]
pub struct WebNvimCore {
    state: EditorState,
    atlas: GlyphAtlas,
    buffers: InstanceBuffers,
}

#[wasm_bindgen]
impl WebNvimCore {
    #[wasm_bindgen(constructor)]
    pub fn new(font_size_css: f32, line_height: f32, dpr: f32) -> Self {
        let mut core = Self {
            state: EditorState::default(),
            atlas: GlyphAtlas::new(font_size_css, line_height, dpr),
            buffers: InstanceBuffers::default(),
        };
        core.buffers.rebuild(&core.state, &mut core.atlas);
        core
    }

    pub fn set_metrics(&mut self, font_size_css: f32, line_height: f32, dpr: f32) {
        self.atlas.set_metrics(font_size_css, line_height, dpr);
        self.buffers.rebuild(&self.state, &mut self.atlas);
    }

    /// Marks the editor state to clear any stale cells/highlights when the next `redraw`
    /// arrives after UI re-attach, avoiding a blank flash while reconnecting.
    pub fn prepare_reattach(&mut self) {
        self.state.pending_resync = true;
    }

    /// Processes a single binary Msgpack-RPC frame. Returns `true` if a `redraw` flush occurred.
    pub fn process_rpc_frame(&mut self, data: &[u8]) -> bool {
        match decode_rpc_frame(data, &mut self.state) {
            Ok(FrameKind::Redraw { flushed }) => {
                if flushed {
                    self.buffers.rebuild(&self.state, &mut self.atlas);
                }
                flushed
            }
            _ => false,
        }
    }

    pub fn rebuild_buffers(&mut self) {
        self.buffers.rebuild(&self.state, &mut self.atlas);
    }

    pub fn cell_width(&self) -> f32 {
        self.atlas.cell_width
    }

    pub fn cell_height(&self) -> f32 {
        self.atlas.cell_height
    }

    pub fn cols(&self) -> u32 {
        self.state.grid.cols as u32
    }

    pub fn rows(&self) -> u32 {
        self.state.grid.rows as u32
    }

    pub fn cursor_row(&self) -> u32 {
        self.state.cursor_row as u32
    }

    pub fn cursor_col(&self) -> u32 {
        self.state.cursor_col as u32
    }

    pub fn mode_name(&self) -> String {
        self.state.current_mode_name.clone()
    }

    pub fn row_text(&self, row: u32) -> String {
        self.state.grid.row_text(row as usize)
    }

    pub fn default_bg_r(&self) -> f32 {
        rgb_to_rgba_f32(self.state.default_colors.bg)[0]
    }

    pub fn default_bg_g(&self) -> f32 {
        rgb_to_rgba_f32(self.state.default_colors.bg)[1]
    }

    pub fn default_bg_b(&self) -> f32 {
        rgb_to_rgba_f32(self.state.default_colors.bg)[2]
    }

    pub fn atlas_dirty(&self) -> bool {
        self.atlas.dirty
    }

    pub fn clear_atlas_dirty(&mut self) {
        self.atlas.dirty = false;
    }

    pub fn atlas_width(&self) -> u32 {
        self.atlas.width
    }

    pub fn atlas_height(&self) -> u32 {
        self.atlas.height
    }

    pub fn atlas_ptr(&self) -> *const u8 {
        self.atlas.pixels.as_ptr()
    }

    pub fn atlas_len(&self) -> usize {
        self.atlas.pixels.len()
    }

    pub fn bg_ptr(&self) -> *const f32 {
        self.buffers.bg_instances.as_ptr()
    }

    pub fn bg_len(&self) -> usize {
        self.buffers.bg_instances.len()
    }

    pub fn bg_count(&self) -> u32 {
        (self.buffers.bg_instances.len() / QUAD_STRIDE_FLOATS) as u32
    }

    pub fn glyph_ptr(&self) -> *const f32 {
        self.buffers.glyph_instances.as_ptr()
    }

    pub fn glyph_len(&self) -> usize {
        self.buffers.glyph_instances.len()
    }

    pub fn glyph_count(&self) -> u32 {
        (self.buffers.glyph_instances.len() / GLYPH_STRIDE_FLOATS) as u32
    }

    pub fn overlay_ptr(&self) -> *const f32 {
        self.buffers.overlay_instances.as_ptr()
    }

    pub fn overlay_len(&self) -> usize {
        self.buffers.overlay_instances.len()
    }

    pub fn overlay_count(&self) -> u32 {
        (self.buffers.overlay_instances.len() / QUAD_STRIDE_FLOATS) as u32
    }

    pub fn primitive_ptr(&self) -> *const f32 {
        self.buffers.primitive_instances.as_ptr()
    }

    pub fn primitive_len(&self) -> usize {
        self.buffers.primitive_instances.len()
    }

    pub fn primitive_count(&self) -> u32 {
        (self.buffers.primitive_instances.len() / PRIMITIVE_STRIDE_FLOATS) as u32
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rmpv::Value;

    fn encode_redraw(events: Vec<Value>) -> Vec<u8> {
        let frame = Value::Array(vec![
            Value::from(2),
            Value::from("redraw"),
            Value::Array(events),
        ]);
        let mut buf = Vec::new();
        rmpv::encode::write_value(&mut buf, &frame).expect("encode redraw frame");
        buf
    }

    #[test]
    fn decodes_redraw_grid_line_hl_cursor_and_packs_buffers() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);

        let hl_map = Value::Map(vec![
            (Value::from("foreground"), Value::from(0xFF_00_00)),
            (Value::from("background"), Value::from(0x00_22_44)),
        ]);
        let frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("default_colors_set"),
                Value::Array(vec![
                    Value::from(0xEE_EE_EE),
                    Value::from(0x11_11_11),
                    Value::from(0xFF_00_FF),
                    Value::from(-1),
                    Value::from(-1),
                ]),
            ]),
            Value::Array(vec![
                Value::from("hl_attr_define"),
                Value::Array(vec![
                    Value::from(1),
                    hl_map,
                    Value::Map(vec![]),
                    Value::Array(vec![]),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(40), Value::from(10)]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(vec![
                        Value::Array(vec![Value::from("H"), Value::from(1)]),
                        Value::Array(vec![Value::from("i")]),
                        Value::Array(vec![Value::from("!"), Value::from(0), Value::from(2)]),
                    ]),
                    Value::from(false),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(0), Value::from(1)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);

        let flushed = core.process_rpc_frame(&frame);
        assert!(flushed);
        assert_eq!(core.cols(), 40);
        assert_eq!(core.rows(), 10);
        assert_eq!(core.cursor_row(), 0);
        assert_eq!(core.cursor_col(), 1);
        assert!(core.row_text(0).starts_with("Hi!!"));
        assert!(core.glyph_count() >= 3);
        assert!(core.bg_count() >= 2);
        assert!(core.atlas_dirty());
        assert!(core.atlas_len() > 0);
        assert!(core.cell_width() > 4.0);
        assert!(core.cell_height() > 8.0);
    }

    #[test]
    fn decodes_grid_scroll_and_mode_change_vertical_cursor() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);

        let setup = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(20), Value::from(5)]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(1),
                    Value::from(0),
                    Value::Array(vec![
                        Value::Array(vec![Value::from("A"), Value::from(0)]),
                        Value::Array(vec![Value::from("B")]),
                    ]),
                ]),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(2),
                    Value::from(0),
                    Value::Array(vec![
                        Value::Array(vec![Value::from("C"), Value::from(0)]),
                        Value::Array(vec![Value::from("D")]),
                    ]),
                ]),
            ]),
            Value::Array(vec![
                Value::from("mode_info_set"),
                Value::Array(vec![
                    Value::from(true),
                    Value::Array(vec![
                        Value::Map(vec![
                            (Value::from("name"), Value::from("normal")),
                            (Value::from("cursor_shape"), Value::from("block")),
                        ]),
                        Value::Map(vec![
                            (Value::from("name"), Value::from("insert")),
                            (Value::from("cursor_shape"), Value::from("vertical")),
                            (Value::from("cell_percentage"), Value::from(25)),
                        ]),
                    ]),
                ]),
            ]),
            Value::Array(vec![
                Value::from("mode_change"),
                Value::Array(vec![Value::from("insert"), Value::from(1)]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(0), Value::from(2)]),
            ]),
            Value::Array(vec![
                Value::from("grid_scroll"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(5),
                    Value::from(0),
                    Value::from(20),
                    Value::from(1),
                    Value::from(0),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);

        assert!(core.process_rpc_frame(&setup));
        assert!(core.row_text(0).starts_with("AB"));
        assert!(core.row_text(1).starts_with("CD"));
        assert_eq!(core.mode_name(), "insert");
        assert_eq!(core.overlay_count(), 1);
    }

    #[test]
    fn rebuild_restarts_cleanly_when_atlas_resets_and_guards_oversize_glyphs() {
        // Font size ~110px keeps the 94 pre-warmed ASCII glyphs inside 1024x1024, then
        // adding ~120 extra Latin glyphs forces growth to 2048x2048 mid-rebuild.
        let mut core = WebNvimCore::new(110.0, 1.25, 1.0);
        let initial_width = core.atlas_width();
        assert_eq!(initial_width, 1024);

        let extra_chars: Vec<char> = ('\u{00C0}'..='\u{0140}').collect();
        let cells: Vec<Value> = extra_chars
            .iter()
            .map(|c| Value::Array(vec![Value::from(c.to_string()), Value::from(0)]))
            .collect();

        let frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(extra_chars.len() as u64),
                    Value::from(1),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(cells),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);

        assert!(core.process_rpc_frame(&frame));
        assert_eq!(core.atlas_width(), 2048);

        // Verify the first glyph's UV coordinates in the instance buffer match the final 2048 atlas,
        // not the stale pre-reset 1024 atlas.
        let first_entry = core.atlas.get_or_rasterize(extra_chars[0]);
        assert!(first_entry.width > 0);
        let u0 = core.buffers.glyph_instances[4];
        let v0 = core.buffers.glyph_instances[5];
        let u1 = core.buffers.glyph_instances[6];
        let v1 = core.buffers.glyph_instances[7];
        assert!((u0 - first_entry.u0).abs() < 1e-6);
        assert!((v0 - first_entry.v0).abs() < 1e-6);
        assert!((u1 - first_entry.u1).abs() < 1e-6);
        assert!((v1 - first_entry.v1).abs() < 1e-6);

        // Oversize glyph (> MAX_ATLAS_SIZE) must return safely without unbounded recursion
        let mut huge = WebNvimCore::new(3000.0, 1.25, 1.0);
        let entry = huge.atlas.get_or_rasterize('M');
        assert_eq!(entry.width, 0);
    }

    #[test]
    fn prepare_reattach_preserves_grid_until_redraw_then_clears_stale_cells() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        let initial = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(30), Value::from(6)]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(3),
                    Value::from(2),
                    Value::Array(vec![Value::Array(vec![Value::from("OLD_GHOST")])]),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(core.process_rpc_frame(&initial));
        assert!(core.row_text(3).contains("OLD_GHOST"));

        // Preparing for re-attach must NOT blank out the current grid before fresh redraw arrives.
        core.prepare_reattach();
        assert!(core.row_text(3).contains("OLD_GHOST"));

        // First incoming redraw after re-attach clears stale cells even without grid_clear.
        let reattach_frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(30), Value::from(6)]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(vec![Value::Array(vec![Value::from("NEW_LIVE")])]),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(core.process_rpc_frame(&reattach_frame));
        assert!(core.row_text(0).starts_with("NEW_LIVE"));
        assert!(!core.row_text(3).contains("OLD_GHOST"));
    }

    #[test]
    fn decodes_hl_attr_undercurl_and_extended_underline_styles() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);

        let frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("hl_attr_define"),
                Value::Array(vec![
                    Value::from(10),
                    Value::Map(vec![
                        (Value::from("foreground"), Value::from(0xCC_DD_EE)),
                        (Value::from("special"), Value::from(0xFF_55_55)),
                        (Value::from("undercurl"), Value::from(true)),
                        (Value::from("strikethrough"), Value::from(true)),
                    ]),
                    Value::Map(vec![]),
                    Value::Array(vec![]),
                ]),
                Value::Array(vec![
                    Value::from(11),
                    Value::Map(vec![
                        (Value::from("underdouble"), Value::from(true)),
                        (Value::from("special"), Value::from(0x00_FF_88)),
                    ]),
                    Value::Map(vec![]),
                    Value::Array(vec![]),
                ]),
                Value::Array(vec![
                    Value::from(12),
                    Value::Map(vec![(Value::from("underdotted"), Value::from(true))]),
                    Value::Map(vec![]),
                    Value::Array(vec![]),
                ]),
                Value::Array(vec![
                    Value::from(13),
                    Value::Map(vec![(Value::from("underdashed"), Value::from(true))]),
                    Value::Map(vec![]),
                    Value::Array(vec![]),
                ]),
                Value::Array(vec![
                    Value::from(14),
                    Value::Map(vec![(Value::from("underline"), Value::from(true))]),
                    Value::Map(vec![]),
                    Value::Array(vec![]),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);

        assert!(core.process_rpc_frame(&frame));
        let attr10 = core.state.hl_attrs.get(&10).expect("hl 10");
        assert_eq!(attr10.underline, crate::grid::UnderlineStyle::Curl);
        assert!(attr10.strikethrough);
        assert_eq!(attr10.sp, Some(0xFF_55_55));

        assert_eq!(
            core.state.hl_attrs.get(&11).unwrap().underline,
            crate::grid::UnderlineStyle::Double
        );
        assert_eq!(
            core.state.hl_attrs.get(&12).unwrap().underline,
            crate::grid::UnderlineStyle::Dotted
        );
        assert_eq!(
            core.state.hl_attrs.get(&13).unwrap().underline,
            crate::grid::UnderlineStyle::Dashed
        );
        assert_eq!(
            core.state.hl_attrs.get(&14).unwrap().underline,
            crate::grid::UnderlineStyle::Single
        );
    }

    #[test]
    fn shapes_programming_ligatures_and_splits_at_cursor_and_highlight_changes() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        let arrow_cells: Vec<Value> = "-> !== ==>"
            .chars()
            .map(|c| Value::Array(vec![Value::from(c.to_string()), Value::from(0)]))
            .collect();

        // Place cursor far away (row 1) so the full row shapes as ligatures
        let ligature_frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(20), Value::from(4)]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(arrow_cells),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(1), Value::from(0)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(core.process_rpc_frame(&ligature_frame));

        let unshaped_hyphen = core.atlas.shape_char_glyph_id('-');
        let unshaped_gt = core.atlas.shape_char_glyph_id('>');
        let lig_glyphs = core.buffers.last_shaped_glyphs_for_test();
        assert!(
            lig_glyphs
                .iter()
                .any(|g| g.glyph_id != unshaped_hyphen && g.glyph_id != unshaped_gt),
            "expected at least one ligature glyph distinct from standalone '-' and '>', got {lig_glyphs:?}"
        );

        // Now place cursor on col 1 ('>' of "->") -> must split "->" so neither '-' nor '>' forms a ligature
        let cursor_split_frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(0), Value::from(1)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(core.process_rpc_frame(&cursor_split_frame));
        let split_glyphs = core.buffers.last_shaped_glyphs_for_test();
        let col0_1_ids: Vec<u16> = split_glyphs
            .iter()
            .filter(|g| g.col <= 1)
            .map(|g| g.glyph_id)
            .collect();
        assert_eq!(col0_1_ids, vec![unshaped_hyphen, unshaped_gt]);

        // Move cursor away and instead split "->" across two highlight IDs
        let hl_split_frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("hl_attr_define"),
                Value::Array(vec![
                    Value::from(2),
                    Value::Map(vec![(Value::from("foreground"), Value::from(0x00_FF_00))]),
                    Value::Map(vec![]),
                    Value::Array(vec![]),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(vec![
                        Value::Array(vec![Value::from("-"), Value::from(0)]),
                        Value::Array(vec![Value::from(">"), Value::from(2)]),
                    ]),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(1), Value::from(0)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(core.process_rpc_frame(&hl_split_frame));
        let hl_split_glyphs = core.buffers.last_shaped_glyphs_for_test();
        let hl_col0_1_ids: Vec<u16> = hl_split_glyphs
            .iter()
            .filter(|g| g.col <= 1)
            .map(|g| g.glyph_id)
            .collect();
        assert_eq!(hl_col0_1_ids, vec![unshaped_hyphen, unshaped_gt]);

        // Also test sp -> fg fallback when undercurl has no explicit `sp`
        let sp_fallback_frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("hl_attr_define"),
                Value::Array(vec![
                    Value::from(6),
                    Value::Map(vec![
                        (Value::from("foreground"), Value::from(0x33_66_99)),
                        (Value::from("undercurl"), Value::from(true)),
                    ]),
                    Value::Map(vec![]),
                    Value::Array(vec![]),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(vec![Value::Array(vec![Value::from("z"), Value::from(6)])]),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(core.process_rpc_frame(&sp_fallback_frame));
        assert!(core.primitive_count() >= 1);
        let prim = &core.buffers.primitive_instances;
        // First primitive should carry foreground 0x336699 RGB and PRIM_UNDERCURL
        assert!((prim[4] - 0x33 as f32 / 255.0).abs() < 1e-4);
        assert!((prim[5] - 0x66 as f32 / 255.0).abs() < 1e-4);
        assert!((prim[6] - 0x99 as f32 / 255.0).abs() < 1e-4);
        assert!((prim[8] - crate::primitives::PRIM_UNDERCURL).abs() < 1e-6);
    }

    #[test]
    fn resolves_nerd_font_fallback_icons_and_styles_in_glyph_atlas() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        let icons = ["\u{e0b0}", "\u{f121}", "\u{ea60}", "\u{f0219}", "\u{e7a8}"];
        let cells: Vec<Value> = icons
            .iter()
            .map(|s| Value::Array(vec![Value::from(*s), Value::from(0)]))
            .collect();

        let frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("hl_attr_define"),
                Value::Array(vec![
                    Value::from(3),
                    Value::Map(vec![
                        (Value::from("bold"), Value::from(true)),
                        (Value::from("italic"), Value::from(true)),
                    ]),
                    Value::Map(vec![]),
                    Value::Array(vec![]),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(12), Value::from(2)]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(cells),
                ]),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(1),
                    Value::from(0),
                    Value::Array(vec![
                        Value::Array(vec![Value::from("A"), Value::from(0)]),
                        Value::Array(vec![Value::from("A"), Value::from(3)]),
                    ]),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);

        assert!(core.process_rpc_frame(&frame));
        assert!(core.glyph_count() >= 7);

        let shaped = core.buffers.last_shaped_glyphs_for_test();
        let nerd_count = shaped
            .iter()
            .filter(|g| g.font_id == crate::atlas::FONT_NERD_SYMBOLS)
            .count();
        assert_eq!(nerd_count, 4);

        // Regular 'A' and bold+italic 'A' must map to different UV regions in GlyphAtlas
        let reg_key = crate::atlas::GlyphKey {
            font_id: crate::atlas::FONT_PRIMARY,
            glyph_id: core.atlas.shape_char_glyph_id('A'),
            bold: false,
            italic: false,
        };
        let styled_key = crate::atlas::GlyphKey {
            bold: true,
            italic: true,
            ..reg_key
        };
        let reg_entry = core.atlas.get_or_rasterize_glyph(reg_key);
        let styled_entry = core.atlas.get_or_rasterize_glyph(styled_key);
        assert!(reg_entry.width > 0 && styled_entry.width > 0);
        assert!(
            (reg_entry.u0 - styled_entry.u0).abs() > 1e-6
                || (reg_entry.v0 - styled_entry.v0).abs() > 1e-6
        );
    }

    #[test]
    fn emits_procedural_primitives_for_box_drawing_blocks_and_decorations() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        let box_and_block: Vec<Value> = "╭─╮│╱█░▒▓▙╰─╯"
            .chars()
            .map(|c| Value::Array(vec![Value::from(c.to_string()), Value::from(0)]))
            .collect();

        let frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("hl_attr_define"),
                Value::Array(vec![
                    Value::from(5),
                    Value::Map(vec![
                        (Value::from("foreground"), Value::from(0xAA_BB_CC)),
                        (Value::from("special"), Value::from(0xFF_00_00)),
                        (Value::from("undercurl"), Value::from(true)),
                        (Value::from("strikethrough"), Value::from(true)),
                    ]),
                    Value::Map(vec![]),
                    Value::Array(vec![]),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(20), Value::from(2)]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(box_and_block),
                ]),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(1),
                    Value::from(0),
                    Value::Array(vec![
                        Value::Array(vec![Value::from("x"), Value::from(5)]),
                        Value::Array(vec![Value::from("y")]),
                    ]),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);

        assert!(core.process_rpc_frame(&frame));
        // Row 0 has only box/block chars (no glyph quads), row 1 has "xy" (2 glyph quads)
        assert_eq!(core.glyph_count(), 2);
        assert!(core.primitive_count() >= 15);
        assert_eq!(
            core.primitive_len(),
            core.primitive_count() as usize * crate::primitives::PRIMITIVE_STRIDE_FLOATS
        );
    }
}
