pub mod animation;
pub mod atlas;
pub mod decoder;
pub mod grid;
pub mod prediction;
pub mod primitives;
pub mod renderer_data;
pub mod shadow;
pub mod shaper;

use wasm_bindgen::prelude::*;

use crate::animation::AnimationState;
use crate::atlas::GlyphAtlas;
use crate::decoder::{decode_rpc_frame, FrameKind};
use crate::grid::{CursorShape, EditorState, Grid};
use crate::prediction::PredictionEngine;
use crate::primitives::PRIMITIVE_STRIDE_FLOATS;
use crate::renderer_data::{
    rgb_to_rgba_f32, HitTestCoords, InstanceBuffers, RenderLayer, GLYPH_STRIDE_FLOATS,
    QUAD_STRIDE_FLOATS,
};
use crate::shadow::{InputClassification, ShadowStateMachine};
use webnvim_protocol::ShadowCursor;

#[wasm_bindgen]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HitTestResult {
    pub grid_id: u32,
    pub row: u32,
    pub col: u32,
    pub is_floating: bool,
}

impl From<HitTestCoords> for HitTestResult {
    fn from(c: HitTestCoords) -> Self {
        Self {
            grid_id: c.grid_id,
            row: c.row,
            col: c.col,
            is_floating: c.is_floating,
        }
    }
}

#[wasm_bindgen]
pub struct WebNvimCore {
    state: EditorState,
    atlas: GlyphAtlas,
    buffers: InstanceBuffers,
    anim: AnimationState,
    prediction: PredictionEngine,
    buffers_dirty: bool,
}

impl WebNvimCore {
    fn effective_cursor(&self) -> (u64, usize, usize) {
        self.prediction.effective_cursor(&self.state)
    }

    fn sync_prediction_cursor_and_dirty(&mut self) {
        let cursor = self.effective_cursor();
        self.anim.on_cursor_target_changed(
            &self.state,
            Some(cursor),
            self.atlas.cell_width,
            self.atlas.cell_height,
        );
        self.buffers_dirty = true;
    }

    fn rebuild_buffers_now(&mut self) {
        self.buffers
            .rebuild(&self.state, &mut self.atlas, &self.anim, Some(&self.prediction));
        self.buffers_dirty = false;
    }
}

#[wasm_bindgen]
impl WebNvimCore {
    #[wasm_bindgen(constructor)]
    pub fn new(font_size_css: f32, line_height: f32, dpr: f32) -> Self {
        let mut core = Self {
            state: EditorState::default(),
            atlas: GlyphAtlas::new(font_size_css, line_height, dpr),
            buffers: InstanceBuffers::default(),
            anim: AnimationState::default(),
            prediction: PredictionEngine::default(),
            buffers_dirty: false,
        };
        core.anim.snap_all(
            &core.state,
            Some(core.effective_cursor()),
            core.atlas.cell_width,
            core.atlas.cell_height,
        );
        core.rebuild_buffers_now();
        core
    }

    pub fn set_metrics(&mut self, font_size_css: f32, line_height: f32, dpr: f32) {
        if self.atlas.set_metrics(font_size_css, line_height, dpr) {
            let cursor = self.effective_cursor();
            self.anim.snap_all(
                &self.state,
                Some(cursor),
                self.atlas.cell_width,
                self.atlas.cell_height,
            );
            self.rebuild_buffers_now();
        }
    }

    /// Marks the editor state to clear any stale cells/highlights when the next `redraw`
    /// arrives after UI re-attach, avoiding a blank flash while reconnecting.
    pub fn prepare_reattach(&mut self) {
        self.state.pending_resync = true;
        if self.prediction.reset() {
            self.sync_prediction_cursor_and_dirty();
        }
    }

    /// Processes a single binary Msgpack-RPC frame using the last recorded prediction clock.
    pub fn process_rpc_frame(&mut self, data: &[u8]) -> bool {
        let fallback_now = self.prediction.last_now_ms();
        self.process_rpc_frame_at(data, fallback_now)
    }

    /// Processes a single binary Msgpack-RPC frame at monotonic timestamp `now_ms`.
    /// Returns `true` if a `redraw` flush occurred. Instance buffer rebuilds are deferred until
    /// `rebuild_if_dirty()` so multiple `redraw` frames within a single animation frame coalesce
    /// into one rebuild pass.
    pub fn process_rpc_frame_at(&mut self, data: &[u8], now_ms: f64) -> bool {
        match decode_rpc_frame(data, &mut self.state) {
            Ok(FrameKind::Redraw { flushed }) => {
                if flushed {
                    self.prediction.on_redraw_flush(&self.state, now_ms);
                    let cursor = self.effective_cursor();
                    self.anim.on_redraw_flush(
                        &mut self.state,
                        Some(cursor),
                        self.atlas.cell_width,
                        self.atlas.cell_height,
                    );
                    self.buffers_dirty = true;
                } else {
                    self.prediction.on_unflushed_redraw();
                }
                flushed
            }
            _ => false,
        }
    }

    pub fn buffers_dirty(&self) -> bool {
        self.buffers_dirty
    }

    /// Rebuilds GPU instance buffers if one or more `redraw` flushes occurred since the last rebuild.
    /// Returns `true` if a rebuild was performed.
    pub fn rebuild_if_dirty(&mut self) -> bool {
        if !self.buffers_dirty {
            return false;
        }
        self.rebuild_buffers_now();
        true
    }

    pub fn set_local_echo_prefs(&mut self, enabled: bool, underline: bool) {
        if self.prediction.set_prefs(enabled, underline) {
            let cursor = self.effective_cursor();
            self.anim.on_cursor_target_changed(
                &self.state,
                Some(cursor),
                self.atlas.cell_width,
                self.atlas.cell_height,
            );
            self.rebuild_buffers_now();
        }
    }

    pub fn local_echo_enabled(&self) -> bool {
        self.prediction.config.enabled
    }

    pub fn local_echo_underline(&self) -> bool {
        self.prediction.config.underline
    }

    pub fn predict_input(&mut self, keys: &str, now_ms: f64) -> bool {
        if self.prediction.predict_input(&self.state, keys, now_ms) {
            self.sync_prediction_cursor_and_dirty();
            true
        } else {
            false
        }
    }

    pub fn expire_predictions(&mut self, now_ms: f64) -> bool {
        if self.prediction.expire(now_ms) {
            self.sync_prediction_cursor_and_dirty();
            true
        } else {
            false
        }
    }

    pub fn pending_prediction_count(&self) -> u32 {
        self.prediction.pending_count() as u32
    }

    pub fn next_prediction_expiry_ms(&self, now_ms: f64) -> f64 {
        self.prediction.next_expiry_delay_ms(now_ms)
    }

    pub fn set_animation_prefs(&mut self, smooth_scroll: bool, cursor_animation: bool) {
        let cursor = self.effective_cursor();
        if self.anim.set_preferences(
            smooth_scroll,
            cursor_animation,
            &self.state,
            Some(cursor),
            self.atlas.cell_width,
            self.atlas.cell_height,
        ) {
            self.rebuild_buffers_now();
        }
    }

    pub fn smooth_scroll_enabled(&self) -> bool {
        self.anim.smooth_scroll
    }

    pub fn cursor_animation_enabled(&self) -> bool {
        self.anim.cursor_animation
    }

    pub fn has_active_animations(&self) -> bool {
        self.anim.has_active_animations()
    }

    pub fn is_cursor_animating(&self) -> bool {
        self.anim.is_cursor_animating()
    }

    /// Advances scroll and cursor springs by `dt_secs` and updates instance buffers if any state changed.
    pub fn step_animations(&mut self, dt_secs: f32) -> bool {
        let rebuilt = self.rebuild_if_dirty();
        let cursor = self.effective_cursor();
        if self.anim.step(
            &self.state,
            Some(cursor),
            self.atlas.cell_width,
            self.atlas.cell_height,
            dt_secs,
        ) {
            if !self.buffers.apply_animation_deltas(cursor.0, &self.anim) {
                self.rebuild_buffers_now();
            }
            true
        } else {
            rebuilt
        }
    }

    pub fn grid_scroll_offset_px(&self, grid_id: u32) -> f32 {
        self.anim.grid_scroll_offset_px(grid_id as u64)
    }

    pub fn cursor_anim_x(&self) -> f32 {
        self.anim.cursor_anim_xywh()[0]
    }

    pub fn cursor_anim_y(&self) -> f32 {
        self.anim.cursor_anim_xywh()[1]
    }

    pub fn cursor_anim_w(&self) -> f32 {
        self.anim.cursor_anim_xywh()[2]
    }

    pub fn cursor_anim_h(&self) -> f32 {
        self.anim.cursor_anim_xywh()[3]
    }

    pub fn cursor_target_x(&self) -> f32 {
        self.anim.cursor_target_xywh()[0]
    }

    pub fn cursor_target_y(&self) -> f32 {
        self.anim.cursor_target_xywh()[1]
    }

    pub fn cursor_target_w(&self) -> f32 {
        self.anim.cursor_target_xywh()[2]
    }

    pub fn cursor_target_h(&self) -> f32 {
        self.anim.cursor_target_xywh()[3]
    }

    pub fn cursor_shape(&self) -> u32 {
        let shape = if self.state.cursor_style_enabled {
            self.state.current_mode().cursor_shape
        } else {
            CursorShape::Block
        };
        match shape {
            CursorShape::Block => 0,
            CursorShape::Vertical => 1,
            CursorShape::Horizontal => 2,
        }
    }

    pub fn cell_width(&self) -> f32 {
        self.atlas.cell_width
    }

    pub fn cell_height(&self) -> f32 {
        self.atlas.cell_height
    }

    pub fn cols(&self) -> u32 {
        self.state.root_grid().cols as u32
    }

    pub fn rows(&self) -> u32 {
        self.state.root_grid().rows as u32
    }

    pub fn cursor_grid(&self) -> u32 {
        self.effective_cursor().0 as u32
    }

    pub fn cursor_row(&self) -> u32 {
        self.effective_cursor().1 as u32
    }

    pub fn cursor_col(&self) -> u32 {
        self.effective_cursor().2 as u32
    }

    pub fn mode_id(&self) -> u32 {
        self.state.mode_version
    }

    pub fn mode_name(&self) -> String {
        self.state.current_mode_name.clone()
    }

    pub fn row_text(&self, row: u32) -> String {
        let overlay = self.prediction.overlay().and_then(|ov| {
            ov.edited_row
                .map(|r| (ov.grid_id, r, ov.row_cells.as_slice()))
        });
        self.state
            .composited_row_text_with_overlay(row as usize, overlay)
    }

    pub fn grid_row_text(&self, grid_id: u32, row: u32) -> String {
        if let Some(ov) = self.prediction.overlay() {
            if ov.grid_id == grid_id as u64 && ov.edited_row == Some(row as usize) {
                return Grid::cells_text(&ov.row_cells);
            }
        }
        self.state
            .grid(grid_id as u64)
            .map_or_else(String::new, |g| g.row_text(row as usize))
    }

    pub fn layer_count(&self) -> u32 {
        self.buffers.layers.len() as u32
    }

    pub fn needs_multigrid_resync(&self) -> bool {
        self.state.needs_multigrid_resync()
    }

    fn layer(&self, idx: u32) -> Option<&RenderLayer> {
        self.buffers.layers.get(idx as usize)
    }

    pub fn layer_grid_id(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.grid_id as u32)
    }

    pub fn layer_win_id(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.win_id as u32)
    }

    pub fn grid_for_win(&self, win_id: u32) -> u32 {
        self.state.grid_for_win(win_id as u64).unwrap_or(0) as u32
    }

    pub fn layer_kind(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.kind as u32)
    }

    pub fn layer_is_floating(&self, idx: u32) -> bool {
        self.layer(idx).is_some_and(|l| l.is_floating)
    }

    pub fn layer_has_blend(&self, idx: u32) -> bool {
        self.layer(idx).is_some_and(|l| l.has_blend)
    }

    pub fn layer_focusable(&self, idx: u32) -> bool {
        self.layer(idx).is_some_and(|l| l.focusable)
    }

    pub fn layer_zindex(&self, idx: u32) -> i32 {
        self.layer(idx).map_or(0, |l| l.zindex as i32)
    }

    pub fn layer_msg_scrolled(&self, idx: u32) -> bool {
        self.layer(idx).is_some_and(|l| l.msg_scrolled)
    }

    pub fn layer_grid_row(&self, idx: u32) -> f32 {
        self.layer(idx).map_or(0.0, |l| l.grid_row)
    }

    pub fn layer_grid_col(&self, idx: u32) -> f32 {
        self.layer(idx).map_or(0.0, |l| l.grid_col)
    }

    pub fn layer_grid_width(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.grid_width)
    }

    pub fn layer_grid_height(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.grid_height)
    }

    pub fn layer_clip_x(&self, idx: u32) -> f32 {
        self.layer(idx).map_or(0.0, |l| l.clip_x)
    }

    pub fn layer_clip_y(&self, idx: u32) -> f32 {
        self.layer(idx).map_or(0.0, |l| l.clip_y)
    }

    pub fn layer_clip_w(&self, idx: u32) -> f32 {
        self.layer(idx).map_or(0.0, |l| l.clip_w)
    }

    pub fn layer_clip_h(&self, idx: u32) -> f32 {
        self.layer(idx).map_or(0.0, |l| l.clip_h)
    }

    pub fn layer_origin_x(&self, idx: u32) -> f32 {
        self.layer(idx).map_or(0.0, |l| l.origin_x)
    }

    pub fn layer_origin_y(&self, idx: u32) -> f32 {
        self.layer(idx).map_or(0.0, |l| l.origin_y)
    }

    pub fn layer_has_viewport(&self, idx: u32) -> bool {
        self.layer(idx).is_some_and(|l| l.has_viewport)
    }

    pub fn layer_viewport_topline(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.viewport_topline as u32)
    }

    pub fn layer_margin_top(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.margin_top as u32)
    }

    pub fn layer_margin_bottom(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.margin_bottom as u32)
    }

    pub fn layer_margin_left(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.margin_left as u32)
    }

    pub fn layer_margin_right(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.margin_right as u32)
    }

    pub fn layer_scroll_offset_y(&self, idx: u32) -> f32 {
        self.layer(idx).map_or(0.0, |l| l.scroll_offset_y)
    }

    pub fn layer_bg_start(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.bg_start)
    }

    pub fn layer_bg_count(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.bg_count)
    }

    pub fn layer_primitive_start(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.primitive_start)
    }

    pub fn layer_primitive_count(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.primitive_count)
    }

    pub fn layer_glyph_start(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.glyph_start)
    }

    pub fn layer_glyph_count(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.glyph_count)
    }

    pub fn layer_overlay_start(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.overlay_start)
    }

    pub fn layer_overlay_count(&self, idx: u32) -> u32 {
        self.layer(idx).map_or(0, |l| l.overlay_count)
    }

    pub fn hit_test(&self, x_px: f32, y_px: f32) -> HitTestResult {
        self.buffers
            .hit_test(x_px, y_px, self.atlas.cell_width, self.atlas.cell_height)
            .into()
    }

    pub fn hit_test_grid(&self, grid_id: u32, x_px: f32, y_px: f32) -> HitTestResult {
        self.buffers
            .hit_test_grid(
                grid_id as u64,
                x_px,
                y_px,
                self.atlas.cell_width,
                self.atlas.cell_height,
            )
            .into()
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

    pub fn atlas_needs_full_upload(&self) -> bool {
        self.atlas.needs_full_upload
    }

    pub fn atlas_dirty_y_min(&self) -> u32 {
        self.atlas.dirty_y_min()
    }

    pub fn atlas_dirty_y_max(&self) -> u32 {
        self.atlas.dirty_y_max()
    }

    pub fn clear_atlas_dirty(&mut self) {
        self.atlas.clear_dirty();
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

    pub fn last_shaped_row_count(&self) -> u32 {
        self.buffers.last_shaped_row_count
    }
}

/// Deterministic sequence-acked shadow reconciliation state machine exposed to JS/Workers.
#[wasm_bindgen]
#[derive(Default)]
pub struct ShadowReconciler {
    inner: ShadowStateMachine,
}

#[wasm_bindgen]
impl ShadowReconciler {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self {
            inner: ShadowStateMachine::new(),
        }
    }

    pub fn last_seq(&self) -> u64 {
        self.inner.last_seq()
    }

    pub fn acked_seq(&self) -> u64 {
        self.inner.acked_seq()
    }

    pub fn remote_seq(&self) -> u64 {
        self.inner.remote_seq()
    }

    pub fn pending_count(&self) -> u32 {
        self.inner.pending_count() as u32
    }

    pub fn divergence_count(&self) -> u64 {
        self.inner.divergence_count()
    }

    pub fn fast_path_confirm_count(&self) -> u64 {
        self.inner.fast_path_confirm_count()
    }

    pub fn needs_reseed(&self) -> bool {
        self.inner.needs_reseed()
    }

    pub fn last_status(&self) -> u32 {
        self.inner.last_status() as u32
    }

    pub fn last_reason(&self) -> String {
        self.inner.last_reason().as_str().to_string()
    }

    /// Classifies `keys` in `mode`: `0` = predictable, `1` = custom mapping fallback,
    /// `2` = unsupported mode fallback.
    pub fn classify_input(&self, mode: &str, keys: &str) -> u32 {
        match self.inner.classify_input(mode, keys) {
            InputClassification::Predictable => 0,
            InputClassification::FallbackCustomMapping { .. } => 1,
            InputClassification::FallbackUnsupportedMode { .. } => 2,
        }
    }

    pub fn begin_local_prediction(
        &mut self,
        bufnr: u32,
        changedtick: u64,
        text: &str,
        cursor_row: u32,
        cursor_col: u32,
        mode: &str,
    ) -> u64 {
        let lines = text.split('\n').map(str::to_string).collect();
        self.inner.begin_local_prediction(
            bufnr as u64,
            changedtick,
            lines,
            ShadowCursor {
                row: cursor_row,
                col: cursor_col,
            },
            mode.to_string(),
        )
    }

    /// Ingests a binary Msgpack-RPC frame. Returns `-1` when the frame is not a
    /// `NOTIFY_SHADOW_SYNC` notification, or the `ReconcileStatus` code (`0..=3`).
    pub fn ingest_rpc_frame(&mut self, bytes: &[u8]) -> Result<i32, String> {
        match self.inner.ingest_rpc_frame(bytes)? {
            Some(outcome) => Ok(outcome.status as i32),
            None => Ok(-1),
        }
    }

    pub fn remote_bufnr(&self) -> u32 {
        self.inner.remote_state().map_or(0, |s| s.bufnr as u32)
    }

    pub fn remote_changedtick(&self) -> u64 {
        self.inner.remote_state().map_or(0, |s| s.changedtick)
    }

    pub fn remote_cursor_row(&self) -> u32 {
        self.inner.remote_state().map_or(0, |s| s.cursor.row)
    }

    pub fn remote_cursor_col(&self) -> u32 {
        self.inner.remote_state().map_or(0, |s| s.cursor.col)
    }

    pub fn remote_mode(&self) -> String {
        self.inner
            .remote_state()
            .map_or_else(String::new, |s| s.mode.clone())
    }

    pub fn remote_text(&self) -> String {
        self.inner
            .remote_state()
            .map_or_else(String::new, |s| s.lines.join("\n"))
    }

    pub fn local_cursor_row(&self) -> u32 {
        self.inner.local_state().map_or(0, |s| s.cursor.row)
    }

    pub fn local_cursor_col(&self) -> u32 {
        self.inner.local_state().map_or(0, |s| s.cursor.col)
    }

    pub fn local_mode(&self) -> String {
        self.inner
            .local_state()
            .map_or_else(String::new, |s| s.mode.clone())
    }

    pub fn local_text(&self) -> String {
        self.inner
            .local_state()
            .map_or_else(String::new, |s| s.lines.join("\n"))
    }

    pub fn reseed_text(&self) -> String {
        self.inner
            .last_reseed()
            .map_or_else(String::new, |s| s.lines.join("\n"))
    }

    pub fn keymap_count(&self) -> u32 {
        self.inner.keymaps().len() as u32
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

    fn process_and_rebuild(core: &mut WebNvimCore, frame: &[u8]) -> bool {
        let flushed = core.process_rpc_frame(frame);
        if flushed {
            core.rebuild_if_dirty();
        }
        flushed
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

        let flushed = process_and_rebuild(&mut core, &frame);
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

        assert!(process_and_rebuild(&mut core, &setup));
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

        assert!(process_and_rebuild(&mut core, &frame));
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
        assert!(process_and_rebuild(&mut core, &initial));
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
        assert!(process_and_rebuild(&mut core, &reattach_frame));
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

        assert!(process_and_rebuild(&mut core, &frame));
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
        assert!(process_and_rebuild(&mut core, &ligature_frame));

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
        assert!(process_and_rebuild(&mut core, &cursor_split_frame));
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
        assert!(process_and_rebuild(&mut core, &hl_split_frame));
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
        assert!(process_and_rebuild(&mut core, &sp_fallback_frame));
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

        assert!(process_and_rebuild(&mut core, &frame));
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

        assert!(process_and_rebuild(&mut core, &frame));
        // Row 0 has only box/block chars (no glyph quads), row 1 has "xy" (2 glyph quads)
        assert_eq!(core.glyph_count(), 2);
        assert!(core.primitive_count() >= 15);
        assert_eq!(
            core.primitive_len(),
            core.primitive_count() as usize * crate::primitives::PRIMITIVE_STRIDE_FLOATS
        );
    }

    #[test]
    fn coalesces_and_splits_underline_and_strikethrough_spans_by_style_sp_fg_and_gap() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        let cw = core.cell_width();

        let hl_def = |id: u64, attrs: Vec<(&str, Value)>| -> Value {
            let map_entries: Vec<(Value, Value)> = attrs
                .into_iter()
                .map(|(k, v)| (Value::from(k), v))
                .collect();
            Value::Array(vec![
                Value::from("hl_attr_define"),
                Value::Array(vec![
                    Value::from(id),
                    Value::Map(map_entries),
                    Value::Map(vec![]),
                    Value::Array(vec![]),
                ]),
            ])
        };

        // Row cells across cols 0..11:
        // [0..2) hl=1: Single sp=#112233, strike fg=#AA0000
        // [2..4) hl=2: Single sp=#445566, strike fg=#AA0000 -> underline splits on sp, strike coalesces [0..4)
        // [4]    hl=0: gap splits both
        // [5..7) hl=3: Dotted sp=#FF00AA, strike fg=#00BB00
        // [7..9) hl=4: Dashed sp=#00CCFF, no strike -> strike splits
        // [9..11) hl=5: Double no sp -> falls back to fg=#EEDD11 (2 solid spans)
        let row_cells: Vec<Value> = [1_u64, 1, 2, 2, 0, 3, 3, 4, 4, 5, 5]
            .into_iter()
            .map(|hl| Value::Array(vec![Value::from("a"), Value::from(hl)]))
            .collect();

        let frame = encode_redraw(vec![
            hl_def(
                1,
                vec![
                    ("foreground", Value::from(0xAA_00_00)),
                    ("special", Value::from(0x11_22_33)),
                    ("underline", Value::from(true)),
                    ("strikethrough", Value::from(true)),
                ],
            ),
            hl_def(
                2,
                vec![
                    ("foreground", Value::from(0xAA_00_00)),
                    ("special", Value::from(0x44_55_66)),
                    ("underline", Value::from(true)),
                    ("strikethrough", Value::from(true)),
                ],
            ),
            hl_def(
                3,
                vec![
                    ("foreground", Value::from(0x00_BB_00)),
                    ("special", Value::from(0xFF_00_AA)),
                    ("underdotted", Value::from(true)),
                    ("strikethrough", Value::from(true)),
                ],
            ),
            hl_def(
                4,
                vec![
                    ("foreground", Value::from(0x99_99_99)),
                    ("special", Value::from(0x00_CC_FF)),
                    ("underdashed", Value::from(true)),
                ],
            ),
            hl_def(
                5,
                vec![
                    ("foreground", Value::from(0xEE_DD_11)),
                    ("underdouble", Value::from(true)),
                ],
            ),
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(14), Value::from(2)]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(1), Value::from(0)]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(row_cells),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);

        assert!(process_and_rebuild(&mut core, &frame));
        assert_eq!(core.primitive_count(), 8);

        let (prim_chunks, prim_rem) = core
            .buffers
            .primitive_instances
            .as_chunks::<PRIMITIVE_STRIDE_FLOATS>();
        assert!(prim_rem.is_empty());
        let prims: Vec<&[f32]> = prim_chunks.iter().map(AsRef::as_ref).collect();

        let assert_span = |p: &[f32], start_col: f32, cols: f32, kind: f32, rgb: u32| {
            let er = ((rgb >> 16) & 0xFF) as f32 / 255.0;
            let eg = ((rgb >> 8) & 0xFF) as f32 / 255.0;
            let eb = (rgb & 0xFF) as f32 / 255.0;
            assert!((p[0] - start_col * cw).abs() < 1e-3, "x mismatch: {}", p[0]);
            assert!((p[2] - cols * cw).abs() < 1e-3, "w mismatch: {}", p[2]);
            assert!((p[8] - kind).abs() < 1e-6, "kind mismatch: {}", p[8]);
            assert!((p[4] - er).abs() < 1e-4 && (p[5] - eg).abs() < 1e-4 && (p[6] - eb).abs() < 1e-4);
        };

        assert_span(prims[0], 0.0, 2.0, crate::primitives::PRIM_SOLID, 0x11_22_33);
        assert_span(prims[1], 2.0, 2.0, crate::primitives::PRIM_SOLID, 0x44_55_66);
        assert_span(prims[2], 0.0, 4.0, crate::primitives::PRIM_SOLID, 0xAA_00_00);
        assert_span(prims[3], 5.0, 2.0, crate::primitives::PRIM_UNDERDOTTED, 0xFF_00_AA);
        assert_span(prims[4], 5.0, 2.0, crate::primitives::PRIM_SOLID, 0x00_BB_00);
        assert_span(prims[5], 7.0, 2.0, crate::primitives::PRIM_UNDERDASHED, 0x00_CC_FF);
        assert_span(prims[6], 9.0, 2.0, crate::primitives::PRIM_SOLID, 0xEE_DD_11);
        assert_span(prims[7], 9.0, 2.0, crate::primitives::PRIM_SOLID, 0xEE_DD_11);
        // Double underline lines sit at distinct y coordinates
        assert!((prims[6][1] - prims[7][1]).abs() >= 1.0);
    }

    fn ext_win(id: u16) -> Value {
        let mut buf = Vec::new();
        rmpv::encode::write_value(&mut buf, &Value::from(id)).expect("encode win id");
        Value::Ext(1, buf)
    }

    fn text_cells(s: &str) -> Vec<Value> {
        s.chars()
            .map(|c| Value::Array(vec![Value::from(c.to_string()), Value::from(0)]))
            .collect()
    }

    #[test]
    fn decodes_win_pos_splits_z_order_clip_bounds_and_hit_testing() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        let cw = core.cell_width();
        let ch = core.cell_height();

        let frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(80), Value::from(24)]),
                Value::Array(vec![Value::from(2), Value::from(40), Value::from(22)]),
                Value::Array(vec![Value::from(4), Value::from(39), Value::from(22)]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(40),
                    Value::Array(vec![Value::Array(vec![Value::from("|"), Value::from(0)])]),
                ]),
                Value::Array(vec![
                    Value::from(2),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(text_cells("LEFT")),
                ]),
                Value::Array(vec![
                    Value::from(4),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(text_cells("RIGHT")),
                ]),
            ]),
            Value::Array(vec![
                Value::from("win_pos"),
                Value::Array(vec![
                    Value::from(2),
                    ext_win(1000),
                    Value::from(0),
                    Value::from(0),
                    Value::from(40),
                    Value::from(22),
                ]),
                Value::Array(vec![
                    Value::from(4),
                    ext_win(1001),
                    Value::from(0),
                    Value::from(41),
                    Value::from(39),
                    Value::from(22),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(4), Value::from(2), Value::from(3)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);

        assert!(process_and_rebuild(&mut core, &frame));
        assert_eq!(core.cursor_grid(), 4);
        assert_eq!(core.cursor_row(), 2);
        assert_eq!(core.cursor_col(), 3);
        assert_eq!(core.layer_count(), 3);
        assert_eq!(core.layer_grid_id(0), 1);
        assert_eq!(core.layer_kind(0), 0); // root
        assert_eq!(core.layer_kind(1), 1); // split
        assert_eq!(core.layer_kind(2), 1); // split

        assert!(core.grid_row_text(2, 0).starts_with("LEFT"));
        assert!(core.grid_row_text(4, 0).starts_with("RIGHT"));
        assert!(core.row_text(0).contains("LEFT"));
        assert!(core.row_text(0).contains("RIGHT"));

        // Verify exact pixel clip rect for right split at col 41
        let right_idx = if core.layer_grid_id(1) == 4 { 1 } else { 2 };
        assert!((core.layer_clip_x(right_idx) - 41.0 * cw).abs() < 0.01);
        assert!((core.layer_clip_w(right_idx) - 39.0 * cw).abs() < 0.01);
        assert!((core.layer_clip_h(right_idx) - 22.0 * ch).abs() < 0.01);
        assert!(core.layer_glyph_count(right_idx) >= 5);

        // Hit-test inside left split, separator on grid 1, and right split
        let hit_left = core.hit_test(5.0 * cw + 1.0, 2.0 * ch + 1.0);
        assert_eq!((hit_left.grid_id, hit_left.row, hit_left.col), (2, 2, 5));

        let hit_sep = core.hit_test(40.0 * cw + 1.0, 5.0 * ch + 1.0);
        assert_eq!((hit_sep.grid_id, hit_sep.row, hit_sep.col), (1, 5, 40));

        let hit_right = core.hit_test(43.0 * cw + 1.0, 1.0 * ch + 1.0);
        assert_eq!((hit_right.grid_id, hit_right.row, hit_right.col), (4, 1, 2));
    }

    #[test]
    fn decodes_win_float_pos_all_anchors_zindex_clamping_and_focusable_hittest() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        let cw = core.cell_width();
        let ch = core.cell_height();

        let frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(80), Value::from(24)]),
                Value::Array(vec![Value::from(2), Value::from(80), Value::from(22)]),
                Value::Array(vec![Value::from(10), Value::from(10), Value::from(4)]),
                Value::Array(vec![Value::from(11), Value::from(10), Value::from(4)]),
                Value::Array(vec![Value::from(12), Value::from(10), Value::from(4)]),
                Value::Array(vec![Value::from(13), Value::from(10), Value::from(4)]),
            ]),
            Value::Array(vec![
                Value::from("win_pos"),
                Value::Array(vec![
                    Value::from(2),
                    ext_win(1000),
                    Value::from(0),
                    Value::from(0),
                    Value::from(80),
                    Value::from(22),
                ]),
            ]),
            // NW anchor at (5, 10) -> top-left (5, 10), zindex 60, focusable true
            Value::Array(vec![
                Value::from("win_float_pos"),
                Value::Array(vec![
                    Value::from(10),
                    ext_win(1010),
                    Value::from("NW"),
                    Value::from(2),
                    Value::from(5.0),
                    Value::from(10.0),
                    Value::from(true),
                    Value::from(60),
                ]),
                // NE anchor at (5, 30) with width 10 -> top-left (5, 20), zindex 40, focusable true
                Value::Array(vec![
                    Value::from(11),
                    ext_win(1011),
                    Value::from("NE"),
                    Value::from(2),
                    Value::from(5.0),
                    Value::from(30.0),
                    Value::from(true),
                    Value::from(40),
                ]),
                // SW anchor at (10, 12) with height 4 -> top-left (6, 12), zindex 80, focusable FALSE (click-through)
                Value::Array(vec![
                    Value::from(12),
                    ext_win(1012),
                    Value::from("SW"),
                    Value::from(2),
                    Value::from(10.0),
                    Value::from(12.0),
                    Value::from(false),
                    Value::from(80),
                ]),
                // SE anchor at (26, 82) -> top-left (22, 72) clamped to max (20, 70), zindex 50
                Value::Array(vec![
                    Value::from(13),
                    ext_win(1013),
                    Value::from("SE"),
                    Value::from(1),
                    Value::from(26.0),
                    Value::from(82.0),
                    Value::from(true),
                    Value::from(50),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);

        assert!(process_and_rebuild(&mut core, &frame));
        // Layers: root(1), split(2), then floats sorted by zindex: 11(40), 13(50), 10(60), 12(80)
        assert_eq!(core.layer_count(), 6);
        assert_eq!(core.layer_grid_id(2), 11);
        assert_eq!(core.layer_grid_id(3), 13);
        assert_eq!(core.layer_grid_id(4), 10);
        assert_eq!(core.layer_grid_id(5), 12);
        assert!(core.layer_is_floating(2));
        assert!(!core.layer_focusable(5));

        // Verify NW(10), NE(11), SW(12), SE(13 clamped) positions
        assert!((core.layer_grid_row(4) - 5.0).abs() < 0.01);
        assert!((core.layer_grid_col(4) - 10.0).abs() < 0.01);
        assert!((core.layer_grid_row(2) - 5.0).abs() < 0.01);
        assert!((core.layer_grid_col(2) - 20.0).abs() < 0.01);
        assert!((core.layer_grid_row(5) - 6.0).abs() < 0.01);
        assert!((core.layer_grid_col(5) - 12.0).abs() < 0.01);
        assert!((core.layer_grid_row(3) - 20.0).abs() < 0.01);
        assert!((core.layer_grid_col(3) - 70.0).abs() < 0.01);

        // Hit-test at (row=6, col=13): covered by non-focusable float 12 (z=80) AND focusable float 10 (z=60).
        // Must pass through float 12 and hit float 10 at local (1, 3).
        let hit = core.hit_test(13.0 * cw + 1.0, 6.0 * ch + 1.0);
        assert_eq!((hit.grid_id, hit.row, hit.col, hit.is_floating), (10, 1, 3, true));
    }

    #[test]
    fn decodes_msg_set_pos_win_hide_win_close_win_external_pos_win_viewport_and_grid_destroy() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);

        let frame1 = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(80), Value::from(24)]),
                Value::Array(vec![Value::from(2), Value::from(80), Value::from(22)]),
                Value::Array(vec![Value::from(5), Value::from(20), Value::from(5)]),
                Value::Array(vec![Value::from(6), Value::from(30), Value::from(10)]),
            ]),
            Value::Array(vec![
                Value::from("win_pos"),
                Value::Array(vec![
                    Value::from(2),
                    ext_win(1000),
                    Value::from(0),
                    Value::from(0),
                    Value::from(80),
                    Value::from(22),
                ]),
            ]),
            Value::Array(vec![
                Value::from("win_float_pos"),
                Value::Array(vec![
                    Value::from(5),
                    ext_win(1005),
                    Value::from("NW"),
                    Value::from(1),
                    Value::from(2),
                    Value::from(4),
                    Value::from(true),
                    Value::from(50),
                ]),
            ]),
            Value::Array(vec![
                Value::from("win_external_pos"),
                Value::Array(vec![Value::from(6), ext_win(1006)]),
            ]),
            // Real Neovim emits msg_set_pos without a prior grid_resize for grid 3!
            Value::Array(vec![
                Value::from("msg_set_pos"),
                Value::Array(vec![Value::from(3), Value::from(21), Value::from(true), Value::from(" ")]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(3),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(vec![Value::Array(vec![Value::from("MSG_OK"), Value::from(0)])]),
                ]),
                Value::Array(vec![
                    Value::from(5),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(vec![Value::Array(vec![Value::from("SAVED_FLOAT"), Value::from(0)])]),
                ]),
            ]),
            Value::Array(vec![
                Value::from("win_viewport"),
                Value::Array(vec![
                    Value::from(2),
                    ext_win(1000),
                    Value::from(10),
                    Value::from(32),
                    Value::from(15),
                    Value::from(4),
                    Value::from(200),
                    Value::from(-3),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);

        assert!(process_and_rebuild(&mut core, &frame1));
        // Visible layers: root(1), split(2), float(5, z=50), msg(3, z=200); external(6) is excluded from canvas layers
        assert_eq!(core.layer_count(), 4);
        assert_eq!(core.layer_grid_id(2), 5);
        assert_eq!(core.layer_kind(2), 3); // float
        assert_eq!(core.layer_grid_id(3), 3);
        assert_eq!(core.layer_kind(3), 2); // message
        assert!(core.layer_msg_scrolled(3));
        assert_eq!(core.layer_grid_height(3), 3); // rows 21..24
        assert!(core.grid_row_text(3, 0).starts_with("MSG_OK"));
        let vp = core.state.viewports.get(&2).expect("win_viewport stored");
        assert_eq!((vp.topline, vp.botline, vp.curline, vp.curcol, vp.line_count, vp.scroll_delta), (10, 32, 15, 4, 200, -3));

        // Hide float 5: removed from layers, cell contents retained
        let hide_frame = encode_redraw(vec![
            Value::Array(vec![Value::from("win_hide"), Value::Array(vec![Value::from(5)])]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &hide_frame));
        assert_eq!(core.layer_count(), 3);
        assert!(core.state.grid(5).is_some());
        assert!(core.grid_row_text(5, 0).starts_with("SAVED_FLOAT"));

        // Re-show float 5 via win_float_pos, then close and destroy
        let reshow_frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("win_float_pos"),
                Value::Array(vec![
                    Value::from(5),
                    ext_win(1005),
                    Value::from("NW"),
                    Value::from(1),
                    Value::from(2),
                    Value::from(4),
                    Value::from(true),
                    Value::from(50),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &reshow_frame));
        assert_eq!(core.layer_count(), 4);

        let close_destroy = encode_redraw(vec![
            Value::Array(vec![Value::from("win_close"), Value::Array(vec![Value::from(5)])]),
            Value::Array(vec![Value::from("grid_destroy"), Value::Array(vec![Value::from(5)])]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &close_destroy));
        assert_eq!(core.layer_count(), 3);
        assert!(core.state.grid(5).is_none());

        // prepare_reattach preserves multi-grid layers until next redraw arrives, then clears stale subgrids
        core.prepare_reattach();
        assert_eq!(core.layer_count(), 3);
        let reattach = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(80), Value::from(24)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &reattach));
        assert_eq!(core.layer_count(), 1);
        assert!(core.state.grid(2).is_none());
        assert!(core.state.grid(3).is_none());
        assert!(!core.state.has_unplaced_grids());

        // If reattach receives grid_resize for a subgrid without win_pos, flag unplaced grids
        let reattach_missing_win_pos = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(80), Value::from(24)]),
                Value::Array(vec![Value::from(4), Value::from(80), Value::from(11)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &reattach_missing_win_pos));
        assert!(core.state.has_unplaced_grids());

        // Once win_pos arrives, unplaced flag clears
        let got_win_pos = encode_redraw(vec![
            Value::Array(vec![
                Value::from("win_pos"),
                Value::Array(vec![
                    Value::from(4),
                    ext_win(1004),
                    Value::from(0),
                    Value::from(0),
                    Value::from(80),
                    Value::from(11),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &got_win_pos));
        assert!(!core.state.has_unplaced_grids());
        // Still awaiting grid_line until initial cells arrive for grid 4
        assert!(core.needs_multigrid_resync());
        let got_lines = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(4),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(text_cells("OK")),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &got_lines));
        assert!(!core.needs_multigrid_resync());

        // Second concurrent UI client attaching may receive grid_resize + grid_cursor_goto
        // for active window grid 2 before win_pos or grid_line arrive.
        core.state.reset_for_resync();
        let concurrent_attach = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(2), Value::from(80), Value::from(23)]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(2), Value::from(0), Value::from(0)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &concurrent_attach));
        assert!(core.needs_multigrid_resync());
    }

    #[test]
    fn exposes_layer_window_mapping_viewport_scroll_and_margins_for_images() {
        let mut core = WebNvimCore::new(14.0, 1.25, 2.0);
        let cw = core.cell_width();
        let ch = core.cell_height();

        let frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(80), Value::from(24)]),
                Value::Array(vec![Value::from(2), Value::from(40), Value::from(22)]),
                Value::Array(vec![Value::from(5), Value::from(20), Value::from(8)]),
            ]),
            Value::Array(vec![
                Value::from("win_pos"),
                Value::Array(vec![
                    Value::from(2),
                    ext_win(1000),
                    Value::from(0),
                    Value::from(10),
                    Value::from(40),
                    Value::from(22),
                ]),
            ]),
            Value::Array(vec![
                Value::from("win_float_pos"),
                Value::Array(vec![
                    Value::from(5),
                    ext_win(1005),
                    Value::from("NW"),
                    Value::from(2),
                    Value::from(3.0),
                    Value::from(4.0),
                    Value::from(true),
                    Value::from(50),
                ]),
            ]),
            Value::Array(vec![
                Value::from("win_viewport"),
                Value::Array(vec![
                    Value::from(2),
                    ext_win(1000),
                    Value::from(12),
                    Value::from(34),
                    Value::from(18),
                    Value::from(2),
                    Value::from(150),
                    Value::from(4),
                ]),
            ]),
            Value::Array(vec![
                Value::from("win_viewport_margins"),
                Value::Array(vec![
                    Value::from(5),
                    ext_win(1005),
                    Value::from(1),
                    Value::from(1),
                    Value::from(1),
                    Value::from(1),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);

        assert!(process_and_rebuild(&mut core, &frame));
        assert_eq!(core.grid_for_win(1000), 2);
        assert_eq!(core.grid_for_win(1005), 5);
        assert_eq!(core.grid_for_win(9999), 0);

        // Layer 1 is split grid 2
        assert_eq!(core.layer_grid_id(1), 2);
        assert_eq!(core.layer_win_id(1), 1000);
        assert!((core.layer_origin_x(1) - 10.0 * cw).abs() < 0.01);
        assert!((core.layer_origin_y(1) - 0.0).abs() < 0.01);
        assert!(core.layer_has_viewport(1));
        assert_eq!(core.layer_viewport_topline(1), 12);
        let vp = core.state.viewports.get(&2).expect("viewport stored for grid 2");
        assert_eq!(vp.botline, 34);
        assert_eq!(vp.line_count, 150);
        assert_eq!(vp.scroll_delta, 4);

        // Layer 2 is float grid 5 at (3, 10 + 4 = 14) with 1-cell border margins
        assert_eq!(core.layer_grid_id(2), 5);
        assert_eq!(core.layer_win_id(2), 1005);
        assert!((core.layer_origin_x(2) - 14.0 * cw).abs() < 0.01);
        assert!((core.layer_origin_y(2) - 3.0 * ch).abs() < 0.01);
        assert!(!core.layer_has_viewport(2));
        assert_eq!(core.layer_margin_top(2), 1);
        assert_eq!(core.layer_margin_bottom(2), 1);
        assert_eq!(core.layer_margin_left(2), 1);
        assert_eq!(core.layer_margin_right(2), 1);
    }

    #[test]
    fn per_window_scroll_spring_interpolates_without_double_counting_or_shifting_neighbors() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        let cw = core.cell_width();
        let ch = core.cell_height();

        let setup = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(80), Value::from(24)]),
                Value::Array(vec![Value::from(2), Value::from(40), Value::from(22)]),
                Value::Array(vec![Value::from(4), Value::from(39), Value::from(22)]),
            ]),
            Value::Array(vec![
                Value::from("win_pos"),
                Value::Array(vec![
                    Value::from(2),
                    ext_win(1000),
                    Value::from(0),
                    Value::from(0),
                    Value::from(40),
                    Value::from(22),
                ]),
                Value::Array(vec![
                    Value::from(4),
                    ext_win(1001),
                    Value::from(0),
                    Value::from(41),
                    Value::from(39),
                    Value::from(22),
                ]),
            ]),
            Value::Array(vec![
                Value::from("win_viewport_margins"),
                Value::Array(vec![
                    Value::from(2),
                    ext_win(1000),
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::from(0),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(2),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(text_cells("WINBAR")),
                ]),
                Value::Array(vec![
                    Value::from(2),
                    Value::from(2),
                    Value::from(0),
                    Value::Array(text_cells("SCROLLED")),
                ]),
                Value::Array(vec![
                    Value::from(4),
                    Value::from(2),
                    Value::from(0),
                    Value::Array(text_cells("NEIGHBOR")),
                ]),
            ]),
            Value::Array(vec![
                Value::from("win_viewport"),
                Value::Array(vec![
                    Value::from(2),
                    ext_win(1000),
                    Value::from(10),
                    Value::from(31),
                    Value::from(12),
                    Value::from(0),
                    Value::from(100),
                    Value::from(0),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &setup));
        assert!(!core.has_active_animations());

        let left_idx = (0..core.layer_count())
            .find(|&i| core.layer_grid_id(i) == 2)
            .expect("left layer");
        let right_idx = (0..core.layer_count())
            .find(|&i| core.layer_grid_id(i) == 4)
            .expect("right layer");
        let left_clip = (
            core.layer_clip_x(left_idx),
            core.layer_clip_y(left_idx),
            core.layer_clip_w(left_idx),
            core.layer_clip_h(left_idx),
        );
        let right_clip = (
            core.layer_clip_x(right_idx),
            core.layer_clip_y(right_idx),
            core.layer_clip_w(right_idx),
            core.layer_clip_h(right_idx),
        );

        let right_glyph_start = core.layer_glyph_start(right_idx) as usize;
        let right_glyph_count = core.layer_glyph_count(right_idx) as usize;
        let baseline_right_ys: Vec<f32> = (0..right_glyph_count)
            .map(|k| core.buffers.glyph_instances[(right_glyph_start + k) * GLYPH_STRIDE_FLOATS + 1])
            .collect();

        // Capture winbar row 0 glyph Y before scroll
        let left_glyph_start_before = core.layer_glyph_start(left_idx) as usize;
        let winbar_y_before =
            core.buffers.glyph_instances[left_glyph_start_before * GLYPH_STRIDE_FLOATS + 1];

        // Emit BOTH grid_scroll (+2) and win_viewport (scroll_delta=+2) in one flush: must NOT double-count!
        let scroll_frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_scroll"),
                Value::Array(vec![
                    Value::from(2),
                    Value::from(1),
                    Value::from(22),
                    Value::from(0),
                    Value::from(40),
                    Value::from(2),
                    Value::from(0),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(2),
                    Value::from(2),
                    Value::from(0),
                    Value::Array(text_cells("NEWTEXT")),
                ]),
            ]),
            Value::Array(vec![
                Value::from("win_viewport"),
                Value::Array(vec![
                    Value::from(2),
                    ext_win(1000),
                    Value::from(12),
                    Value::from(33),
                    Value::from(14),
                    Value::from(0),
                    Value::from(100),
                    Value::from(2),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &scroll_frame));
        assert!(core.has_active_animations());
        assert!((core.grid_scroll_offset_px(2) - 2.0 * ch).abs() < 0.05);
        assert_eq!(core.grid_scroll_offset_px(4), 0.0);

        // Clip rects stay completely unchanged
        assert_eq!(
            (
                core.layer_clip_x(left_idx),
                core.layer_clip_y(left_idx),
                core.layer_clip_w(left_idx),
                core.layer_clip_h(left_idx),
            ),
            left_clip
        );
        assert_eq!(
            (
                core.layer_clip_x(right_idx),
                core.layer_clip_y(right_idx),
                core.layer_clip_w(right_idx),
                core.layer_clip_h(right_idx),
            ),
            right_clip
        );

        // Step one frame (~16ms) -> sub-cell interpolation without shifting neighbor or winbar margin
        assert!(core.step_animations(0.016));
        let mid_off = core.grid_scroll_offset_px(2);
        assert!(mid_off > 0.1 && mid_off < 2.0 * ch);
        assert_eq!(core.grid_scroll_offset_px(4), 0.0);

        // Neighbor split glyphs remain completely unshifted
        let right_start_mid = core.layer_glyph_start(right_idx) as usize;
        let right_count_mid = core.layer_glyph_count(right_idx) as usize;
        let mid_right_ys: Vec<f32> = (0..right_count_mid)
            .map(|k| core.buffers.glyph_instances[(right_start_mid + k) * GLYPH_STRIDE_FLOATS + 1])
            .collect();
        assert_eq!(mid_right_ys, baseline_right_ys);

        // Left split winbar (row 0, non-scrolling top margin) glyph Y remains unshifted;
        // scrolled glyphs shift by +mid_off
        let left_start_mid = core.layer_glyph_start(left_idx) as usize;
        let left_count_mid = core.layer_glyph_count(left_idx) as usize;
        let left_ys: Vec<(f32, f32)> = (0..left_count_mid)
            .map(|k| {
                let base = (left_start_mid + k) * GLYPH_STRIDE_FLOATS;
                (
                    core.buffers.glyph_instances[base],
                    core.buffers.glyph_instances[base + 1],
                )
            })
            .collect();
        assert!(left_ys.iter().any(|&(_, y)| (y - winbar_y_before).abs() < 0.01));
        assert!(left_ys
            .iter()
            .any(|&(x, y)| x < 40.0 * cw && y > 2.0 * ch + mid_off * 0.5));

        // Step to convergence: monotonic decay without overshoot, settles to exact 0.0 with zero jitter
        let mut prev = mid_off;
        for _ in 0..120 {
            core.step_animations(0.016);
            let cur = core.grid_scroll_offset_px(2);
            assert!(cur >= 0.0, "scroll offset overshot negative: {cur}");
            assert!(cur <= prev + 1e-5, "scroll offset oscillated: prev={prev} cur={cur}");
            prev = cur;
            if !core.has_active_animations() {
                break;
            }
        }
        assert!(!core.has_active_animations());
        assert_eq!(core.grid_scroll_offset_px(2), 0.0);
        assert!(!core.step_animations(0.016));
        assert_eq!(core.grid_scroll_offset_px(2), 0.0);
    }

    #[test]
    fn cursor_spring_converges_across_block_vertical_and_horizontal_modes_without_overshoot() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        core.set_animation_prefs(true, true);
        let cw = core.cell_width();
        let ch = core.cell_height();

        let setup = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(40), Value::from(12)]),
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
                        Value::Map(vec![
                            (Value::from("name"), Value::from("cmdline_normal")),
                            (Value::from("cursor_shape"), Value::from("horizontal")),
                            (Value::from("cell_percentage"), Value::from(20)),
                        ]),
                    ]),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(0), Value::from(0)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &setup));
        assert!(!core.has_active_animations());
        assert!((core.cursor_anim_x() - 0.0).abs() < 1e-4);

        // Move horizontally in Normal (Block) mode to (row 0, col 20)
        let move_block = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(0), Value::from(20)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &move_block));
        assert!(core.has_active_animations());
        assert!(core.is_cursor_animating());
        assert_eq!(core.cursor_shape(), 0);

        core.step_animations(0.016);
        let mid_x = core.cursor_anim_x();
        assert!(mid_x > 0.0 && mid_x < 20.0 * cw);
        assert!((core.cursor_anim_y() - 0.0).abs() < 1e-4);
        // Leading right edge moves ahead of trailing left edge, elongating cursor trail width > cw
        assert!(core.cursor_anim_w() > cw + 0.5);

        for _ in 0..120 {
            core.step_animations(0.016);
            assert!(core.cursor_anim_x() <= 20.0 * cw + 0.01);
            if !core.has_active_animations() {
                break;
            }
        }
        assert!(!core.has_active_animations());
        assert!((core.cursor_anim_x() - 20.0 * cw).abs() < 1e-4);
        assert!((core.cursor_anim_y() - 0.0).abs() < 1e-4);
        assert!((core.cursor_anim_w() - cw).abs() < 1e-4);
        assert!((core.cursor_anim_h() - ch).abs() < 1e-4);

        // Switch to Insert (Vertical) mode at same cell -> width smoothly shrinks
        let to_insert = encode_redraw(vec![
            Value::Array(vec![
                Value::from("mode_change"),
                Value::Array(vec![Value::from("insert"), Value::from(1)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &to_insert));
        assert!(core.has_active_animations());
        assert_eq!(core.cursor_shape(), 1);
        let target_vert_w = (cw * 0.25).max(2.0);
        core.step_animations(0.016);
        assert!(core.cursor_anim_w() > target_vert_w && core.cursor_anim_w() < cw);
        for _ in 0..120 {
            core.step_animations(0.016);
            if !core.has_active_animations() {
                break;
            }
        }
        assert!(!core.has_active_animations());
        assert!((core.cursor_anim_w() - target_vert_w).abs() < 1e-4);
        assert!((core.cursor_anim_h() - ch).abs() < 1e-4);

        // Switch to Command (Horizontal) mode at (row 11, col 2): cross-line jump snaps immediately
        let to_cmd = encode_redraw(vec![
            Value::Array(vec![
                Value::from("mode_change"),
                Value::Array(vec![Value::from("cmdline_normal"), Value::from(2)]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(11), Value::from(2)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &to_cmd));
        assert!(!core.has_active_animations());
        assert_eq!(core.cursor_shape(), 2);
        let target_horiz_h = (ch * 0.20).max(2.0);
        let target_horiz_y = 11.0 * ch + ch - target_horiz_h;
        assert!((core.cursor_anim_x() - 2.0 * cw).abs() < 1e-4);
        assert!((core.cursor_anim_y() - target_horiz_y).abs() < 1e-4);
        assert!((core.cursor_anim_w() - cw).abs() < 1e-4);
        assert!((core.cursor_anim_h() - target_horiz_h).abs() < 1e-4);

        // Horizontal movement along the command line still animates smoothly
        let cmd_right = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(11), Value::from(12)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &cmd_right));
        assert!(core.has_active_animations());
        for _ in 0..120 {
            core.step_animations(0.016);
            if !core.has_active_animations() {
                break;
            }
        }
        assert!(!core.has_active_animations());
        assert!((core.cursor_anim_x() - 12.0 * cw).abs() < 1e-4);
        assert!((core.cursor_anim_y() - target_horiz_y).abs() < 1e-4);
        assert!((core.cursor_anim_w() - cw).abs() < 1e-4);
        assert!((core.cursor_anim_h() - target_horiz_h).abs() < 1e-4);
    }

    #[test]
    fn disabling_animations_snaps_immediately_with_zero_active_frames() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        core.set_animation_prefs(true, true);
        let cw = core.cell_width();
        let ch = core.cell_height();

        let setup = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(40), Value::from(12)]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(8), Value::from(0)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &setup));

        // Trigger active scroll and horizontal cursor animation simultaneously
        let animate = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_scroll"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(12),
                    Value::from(0),
                    Value::from(40),
                    Value::from(3),
                    Value::from(0),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(5), Value::from(15)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &animate));
        assert!(core.has_active_animations());
        assert!(core.is_cursor_animating());
        assert!((core.grid_scroll_offset_px(1) - 3.0 * ch).abs() < 0.05);

        // Disabling immediately snaps mid-flight springs to exact target
        core.set_animation_prefs(false, false);
        assert!(!core.has_active_animations());
        assert!(!core.is_cursor_animating());
        assert_eq!(core.grid_scroll_offset_px(1), 0.0);
        assert!((core.cursor_anim_x() - 15.0 * cw).abs() < 1e-4);
        assert!((core.cursor_anim_y() - 5.0 * ch).abs() < 1e-4);

        // Subsequent scrolls and cursor moves while disabled snap in a single step
        let move_while_disabled = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_scroll"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(12),
                    Value::from(0),
                    Value::from(40),
                    Value::from(-2),
                    Value::from(0),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(2), Value::from(4)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &move_while_disabled));
        assert!(!core.has_active_animations());
        assert_eq!(core.grid_scroll_offset_px(1), 0.0);
        assert!((core.cursor_anim_x() - 4.0 * cw).abs() < 1e-4);
        assert!((core.cursor_anim_y() - 2.0 * ch).abs() < 1e-4);
    }

    #[test]
    fn missing_cursor_grid_clears_active_cursor_spring_without_stuck_animation() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        core.set_animation_prefs(true, true);

        let setup = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(80), Value::from(24)]),
                Value::Array(vec![Value::from(5), Value::from(20), Value::from(4)]),
            ]),
            Value::Array(vec![
                Value::from("win_float_pos"),
                Value::Array(vec![
                    Value::from(5),
                    ext_win(1005),
                    Value::from("NW"),
                    Value::from(1),
                    Value::from(2.0),
                    Value::from(4.0),
                    Value::from(true),
                    Value::from(50),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(5), Value::from(0), Value::from(0)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &setup));

        // Start a cursor animation inside float grid 5 (same row -> horizontal trail)
        let move_in_float = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(5), Value::from(0), Value::from(12)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &move_in_float));
        assert!(core.has_active_animations());
        assert!(core.is_cursor_animating());

        // Case 1: direct state removal (without redraw flush) while cursor spring is mid-flight
        core.state.placements.remove(&5);
        assert!(core.step_animations(0.016));
        assert!(!core.has_active_animations());
        assert!(!core.is_cursor_animating());
        assert!(!core.step_animations(0.016));

        // Case 2: win_hide on active cursor grid during flush clears active cursor spring immediately
        let reshow_and_move = encode_redraw(vec![
            Value::Array(vec![
                Value::from("win_float_pos"),
                Value::Array(vec![
                    Value::from(5),
                    ext_win(1005),
                    Value::from("NW"),
                    Value::from(1),
                    Value::from(2.0),
                    Value::from(4.0),
                    Value::from(true),
                    Value::from(50),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(5), Value::from(0), Value::from(0)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &reshow_and_move));

        let move_then_hide = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(5), Value::from(0), Value::from(10)]),
            ]),
            Value::Array(vec![Value::from("win_hide"), Value::Array(vec![Value::from(5)])]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &move_then_hide));
        assert!(!core.has_active_animations());
        assert!(!core.is_cursor_animating());
    }

    #[test]
    fn stalled_frame_step_of_one_second_settles_scroll_and_cursor_springs() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        core.set_animation_prefs(true, true);
        let cw = core.cell_width();
        let ch = core.cell_height();

        let setup = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(60), Value::from(20)]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(14), Value::from(0)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &setup));
        assert!(!core.has_active_animations());

        // Trigger both smooth scroll (+6 lines) and horizontal cursor spring animations simultaneously
        // (cursor row shifts from 14 to 8 so screen y stays at 14*ch while x animates 0 -> 35*cw).
        let animate = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_scroll"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(20),
                    Value::from(0),
                    Value::from(60),
                    Value::from(6),
                    Value::from(0),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(8), Value::from(35)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &animate));
        assert!(core.has_active_animations());
        assert!(core.is_cursor_animating());
        assert!((core.grid_scroll_offset_px(1) - 6.0 * ch).abs() < 0.05);

        // A decisive 1.0s settle step (passed on stalled frames > 2.0s) settles all active springs cleanly.
        assert!(core.step_animations(1.0));
        assert!(!core.has_active_animations());
        assert!(!core.is_cursor_animating());
        assert_eq!(core.grid_scroll_offset_px(1), 0.0);
        assert!((core.cursor_anim_x() - 35.0 * cw).abs() < 1e-4);
        assert!((core.cursor_anim_y() - 8.0 * ch).abs() < 1e-4);
        assert!((core.cursor_anim_x() - core.cursor_target_x()).abs() < 1e-4);
        assert!((core.cursor_anim_y() - core.cursor_target_y()).abs() < 1e-4);
        assert!((core.cursor_anim_w() - core.cursor_target_w()).abs() < 1e-4);
        assert!((core.cursor_anim_h() - core.cursor_target_h()).abs() < 1e-4);
        assert!(!core.step_animations(1.0));
    }

    #[test]
    fn float_layer_emits_single_bg_quad_per_cell_without_overlapping_backdrop() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        let cw = core.cell_width();
        let ch = core.cell_height();

        let setup = encode_redraw(vec![
            Value::Array(vec![
                Value::from("default_colors_set"),
                Value::Array(vec![
                    Value::from(0xFF_FF_FF),
                    Value::from(0x10_00_00), // distinct red default_bg
                    Value::from(0xFF_FF_FF),
                ]),
            ]),
            Value::Array(vec![
                Value::from("hl_attr_define"),
                Value::Array(vec![
                    Value::from(10),
                    Value::Map(vec![(Value::from("background"), Value::from(0x00_20_80))]),
                    Value::Map(vec![]),
                    Value::Array(vec![]),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(40), Value::from(16)]),
                Value::Array(vec![Value::from(5), Value::from(6), Value::from(4)]),
            ]),
            Value::Array(vec![
                Value::from("win_float_pos"),
                Value::Array(vec![
                    Value::from(5),
                    ext_win(1005),
                    Value::from("NW"),
                    Value::from(1),
                    Value::from(2.0),
                    Value::from(4.0),
                    Value::from(true),
                    Value::from(50),
                ]),
            ]),
            Value::Array(vec![
                Value::from("win_viewport_margins"),
                Value::Array(vec![
                    Value::from(5),
                    ext_win(1005),
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::from(0),
                ]),
            ]),
            // Row 0 (margin row): hl_id = 10 (NormalFloat)
            // Row 1: first 3 cells hl_id = 10, remaining 3 cells hl_id = 0 (default_bg)
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(5),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(vec![
                        Value::Array(vec![Value::from("M"), Value::from(10), Value::from(6)]),
                    ]),
                ]),
                Value::Array(vec![
                    Value::from(5),
                    Value::from(1),
                    Value::from(0),
                    Value::Array(vec![
                        Value::Array(vec![Value::from("A"), Value::from(10), Value::from(3)]),
                        Value::Array(vec![Value::from("B"), Value::from(0), Value::from(3)]),
                    ]),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &setup));

        let float_idx = (0..core.layer_count())
            .find(|&i| core.layer_grid_id(i) == 5)
            .expect("float layer present");
        let bg_start = core.layer_bg_start(float_idx) as usize;
        let bg_count = core.layer_bg_count(float_idx) as usize;
        assert_eq!(
            bg_count,
            6 * 4,
            "float must emit exactly one bg quad per covered cell (no extra full-layer backdrop quad)"
        );

        let quads = &core.buffers.bg_instances[bg_start * 8..(bg_start + bg_count) * 8];
        // Verify no full-layer backdrop quad (6*cw by 4*ch) exists in the float's bg instances
        let (quad_chunks, quad_rem) = quads.as_chunks::<QUAD_STRIDE_FLOATS>();
        assert!(quad_rem.is_empty());
        for q in quad_chunks {
            assert!(
                (q[2] - cw).abs() < 0.01 && (q[3] - ch).abs() < 0.01,
                "float quad must be single-cell sized, got {}x{}",
                q[2],
                q[3]
            );
        }
        // Row 0 margin cell (0, 0) has NormalFloat color (0x00, 0x20, 0x80), NOT default_bg
        let first = &quads[0..8];
        assert!(first[4] < 0.01 && (first[5] - 0x20 as f32 / 255.0).abs() < 0.01);

        // Also trigger an active scroll on the float (so has_margins == true) and confirm still 24 quads
        let scroll = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_scroll"),
                Value::Array(vec![
                    Value::from(5),
                    Value::from(1),
                    Value::from(4),
                    Value::from(0),
                    Value::from(6),
                    Value::from(1),
                    Value::from(0),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &scroll));
        let float_idx = (0..core.layer_count())
            .find(|&i| core.layer_grid_id(i) == 5)
            .expect("float layer present during scroll");
        assert_eq!(core.layer_bg_count(float_idx) as usize, 6 * 4);
    }

    #[test]
    fn message_and_float_layers_sort_and_hittest_by_zindex() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        let cw = core.cell_width();
        let ch = core.cell_height();

        let frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(80), Value::from(24)]),
                Value::Array(vec![Value::from(2), Value::from(80), Value::from(22)]),
                Value::Array(vec![Value::from(10), Value::from(30), Value::from(6)]),
                Value::Array(vec![Value::from(11), Value::from(10), Value::from(4)]),
            ]),
            Value::Array(vec![
                Value::from("win_pos"),
                Value::Array(vec![
                    Value::from(2),
                    ext_win(1000),
                    Value::from(0),
                    Value::from(0),
                    Value::from(80),
                    Value::from(22),
                ]),
            ]),
            // Float 10 (zindex=50) covers rows 18..24, cols 0..30
            Value::Array(vec![
                Value::from("win_float_pos"),
                Value::Array(vec![
                    Value::from(10),
                    ext_win(1010),
                    Value::from("NW"),
                    Value::from(1),
                    Value::from(18.0),
                    Value::from(0.0),
                    Value::from(true),
                    Value::from(50),
                ]),
                // Float 11 (zindex=250) covers rows 20..24, cols 20..30
                Value::Array(vec![
                    Value::from(11),
                    ext_win(1011),
                    Value::from("NW"),
                    Value::from(1),
                    Value::from(20.0),
                    Value::from(20.0),
                    Value::from(true),
                    Value::from(250),
                ]),
            ]),
            // Message 3 at row 21 (default zindex=200) covers rows 21..24, cols 0..80
            Value::Array(vec![
                Value::from("msg_set_pos"),
                Value::Array(vec![Value::from(3), Value::from(21), Value::from(true), Value::from(" ")]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &frame));

        // Expected back-to-front order:
        // Root(1) -> Split(2) -> Float(10, z=50) -> Message(3, z=200) -> Float(11, z=250)
        assert_eq!(core.layer_count(), 5);
        assert_eq!(core.layer_grid_id(0), 1);
        assert_eq!(core.layer_grid_id(1), 2);
        assert_eq!(core.layer_grid_id(2), 10);
        assert_eq!(core.layer_grid_id(3), 3);
        assert_eq!(core.layer_grid_id(4), 11);

        // Hit-test inside Float(10, z=50) AND Message(3, z=200), outside Float(11):
        // (row 22, col 5) must hit Message(3), NOT Float(10)!
        let hit_msg = core.hit_test(5.0 * cw + 1.0, 22.0 * ch + 1.0);
        assert_eq!((hit_msg.grid_id, hit_msg.row, hit_msg.col, hit_msg.is_floating), (3, 1, 5, false));

        // Hit-test inside Float(11, z=250) AND Message(3, z=200):
        // (row 22, col 24) must hit Float(11)!
        let hit_top_float = core.hit_test(24.0 * cw + 1.0, 22.0 * ch + 1.0);
        assert_eq!(
            (hit_top_float.grid_id, hit_top_float.row, hit_top_float.col, hit_top_float.is_floating),
            (11, 2, 4, true)
        );
    }

    #[test]
    fn set_metrics_skips_buffer_rebuild_on_noop_and_rebuilds_on_change() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        let frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(10), Value::from(4)]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(vec![Value::Array(vec![Value::from("X"), Value::from(0)])]),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &frame));
        assert!(!core.buffers.bg_instances.is_empty());

        // Clear instance buffer and dirty flag to observe whether `set_metrics` triggers a rebuild.
        core.buffers.bg_instances.clear();
        core.clear_atlas_dirty();

        // Identical metrics must be a no-op: no atlas reset, no buffer rebuild.
        core.set_metrics(14.0, 1.25, 1.0);
        assert!(core.buffers.bg_instances.is_empty());
        assert!(!core.atlas_dirty());

        // Changed metrics must reset the atlas and rebuild buffers.
        core.set_metrics(16.0, 1.25, 1.0);
        assert!(!core.buffers.bg_instances.is_empty());
        assert!(core.atlas_dirty());
    }

    #[test]
    fn cursor_animation_defaults_off_and_vertical_line_jumps_snap_when_enabled() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        assert!(!core.cursor_animation_enabled());
        assert!(core.smooth_scroll_enabled());

        let cw = core.cell_width();
        let ch = core.cell_height();

        let setup = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(40), Value::from(12)]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(0), Value::from(2)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &setup));

        // Same-line move with default cursor_animation == false snaps immediately
        let same_row_default = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(0), Value::from(20)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &same_row_default));
        assert!(!core.is_cursor_animating());
        assert!((core.cursor_anim_x() - 20.0 * cw).abs() < 1e-4);

        // Enable cursor_animation: same-line move animates horizontally
        core.set_animation_prefs(true, true);
        let same_row_anim = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(0), Value::from(4)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &same_row_anim));
        assert!(core.is_cursor_animating());
        core.step_animations(0.016);
        assert!(core.cursor_anim_x() > 4.0 * cw && core.cursor_anim_x() < 20.0 * cw);

        // Cross-line vertical jump (>= 0.5 * ch) snaps immediately even with cursor_animation == true
        let vertical_jump = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(5), Value::from(15)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &vertical_jump));
        assert!(!core.is_cursor_animating());
        assert!(!core.has_active_animations());
        assert!((core.cursor_anim_x() - 15.0 * cw).abs() < 1e-4);
        assert!((core.cursor_anim_y() - 5.0 * ch).abs() < 1e-4);
    }

    #[test]
    fn dirty_row_cache_skips_unchanged_rows_and_invalidates_on_edits_cursor_scroll_and_hl() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        let setup = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(20), Value::from(10)]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(text_cells("row zero")),
                ]),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(3),
                    Value::from(0),
                    Value::Array(text_cells("row three")),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(3), Value::from(0)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &setup));
        assert_eq!(core.last_shaped_row_count(), 10);

        // No-op flush shapes 0 rows
        let noop_flush = encode_redraw(vec![Value::Array(vec![Value::from("flush")])]);
        assert!(process_and_rebuild(&mut core, &noop_flush));
        assert_eq!(core.last_shaped_row_count(), 0);

        // Single-cell edit on cursor row 3 shapes only 1 row
        let edit_row3 = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(3),
                    Value::from(4),
                    Value::Array(vec![Value::Array(vec![Value::from("X")])]),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &edit_row3));
        assert_eq!(core.last_shaped_row_count(), 1);
        assert!(core.row_text(3).starts_with("row Xhree"));

        // Moving cursor from row 3 to row 4 shapes only 2 rows (old cursor row + new cursor row)
        let move_cursor = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(4), Value::from(2)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &move_cursor));
        assert_eq!(core.last_shaped_row_count(), 2);

        // Scroll animation stepping shifts y without re-shaping rows
        let scroll_frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_scroll"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(10),
                    Value::from(0),
                    Value::from(20),
                    Value::from(1),
                    Value::from(0),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &scroll_frame));
        assert_eq!(core.last_shaped_row_count(), 10);
        // Settle scroll to 0.0 -> rebuild runs with y shifted back, shape_grid_row still skipped
        assert!(core.step_animations(1.0));
        assert_eq!(core.last_shaped_row_count(), 0);

        // Highlight change invalidates all rows
        let hl_change = encode_redraw(vec![
            Value::Array(vec![
                Value::from("default_colors_set"),
                Value::Array(vec![
                    Value::from(0xEE_EE_EE),
                    Value::from(0x22_22_22),
                    Value::from(0xFF_00_FF),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &hl_change));
        assert_eq!(core.last_shaped_row_count(), 10);
    }

    #[test]
    fn dirty_row_cache_invalidates_on_grid_destroy_and_same_id_recreation_before_rebuild() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        // Ensure grid 2 via win_float_pos (row_gen = 1) and write 1 cell on row 0 (row_gen = 2).
        let setup = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(40), Value::from(12)]),
            ]),
            Value::Array(vec![
                Value::from("win_float_pos"),
                Value::Array(vec![
                    Value::from(2),
                    ext_win(1002),
                    Value::from("NW"),
                    Value::from(1),
                    Value::from(1.0),
                    Value::from(1.0),
                    Value::from(true),
                    Value::from(50),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(2),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(vec![Value::Array(vec![Value::from("Q")])]),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &setup));
        assert!(core.buffers.last_shaped_glyphs_for_test().iter().any(|g| {
            g.glyph_id == core.atlas.shape_char_glyph_id('Q')
        }));

        // Destroy grid 2 and recreate grid 2 via grid_resize (same dimensions, untouched row 0 -> row_gen = 2)
        // in one batch before rebuild(). Old cached 'Q' must NOT survive.
        let destroy_and_recreate = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_destroy"),
                Value::Array(vec![Value::from(2)]),
            ]),
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(2), Value::from(40), Value::from(12)]),
            ]),
            Value::Array(vec![
                Value::from("win_float_pos"),
                Value::Array(vec![
                    Value::from(2),
                    ext_win(1003),
                    Value::from("NW"),
                    Value::from(1),
                    Value::from(1.0),
                    Value::from(1.0),
                    Value::from(true),
                    Value::from(50),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &destroy_and_recreate));
        assert!(
            core.buffers.last_shaped_glyphs_for_test().is_empty(),
            "destroyed grid glyphs leaked into recreated same-id grid: {:?}",
            core.buffers.last_shaped_glyphs_for_test()
        );
    }

    #[test]
    fn dirty_row_cache_invalidates_after_shrink_and_grow_resize_before_rebuild() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        // Edit 2 cells on row 5 after resize so row 5 has a higher row_gen than rows 0..5.
        let setup = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(20), Value::from(10)]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(5),
                    Value::from(0),
                    Value::Array(vec![
                        Value::Array(vec![Value::from("A")]),
                        Value::Array(vec![Value::from("B")]),
                    ]),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &setup));
        assert!(!core.buffers.last_shaped_glyphs_for_test().is_empty());

        // Shrink rows to 5 (dropping row 5) and grow back to 10 in one batch before rebuild().
        // Row 5 is newly cleared spaces and must NOT match the old cached row 5.
        let shrink_and_grow = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(20), Value::from(5)]),
            ]),
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(20), Value::from(10)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &shrink_and_grow));
        assert!(
            core.buffers.last_shaped_glyphs_for_test().is_empty(),
            "stale row 5 glyphs survived shrink+grow before rebuild: {:?}",
            core.buffers.last_shaped_glyphs_for_test()
        );
    }

    #[test]
    fn process_rpc_frame_defers_buffer_rebuild_until_rebuild_if_dirty() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        assert!(!core.buffers_dirty());
        assert!(!core.rebuild_if_dirty());

        let initial_glyphs = core.glyph_count();
        let frame1 = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(20), Value::from(6)]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(text_cells("hello")),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        let frame2 = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(1),
                    Value::from(0),
                    Value::Array(text_cells("world")),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);

        assert!(core.process_rpc_frame(&frame1));
        assert!(core.buffers_dirty());
        assert_eq!(core.glyph_count(), initial_glyphs);

        assert!(core.process_rpc_frame(&frame2));
        assert!(core.buffers_dirty());
        assert_eq!(core.glyph_count(), initial_glyphs);

        // Single rebuild coalesces both redraw flushes into one buffers.rebuild() pass.
        assert!(core.rebuild_if_dirty());
        assert!(!core.buffers_dirty());
        assert!(!core.rebuild_if_dirty());
        assert_eq!(core.last_shaped_row_count(), 6);
        assert!(core.glyph_count() >= 10);
        assert!(core.row_text(0).starts_with("hello"));
        assert!(core.row_text(1).starts_with("world"));
    }

    #[test]
    fn mode_id_tracks_mode_transitions_without_string_allocation() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        let initial_id = core.mode_id();
        assert_eq!(core.mode_name(), "normal");

        // Redraw without mode change preserves mode_id.
        let same_mode = encode_redraw(vec![
            Value::Array(vec![
                Value::from("mode_change"),
                Value::Array(vec![Value::from("normal"), Value::from(0)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(core.process_rpc_frame(&same_mode));
        assert_eq!(core.mode_id(), initial_id);

        // Changing mode name increments mode_id even if numeric mode index repeats.
        let to_insert = encode_redraw(vec![
            Value::Array(vec![
                Value::from("mode_change"),
                Value::Array(vec![Value::from("insert"), Value::from(0)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(core.process_rpc_frame(&to_insert));
        let insert_id = core.mode_id();
        assert_ne!(insert_id, initial_id);
        assert_eq!(core.mode_name(), "insert");

        let to_cmdline = encode_redraw(vec![
            Value::Array(vec![
                Value::from("mode_change"),
                Value::Array(vec![Value::from("cmdline_normal"), Value::from(3)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(core.process_rpc_frame(&to_cmdline));
        let cmd_id = core.mode_id();
        assert_ne!(cmd_id, insert_id);
        assert_eq!(core.mode_name(), "cmdline_normal");
    }

    #[test]
    fn step_animations_rebuilds_dirty_buffers_when_called_directly() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        let setup = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(20), Value::from(6)]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(2),
                    Value::from(0),
                    Value::Array(text_cells("scrollme")),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_scroll"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(6),
                    Value::from(0),
                    Value::from(20),
                    Value::from(1),
                    Value::from(0),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(core.process_rpc_frame(&setup));
        assert!(core.buffers_dirty());
        assert!(core.step_animations(0.016));
        assert!(!core.buffers_dirty());
        assert!(core.glyph_count() >= 8);
    }

    #[test]
    fn local_echo_insert_overlay_dotted_underline_batch_confirm_and_row_cache() {
        use crate::primitives::PRIM_UNDERDOTTED;

        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        assert!(core.local_echo_enabled());
        assert!(!core.local_echo_underline());

        let setup = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(20), Value::from(6)]),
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
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(2),
                    Value::from(0),
                    Value::Array(text_cells("hello")),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(2), Value::from(5)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &setup));
        assert_eq!(core.primitive_count(), 0);

        // Predict two typed characters with dotted underline disabled -> 0 primitives, 1 row shaped.
        assert!(core.predict_input("a", 100.0));
        assert!(core.predict_input("b", 110.0));
        assert_eq!(core.pending_prediction_count(), 2);
        assert_eq!(core.cursor_row(), 2);
        assert_eq!(core.cursor_col(), 7);
        assert!(core.row_text(2).starts_with("helloab"));
        assert!(core.grid_row_text(1, 2).starts_with("helloab"));
        assert!(core.state.root_grid().row_text(2).starts_with("hello "));
        assert_eq!(core.state.cursor_col, 5);

        assert!(core.rebuild_if_dirty());
        assert!(core.last_shaped_row_count() <= 2);
        assert_eq!(core.primitive_count(), 0);

        // Enable dotted underline -> emits PRIM_UNDERDOTTED for unconfirmed cols [5..7) without re-shaping.
        core.set_local_echo_prefs(true, true);
        assert!(core.local_echo_underline());
        assert_eq!(core.last_shaped_row_count(), 0);
        let (prims, rem) = core
            .buffers
            .primitive_instances
            .as_chunks::<PRIMITIVE_STRIDE_FLOATS>();
        assert!(rem.is_empty());
        assert_eq!(prims.len(), 1);
        assert!((prims[0][8] - PRIM_UNDERDOTTED).abs() < 1e-4);
        assert!((prims[0][0] - 5.0 * core.cell_width()).abs() < 1e-4);
        assert!((prims[0][2] - 2.0 * core.cell_width()).abs() < 1e-4);

        // Partial confirmation ('a' confirmed, 'b' still pending) -> underline spans only col 6.
        let partial = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(2),
                    Value::from(5),
                    Value::Array(text_cells("a")),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(2), Value::from(6)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &partial));
        assert!(core.last_shaped_row_count() <= 2);
        assert_eq!(core.pending_prediction_count(), 1);
        assert_eq!(core.cursor_col(), 7);
        assert!(core.row_text(2).starts_with("helloab"));
        let (prims2, _) = core
            .buffers
            .primitive_instances
            .as_chunks::<PRIMITIVE_STRIDE_FLOATS>();
        assert_eq!(prims2.len(), 1);
        assert!((prims2[0][0] - 6.0 * core.cell_width()).abs() < 1e-4);
        assert!((prims2[0][2] - core.cell_width()).abs() < 1e-4);

        // Full confirmation ('b' confirmed) -> overlay and dotted underline clear cleanly.
        let confirm = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(2),
                    Value::from(6),
                    Value::Array(text_cells("b")),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(2), Value::from(7)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &confirm));
        assert!(core.last_shaped_row_count() <= 2);
        assert_eq!(core.pending_prediction_count(), 0);
        assert_eq!(core.primitive_count(), 0);
        assert!(core.row_text(2).starts_with("helloab"));

        // Timeout expiry and prepare_reattach clear predictions.
        assert!(core.predict_input("c", 200.0));
        assert_eq!(core.pending_prediction_count(), 1);
        assert!(core.expire_predictions(1800.0));
        assert_eq!(core.pending_prediction_count(), 0);

        assert!(core.predict_input("d", 1900.0));
        assert_eq!(core.pending_prediction_count(), 1);
        core.prepare_reattach();
        assert_eq!(core.pending_prediction_count(), 0);
        assert!(core.rebuild_if_dirty());
    }

    #[test]
    fn local_echo_normal_hjkl_animates_once_and_keeps_shaped_rows_bounded() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        core.set_animation_prefs(true, true);

        let setup = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(20), Value::from(6)]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(text_cells("abcdef")),
                ]),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(1),
                    Value::from(0),
                    Value::Array(text_cells("123456")),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(0), Value::from(1)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &setup));
        assert!(core.step_animations(1.0));

        let cw = core.cell_width();
        let ch = core.cell_height();

        // Speculative 'l' moves cursor horizontally (0,1) -> (0,2) and starts cursor spring.
        assert!(core.predict_input("l", 100.0));
        assert_eq!(core.cursor_row(), 0);
        assert_eq!(core.cursor_col(), 2);
        assert!(core.is_cursor_animating());
        assert!((core.cursor_target_x() - 2.0 * cw).abs() < 1e-4);
        assert!(core.rebuild_if_dirty());
        assert!(core.last_shaped_row_count() <= 2);

        // Settle cursor spring at predicted target (0,2).
        for _ in 0..30 {
            core.step_animations(0.016);
        }
        assert!(!core.is_cursor_animating());
        assert!((core.cursor_anim_x() - 2.0 * cw).abs() < 1e-4);

        // Authoritative confirmation of (0,2) must NOT re-trigger cursor animation!
        let confirm = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(0), Value::from(2)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(process_and_rebuild(&mut core, &confirm));
        assert_eq!(core.pending_prediction_count(), 0);
        assert!(!core.is_cursor_animating());
        assert!((core.cursor_anim_x() - 2.0 * cw).abs() < 1e-4);
        assert!(core.last_shaped_row_count() <= 2);

        // Speculative 'j' moves vertically (0,2) -> (1,2) and shapes at most 2 rows.
        assert!(core.predict_input("j", 200.0));
        assert_eq!(core.cursor_row(), 1);
        assert_eq!(core.cursor_col(), 2);
        assert!(core.rebuild_if_dirty());
        assert!(core.last_shaped_row_count() <= 2);
        assert!((core.cursor_target_y() - ch).abs() < 1e-4);
    }

    #[test]
    fn process_rpc_frame_at_unflushed_sequence_and_flush_time_expiry() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        let setup = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(20), Value::from(6)]),
            ]),
            Value::Array(vec![
                Value::from("mode_change"),
                Value::Array(vec![Value::from("insert"), Value::from(1)]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(text_cells("hello")),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(0), Value::from(5)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(core.process_rpc_frame_at(&setup, 50.0));
        assert!(core.rebuild_if_dirty());

        // 1. Multi-frame confirmation: flushed=false (grid_line) -> flushed=true (cursor_goto + flush).
        assert!(core.predict_input("a", 100.0));
        assert_eq!(core.pending_prediction_count(), 1);
        assert!((core.next_prediction_expiry_ms(100.0) - 1500.0).abs() < 1e-6);
        assert!(core.row_text(0).starts_with("helloa"));

        let part1_unflushed = encode_redraw(vec![Value::Array(vec![
            Value::from("grid_line"),
            Value::Array(vec![
                Value::from(1),
                Value::from(0),
                Value::from(5),
                Value::Array(text_cells("a")),
            ]),
        ])]);
        assert!(!core.process_rpc_frame_at(&part1_unflushed, 110.0));
        // Mid-batch rebuild must not composite stale overlay; cursor remains bounded to EditorState.
        assert!(core.rebuild_if_dirty());
        assert_eq!(core.cursor_col(), 5);

        let part2_flushed = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(0), Value::from(6)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(core.process_rpc_frame_at(&part2_flushed, 120.0));
        assert_eq!(core.pending_prediction_count(), 0);
        assert!(core.rebuild_if_dirty());
        assert!(core.row_text(0).starts_with("helloa"));
        assert_eq!(core.cursor_col(), 6);

        // 2. Unflushed grid_resize shrinking cols must not let rebuild/predict_input use stale overlay.
        assert!(core.predict_input("b", 200.0));
        assert_eq!(core.cursor_col(), 7);
        let resize_unflushed = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(4), Value::from(2)]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(0), Value::from(2)]),
            ]),
        ]);
        assert!(!core.process_rpc_frame_at(&resize_unflushed, 210.0));
        assert!(core.rebuild_if_dirty());
        assert_eq!(core.cols(), 4);
        assert_eq!(core.cursor_col(), 2);
        core.predict_input("c", 215.0);
        assert_eq!(core.pending_prediction_count(), 0);
        assert_eq!(core.cursor_col(), 2);

        let restore_flushed = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(20), Value::from(6)]),
            ]),
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(text_cells("helloa")),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(1), Value::from(0), Value::from(6)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(core.process_rpc_frame_at(&restore_flushed, 220.0));

        // 3. Flush-time expiry with real now_ms on unrelated statusline redraws.
        assert!(core.predict_input("x", 500.0));
        assert_eq!(core.pending_prediction_count(), 1);
        let status_flush = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(5),
                    Value::from(0),
                    Value::Array(text_cells("12:00")),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        // At 1900ms (1400ms elapsed), op remains pending.
        assert!(core.process_rpc_frame_at(&status_flush, 1900.0));
        assert_eq!(core.pending_prediction_count(), 1);
        assert!((core.next_prediction_expiry_ms(1900.0) - 100.0).abs() < 1e-6);

        // At 2050ms (1550ms elapsed), unrelated flush expires the aged op using now_ms!
        assert!(core.process_rpc_frame_at(&status_flush, 2050.0));
        assert_eq!(core.pending_prediction_count(), 0);
        assert_eq!(core.next_prediction_expiry_ms(2050.0), 0.0);

        // 4. Coalesced <Esc> + i in one flush transitions mode_version and lifts suppression.
        assert!(!core.predict_input("<Esc>", 2100.0));
        assert!(!core.predict_input("y", 2110.0)); // suppressed while in-flight
        let esc_and_i = encode_redraw(vec![
            Value::Array(vec![
                Value::from("mode_change"),
                Value::Array(vec![Value::from("normal"), Value::from(0)]),
            ]),
            Value::Array(vec![
                Value::from("mode_change"),
                Value::Array(vec![Value::from("insert"), Value::from(1)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(core.process_rpc_frame_at(&esc_and_i, 2150.0));
        assert!(core.predict_input("z", 2160.0));
        assert_eq!(core.pending_prediction_count(), 1);
    }

    #[test]
    fn hl_attr_blend_sets_float_bg_alpha_and_layer_has_blend_with_row_cache_and_non_float_guards() {
        let mut core = WebNvimCore::new(14.0, 1.25, 1.0);
        core.set_animation_prefs(false, false);

        let frame = encode_redraw(vec![
            Value::Array(vec![
                Value::from("hl_attr_define"),
                Value::Array(vec![
                    Value::from(10),
                    Value::Map(vec![
                        (Value::from("background"), Value::from(0x00_00_E0)),
                        (Value::from("blend"), Value::from(0)),
                    ]),
                ]),
                Value::Array(vec![
                    Value::from(11),
                    Value::Map(vec![
                        (Value::from("background"), Value::from(0x00_00_E0)),
                        (Value::from("blend"), Value::from(25)),
                    ]),
                ]),
                Value::Array(vec![
                    Value::from(12),
                    Value::Map(vec![
                        (Value::from("background"), Value::from(0x00_00_E0)),
                        (Value::from("blend"), Value::from(150)),
                    ]),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_resize"),
                Value::Array(vec![Value::from(1), Value::from(6), Value::from(4)]),
                Value::Array(vec![Value::from(2), Value::from(3), Value::from(2)]),
                Value::Array(vec![Value::from(3), Value::from(3), Value::from(2)]),
            ]),
            Value::Array(vec![
                Value::from("win_float_pos"),
                Value::Array(vec![
                    Value::from(2),
                    Value::from(100),
                    Value::from("NW"),
                    Value::from(1),
                    Value::from(0.0),
                    Value::from(0.0),
                    Value::from(true),
                    Value::from(40),
                ]),
                Value::Array(vec![
                    Value::from(3),
                    Value::from(101),
                    Value::from("NW"),
                    Value::from(1),
                    Value::from(1.0),
                    Value::from(1.0),
                    Value::from(true),
                    Value::from(50),
                ]),
            ]),
            // Root grid 1 uses blended hl 11 + hl 12 on margin/non-float rows: must ignore blend.
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(1),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(vec![
                        Value::Array(vec![Value::from("A"), Value::from(11)]),
                        Value::Array(vec![Value::from("B"), Value::from(12)]),
                    ]),
                ]),
                // Float grid 2 uses blend = 0 (opaque)
                Value::Array(vec![
                    Value::from(2),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(vec![
                        Value::Array(vec![Value::from("O"), Value::from(10), Value::from(3)]),
                    ]),
                ]),
                Value::Array(vec![
                    Value::from(2),
                    Value::from(1),
                    Value::from(0),
                    Value::Array(vec![
                        Value::Array(vec![Value::from("P"), Value::from(10), Value::from(3)]),
                    ]),
                ]),
                // Float grid 3 uses blend = 25 on col 0 and 150 (clamped to 100) on col 1,
                // with static block cursor on grid 3 row 0 col 2.
                Value::Array(vec![
                    Value::from(3),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(vec![
                        Value::Array(vec![Value::from("X"), Value::from(11)]),
                        Value::Array(vec![Value::from("Y"), Value::from(12)]),
                        Value::Array(vec![Value::from("C"), Value::from(11)]),
                    ]),
                ]),
                Value::Array(vec![
                    Value::from(3),
                    Value::from(1),
                    Value::from(0),
                    Value::Array(vec![
                        Value::Array(vec![Value::from("Z"), Value::from(10), Value::from(3)]),
                    ]),
                ]),
            ]),
            Value::Array(vec![
                Value::from("grid_cursor_goto"),
                Value::Array(vec![Value::from(3), Value::from(0), Value::from(2)]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(core.process_rpc_frame(&frame));
        assert!(core.rebuild_if_dirty());

        assert_eq!(core.layer_count(), 3);
        // Layer 0: root grid 1 (non-float ignores blend)
        assert_eq!(core.layer_grid_id(0), 1);
        assert!(!core.layer_has_blend(0));
        let root_bg_start = core.layer_bg_start(0) as usize * 8;
        let root_bg_count = core.layer_bg_count(0) as usize;
        for q in 0..root_bg_count {
            assert!((core.buffers.bg_instances[root_bg_start + q * 8 + 7] - 1.0).abs() < 1e-6);
        }

        // Layer 1: float grid 2 (blend = 0)
        assert_eq!(core.layer_grid_id(1), 2);
        assert!(!core.layer_has_blend(1));
        let f2_bg_start = core.layer_bg_start(1) as usize * 8;
        let f2_bg_count = core.layer_bg_count(1) as usize;
        for q in 0..f2_bg_count {
            assert!((core.buffers.bg_instances[f2_bg_start + q * 8 + 7] - 1.0).abs() < 1e-6);
        }

        // Layer 2: float grid 3 (blend = 25, 100 clamped, static block cursor = 1.0)
        assert_eq!(core.layer_grid_id(2), 3);
        assert!(core.layer_has_blend(2));
        let f3_bg_start = core.layer_bg_start(2) as usize * 8;
        assert!((core.buffers.bg_instances[f3_bg_start + 7] - 0.75).abs() < 1e-6);
        assert!((core.buffers.bg_instances[f3_bg_start + 8 + 7] - 0.0).abs() < 1e-6);
        assert!((core.buffers.bg_instances[f3_bg_start + 16 + 7] - 1.0).abs() < 1e-6);

        // Cached row rebuild preserves layer_has_blend == true on float grid 3
        let unrelated_redraw = encode_redraw(vec![
            Value::Array(vec![
                Value::from("grid_line"),
                Value::Array(vec![
                    Value::from(2),
                    Value::from(0),
                    Value::from(0),
                    Value::Array(vec![Value::Array(vec![Value::from("Q"), Value::from(10)])]),
                ]),
            ]),
            Value::Array(vec![Value::from("flush")]),
        ]);
        assert!(core.process_rpc_frame(&unrelated_redraw));
        assert!(core.rebuild_if_dirty());
        assert!(core.layer_has_blend(2));
    }

    #[test]
    fn wasm_shadow_reconciler_ingests_msgpack_and_rolls_back_on_divergence() {
        let mut rec = ShadowReconciler::new();
        let snap = Value::Array(vec![
            Value::from(2),
            Value::from(webnvim_protocol::NOTIFY_SHADOW_SYNC),
            Value::Array(vec![Value::Map(vec![
                (Value::from("kind"), Value::from("snapshot")),
                (Value::from("seq"), Value::from(1)),
                (Value::from("ack_seq"), Value::from(0)),
                (Value::from("bufnr"), Value::from(2)),
                (Value::from("changedtick"), Value::from(1)),
                (Value::from("name"), Value::from("test.txt")),
                (Value::from("lines"), Value::Array(vec![Value::from("abc")])),
                (
                    Value::from("cursor"),
                    Value::Map(vec![
                        (Value::from("row"), Value::from(0)),
                        (Value::from("col"), Value::from(3)),
                    ]),
                ),
                (Value::from("mode"), Value::from("i")),
                (
                    Value::from("keymaps"),
                    Value::Array(vec![Value::Map(vec![
                        (Value::from("mode"), Value::from("i")),
                        (Value::from("lhs"), Value::from("jk")),
                        (Value::from("rhs"), Value::from("<Esc>")),
                    ])]),
                ),
            ])]),
        ]);
        let mut snap_bytes = Vec::new();
        rmpv::encode::write_value(&mut snap_bytes, &snap).unwrap();

        assert_eq!(rec.ingest_rpc_frame(&snap_bytes).unwrap(), 1);
        assert_eq!(rec.remote_bufnr(), 2);
        assert_eq!(rec.remote_text(), "abc");
        assert_eq!(rec.keymap_count(), 1);
        assert_eq!(rec.classify_input("i", "j"), 1);
        assert_eq!(rec.classify_input("i", "d"), 0);

        let seq1 = rec.begin_local_prediction(2, 2, "abcd", 0, 4, "i");
        assert_eq!(seq1, 1);

        let ack = Value::Array(vec![
            Value::from(2),
            Value::from(webnvim_protocol::NOTIFY_SHADOW_SYNC),
            Value::Array(vec![Value::Map(vec![
                (Value::from("kind"), Value::from("line_delta")),
                (Value::from("seq"), Value::from(2)),
                (Value::from("ack_seq"), Value::from(1)),
                (Value::from("bufnr"), Value::from(2)),
                (Value::from("changedtick"), Value::from(2)),
                (Value::from("firstline"), Value::from(0)),
                (Value::from("lastline"), Value::from(1)),
                (Value::from("new_lastline"), Value::from(1)),
                (Value::from("lines"), Value::Array(vec![Value::from("abcd")])),
                (
                    Value::from("cursor"),
                    Value::Map(vec![
                        (Value::from("row"), Value::from(0)),
                        (Value::from("col"), Value::from(4)),
                    ]),
                ),
                (Value::from("mode"), Value::from("i")),
            ])]),
        ]);
        let mut ack_bytes = Vec::new();
        rmpv::encode::write_value(&mut ack_bytes, &ack).unwrap();
        assert_eq!(rec.ingest_rpc_frame(&ack_bytes).unwrap(), 1);
        assert_eq!(rec.acked_seq(), 1);
        assert_eq!(rec.pending_count(), 0);
        assert_eq!(rec.fast_path_confirm_count(), 2);
    }
}
