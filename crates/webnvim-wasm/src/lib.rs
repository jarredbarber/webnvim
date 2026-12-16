pub mod atlas;
pub mod decoder;
pub mod grid;
pub mod renderer_data;

use wasm_bindgen::prelude::*;

use crate::atlas::GlyphAtlas;
use crate::decoder::{decode_rpc_frame, FrameKind};
use crate::grid::EditorState;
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
        assert!(core.glyph_count() >= 4);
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
}
