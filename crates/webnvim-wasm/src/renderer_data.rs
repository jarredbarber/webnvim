use rustybuzz::UnicodeBuffer;

use crate::animation::AnimationState;
use crate::atlas::{GlyphAtlas, GlyphKey};
use crate::grid::{CursorShape, EditorState, LayerKind, ResolvedStyle, UnderlineStyle};
use crate::primitives::{
    emit_box_or_block, emit_strikethrough, emit_underline, is_box_or_block, PrimitiveMetrics,
    PRIMITIVE_STRIDE_FLOATS,
};
use crate::shaper::{shape_grid_row, ShapedPlacement};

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

#[derive(Debug, Clone)]
pub struct RenderLayer {
    pub grid_id: u64,
    pub win_id: u64,
    pub kind: LayerKind,
    pub is_floating: bool,
    pub focusable: bool,
    pub zindex: i64,
    pub msg_scrolled: bool,
    pub grid_row: f32,
    pub grid_col: f32,
    pub grid_width: u32,
    pub grid_height: u32,
    pub origin_x: f32,
    pub origin_y: f32,
    pub clip_x: f32,
    pub clip_y: f32,
    pub clip_w: f32,
    pub clip_h: f32,
    pub has_viewport: bool,
    pub viewport_topline: u64,
    pub viewport_botline: u64,
    pub viewport_line_count: u64,
    pub viewport_scroll_delta: i64,
    pub margin_top: u16,
    pub margin_bottom: u16,
    pub margin_left: u16,
    pub margin_right: u16,
    pub scroll_offset_y: f32,
    pub bg_start: u32,
    pub bg_count: u32,
    pub primitive_start: u32,
    pub primitive_count: u32,
    pub glyph_start: u32,
    pub glyph_count: u32,
    pub overlay_start: u32,
    pub overlay_count: u32,
    pub bg_scroll_start: u32,
    pub bg_scroll_end: u32,
    pub primitive_scroll_start: u32,
    pub primitive_scroll_end: u32,
    pub glyph_scroll_start: u32,
    pub glyph_scroll_end: u32,
    pub applied_scroll_y: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HitTestCoords {
    pub grid_id: u32,
    pub row: u32,
    pub col: u32,
    pub is_floating: bool,
}

#[derive(Default)]
pub struct InstanceBuffers {
    pub bg_instances: Vec<f32>,
    pub glyph_instances: Vec<f32>,
    pub primitive_instances: Vec<f32>,
    pub overlay_instances: Vec<f32>,
    pub layers: Vec<RenderLayer>,
    anim_cursor_overlay_index: Option<usize>,
    built_with_cursor_animating: bool,
    built_with_block_cursor: bool,
    #[cfg(test)]
    shaped_glyphs: Vec<ShapedPlacement>,
}

impl InstanceBuffers {
    pub fn rebuild(
        &mut self,
        state: &EditorState,
        atlas: &mut GlyphAtlas,
        anim: &AnimationState,
    ) {
        for _attempt in 0..3 {
            let start_gen = atlas.generation;
            self.bg_instances.clear();
            self.glyph_instances.clear();
            self.primitive_instances.clear();
            self.overlay_instances.clear();
            self.layers.clear();
            self.anim_cursor_overlay_index = None;
            #[cfg(test)]
            self.shaped_glyphs.clear();

            if self.rebuild_pass(state, atlas, anim, start_gen) {
                return;
            }
        }
    }

    /// Fast-path update for animation frames when only vertical scroll offsets or cursor
    /// animation coordinates changed. Returns `false` if a full `rebuild` is required
    /// (e.g., when a scroll settles to `0.0` or block-cursor inversion toggles).
    pub fn apply_animation_deltas(&mut self, state: &EditorState, anim: &AnimationState) -> bool {
        let cursor_animating = anim.is_cursor_animating();
        if self.built_with_block_cursor && self.built_with_cursor_animating != cursor_animating {
            return false;
        }
        if !self.built_with_cursor_animating && cursor_animating {
            return false;
        }
        if self.built_with_cursor_animating && !cursor_animating && self.anim_cursor_overlay_index.is_some() {
            return false;
        }

        for layer in &self.layers {
            let target_scroll = anim.grid_scroll_offset_px(layer.grid_id);
            if target_scroll == 0.0 && layer.applied_scroll_y != 0.0 {
                return false;
            }
        }

        for layer in &mut self.layers {
            let target_scroll = anim.grid_scroll_offset_px(layer.grid_id);
            let delta_y = target_scroll - layer.applied_scroll_y;
            if delta_y != 0.0 {
                for idx in layer.bg_scroll_start..layer.bg_scroll_end {
                    self.bg_instances[idx as usize * QUAD_STRIDE_FLOATS + 1] += delta_y;
                }
                for idx in layer.primitive_scroll_start..layer.primitive_scroll_end {
                    self.primitive_instances[idx as usize * PRIMITIVE_STRIDE_FLOATS + 1] += delta_y;
                }
                for idx in layer.glyph_scroll_start..layer.glyph_scroll_end {
                    self.glyph_instances[idx as usize * GLYPH_STRIDE_FLOATS + 1] += delta_y;
                }
                layer.applied_scroll_y = target_scroll;
                layer.scroll_offset_y = target_scroll;
            }
        }

        if cursor_animating {
            if let Some(idx) = self.anim_cursor_overlay_index {
                let [cx, cy, cw, ch] = anim.cursor_anim_xywh();
                self.overlay_instances[idx] = cx;
                self.overlay_instances[idx + 1] = cy;
                self.overlay_instances[idx + 2] = cw;
                self.overlay_instances[idx + 3] = ch;
            }
        } else if !self.built_with_block_cursor {
            // Keep settled vertical/horizontal overlay cursor aligned with any ongoing scroll
            if let Some(layer) = self.layers.iter().find(|l| l.grid_id == state.cursor_grid) {
                let start = layer.overlay_start as usize * QUAD_STRIDE_FLOATS;
                if layer.overlay_count > 0 && start + 3 < self.overlay_instances.len() {
                    let [cx, cy, cw, ch] = anim.cursor_target_xywh();
                    self.overlay_instances[start] = cx;
                    self.overlay_instances[start + 1] = cy;
                    self.overlay_instances[start + 2] = cw;
                    self.overlay_instances[start + 3] = ch;
                }
            }
        }

        true
    }

    #[cfg(test)]
    pub fn last_shaped_glyphs_for_test(&self) -> &[ShapedPlacement] {
        &self.shaped_glyphs
    }

    fn resolve_cell_style(
        state: &EditorState,
        hl_id: u64,
        is_block_cursor: bool,
        mode_attr_id: u64,
    ) -> ResolvedStyle {
        let mut style = state.resolve_style(hl_id);
        if is_block_cursor {
            let explicit_sp = state.hl_attrs.get(&hl_id).and_then(|a| a.sp);
            if mode_attr_id > 0 {
                let (cfg, cbg) = state.resolve_colors(mode_attr_id);
                style.fg = cbg;
                style.bg = cfg;
            } else {
                style.fg = state.default_colors.bg;
                style.bg = state.default_colors.fg;
            }
            if explicit_sp.is_none() {
                style.sp = style.fg;
            }
        }
        style
    }

    #[allow(clippy::too_many_arguments)]
    fn emit_row(
        &mut self,
        state: &EditorState,
        atlas: &mut GlyphAtlas,
        grid: &crate::grid::Grid,
        layer_grid_id: u64,
        origin_x: f32,
        y: f32,
        row: usize,
        col_limit: usize,
        is_block_cursor: bool,
        cursor_draw_static_block: bool,
        cursor_animating: bool,
        paint_default_bg: bool,
        mode: &crate::grid::ModeInfo,
        prim_metrics: &PrimitiveMetrics,
        start_gen: u64,
        scratch_buf: &mut Option<UnicodeBuffer>,
        row_placements: &mut Vec<ShapedPlacement>,
    ) -> bool {
        let cw = atlas.cell_width;
        let ch = atlas.cell_height;
        let baseline = atlas.baseline;
        let default_bg = state.default_colors.bg;
        let default_fg = state.default_colors.fg;

        let cursor_col = if state.cursor_grid == layer_grid_id && row == state.cursor_row {
            Some(state.cursor_col)
        } else {
            None
        };

        let mut ul_span: Option<(UnderlineStyle, u32, usize, usize)> = None;
        let mut strike_span: Option<(u32, usize, usize)> = None;

        for col in 0..col_limit {
            let Some(cell) = grid.cell(row, col) else {
                continue;
            };
            let x = origin_x + col as f32 * cw;
            let is_cursor = cursor_col == Some(col);
            let style = Self::resolve_cell_style(
                state,
                cell.hl_id,
                is_cursor && cursor_draw_static_block,
                mode.attr_id,
            );

            if paint_default_bg || style.bg != default_bg || (is_cursor && cursor_draw_static_block) {
                let c = rgb_to_rgba_f32(style.bg);
                self.bg_instances
                    .extend_from_slice(&[x, y, cw, ch, c[0], c[1], c[2], c[3]]);
            }

            if let Some(first_ch) = cell.text.chars().next() {
                if is_box_or_block(first_ch) {
                    let fc = rgb_to_rgba_f32(style.fg);
                    emit_box_or_block(
                        first_ch,
                        x,
                        y,
                        prim_metrics,
                        fc,
                        &mut self.primitive_instances,
                    );
                }
            }

            // Coalesce contiguous underline spans with matching (style, sp)
            match (ul_span, style.underline) {
                (Some((cur_style, cur_sp, start_col, end_col)), next_style)
                    if cur_style == next_style && cur_sp == style.sp && end_col == col =>
                {
                    ul_span = Some((cur_style, cur_sp, start_col, col + 1));
                }
                (prev, next_style) => {
                    if let Some((cur_style, cur_sp, start_col, end_col)) = prev {
                        let sx = origin_x + start_col as f32 * cw;
                        let sw = (end_col - start_col) as f32 * cw;
                        emit_underline(
                            cur_style,
                            [sx, y, sw],
                            prim_metrics,
                            sx,
                            rgb_to_rgba_f32(cur_sp),
                            &mut self.primitive_instances,
                        );
                    }
                    ul_span = if next_style != UnderlineStyle::None {
                        Some((next_style, style.sp, col, col + 1))
                    } else {
                        None
                    };
                }
            }

            // Coalesce contiguous strikethrough spans with matching fg
            match (strike_span, style.strikethrough) {
                (Some((cur_fg, start_col, end_col)), true)
                    if cur_fg == style.fg && end_col == col =>
                {
                    strike_span = Some((cur_fg, start_col, col + 1));
                }
                (prev, next_strike) => {
                    if let Some((cur_fg, start_col, end_col)) = prev {
                        let sx = origin_x + start_col as f32 * cw;
                        let sw = (end_col - start_col) as f32 * cw;
                        emit_strikethrough(
                            [sx, y, sw],
                            prim_metrics,
                            rgb_to_rgba_f32(cur_fg),
                            &mut self.primitive_instances,
                        );
                    }
                    strike_span = if next_strike {
                        Some((style.fg, col, col + 1))
                    } else {
                        None
                    };
                }
            }

            if is_cursor && !is_block_cursor && !cursor_animating {
                let pct = (mode.cell_percentage.clamp(10, 100) as f32) / 100.0;
                let cc = rgb_to_rgba_f32(default_fg);
                match mode.cursor_shape {
                    CursorShape::Vertical => {
                        let w = (cw * pct).max(2.0);
                        self.overlay_instances.extend_from_slice(&[
                            x, y, w, ch, cc[0], cc[1], cc[2], cc[3],
                        ]);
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

        if let Some((cur_style, cur_sp, start_col, end_col)) = ul_span {
            let sx = origin_x + start_col as f32 * cw;
            let sw = (end_col - start_col) as f32 * cw;
            emit_underline(
                cur_style,
                [sx, y, sw],
                prim_metrics,
                sx,
                rgb_to_rgba_f32(cur_sp),
                &mut self.primitive_instances,
            );
        }
        if let Some((cur_fg, start_col, end_col)) = strike_span {
            let sx = origin_x + start_col as f32 * cw;
            let sw = (end_col - start_col) as f32 * cw;
            emit_strikethrough(
                [sx, y, sw],
                prim_metrics,
                rgb_to_rgba_f32(cur_fg),
                &mut self.primitive_instances,
            );
        }

        row_placements.clear();
        shape_grid_row(
            grid,
            row,
            cw,
            cursor_col,
            cursor_draw_static_block,
            |_col, hl_id, cursor_block| {
                Self::resolve_cell_style(state, hl_id, cursor_block, mode.attr_id)
            },
            atlas,
            scratch_buf,
            row_placements,
        );

        #[cfg(test)]
        self.shaped_glyphs.extend_from_slice(row_placements);

        for p in row_placements.iter() {
            if p.col >= col_limit {
                continue;
            }
            let glyph = atlas.get_or_rasterize_glyph(GlyphKey {
                font_id: p.font_id,
                glyph_id: p.glyph_id,
                bold: p.bold,
                italic: p.italic,
            });
            if atlas.generation != start_gen {
                return false;
            }
            if glyph.width > 0 && glyph.height > 0 {
                let gx = origin_x + p.x_px + glyph.left as f32;
                let gy = y + baseline - glyph.top as f32 - p.y_offset_px;
                let gw = glyph.width as f32;
                let gh = glyph.height as f32;
                let fc = rgb_to_rgba_f32(p.fg);
                self.glyph_instances.extend_from_slice(&[
                    gx, gy, gw, gh, glyph.u0, glyph.v0, glyph.u1, glyph.v1, fc[0], fc[1], fc[2],
                    fc[3],
                ]);
            }
        }
        true
    }

    fn rebuild_pass(
        &mut self,
        state: &EditorState,
        atlas: &mut GlyphAtlas,
        anim: &AnimationState,
        start_gen: u64,
    ) -> bool {
        let cw = atlas.cell_width;
        let ch = atlas.cell_height;
        let baseline = atlas.baseline;
        let prim_metrics = PrimitiveMetrics {
            cw,
            ch,
            baseline,
            font_size_px: atlas.font_size_px,
        };
        let default_bg = state.default_colors.bg;
        let default_fg = state.default_colors.fg;
        let default_bg_rgba = rgb_to_rgba_f32(default_bg);
        let mode = state.current_mode();
        let is_block_cursor =
            !state.cursor_style_enabled || mode.cursor_shape == CursorShape::Block;
        let cursor_animating = anim.is_cursor_animating();
        let cursor_draw_static_block = is_block_cursor && !cursor_animating;
        self.built_with_cursor_animating = cursor_animating;
        self.built_with_block_cursor = is_block_cursor;

        let mut scratch_buf: Option<UnicodeBuffer> = None;
        let mut row_placements: Vec<ShapedPlacement> = Vec::new();

        let visible = state.visible_layers();
        for layer in visible {
            let Some(grid) = state.grid(layer.grid_id) else {
                continue;
            };

            let bg_start = (self.bg_instances.len() / QUAD_STRIDE_FLOATS) as u32;
            let primitive_start = (self.primitive_instances.len() / PRIMITIVE_STRIDE_FLOATS) as u32;
            let glyph_start = (self.glyph_instances.len() / GLYPH_STRIDE_FLOATS) as u32;
            let overlay_start = (self.overlay_instances.len() / QUAD_STRIDE_FLOATS) as u32;

            let origin_x = layer.col * cw;
            let origin_y = layer.row * ch;
            let clip_w = layer.width as f32 * cw;
            let clip_h = layer.height as f32 * ch;

            // Non-root opaque layers (splits and message grids) paint a backdrop quad first so
            // scrolling content does not expose gaps. Floating layers emit exactly one quad per
            // covered cell so translucent floatingOpacity never double-blends.
            let is_float = layer.kind == LayerKind::Float;
            if !is_float && layer.kind != LayerKind::Root {
                self.bg_instances.extend_from_slice(&[
                    origin_x,
                    origin_y,
                    clip_w,
                    clip_h,
                    default_bg_rgba[0],
                    default_bg_rgba[1],
                    default_bg_rgba[2],
                    default_bg_rgba[3],
                ]);
            }

            let row_limit = layer.height.min(grid.rows);
            let col_limit = layer.width.min(grid.cols);
            let scroll_offset_px = anim.grid_scroll_offset_px(layer.grid_id);
            let (scroll_top, scroll_bot) =
                anim.scrollable_row_range(state, layer.grid_id, row_limit);
            let has_margins =
                scroll_offset_px != 0.0 && (scroll_top > 0 || scroll_bot < row_limit);

            let bg_scroll_start = (self.bg_instances.len() / QUAD_STRIDE_FLOATS) as u32;
            let primitive_scroll_start =
                (self.primitive_instances.len() / PRIMITIVE_STRIDE_FLOATS) as u32;
            let glyph_scroll_start = (self.glyph_instances.len() / GLYPH_STRIDE_FLOATS) as u32;
            let bg_scroll_end: u32;
            let primitive_scroll_end: u32;
            let glyph_scroll_end: u32;

            if has_margins {
                for row in scroll_top..scroll_bot {
                    let y = origin_y + row as f32 * ch + scroll_offset_px;
                    if !self.emit_row(
                        state,
                        atlas,
                        grid,
                        layer.grid_id,
                        origin_x,
                        y,
                        row,
                        col_limit,
                        is_block_cursor,
                        cursor_draw_static_block,
                        cursor_animating,
                        is_float,
                        &mode,
                        &prim_metrics,
                        start_gen,
                        &mut scratch_buf,
                        &mut row_placements,
                    ) {
                        return false;
                    }
                }
                bg_scroll_end = (self.bg_instances.len() / QUAD_STRIDE_FLOATS) as u32;
                primitive_scroll_end =
                    (self.primitive_instances.len() / PRIMITIVE_STRIDE_FLOATS) as u32;
                glyph_scroll_end = (self.glyph_instances.len() / GLYPH_STRIDE_FLOATS) as u32;
                for row in (0..scroll_top).chain(scroll_bot..row_limit) {
                    let y = origin_y + row as f32 * ch;
                    if !self.emit_row(
                        state,
                        atlas,
                        grid,
                        layer.grid_id,
                        origin_x,
                        y,
                        row,
                        col_limit,
                        is_block_cursor,
                        cursor_draw_static_block,
                        cursor_animating,
                        true,
                        &mode,
                        &prim_metrics,
                        start_gen,
                        &mut scratch_buf,
                        &mut row_placements,
                    ) {
                        return false;
                    }
                }
            } else {
                for row in 0..row_limit {
                    let y = origin_y + row as f32 * ch + scroll_offset_px;
                    if !self.emit_row(
                        state,
                        atlas,
                        grid,
                        layer.grid_id,
                        origin_x,
                        y,
                        row,
                        col_limit,
                        is_block_cursor,
                        cursor_draw_static_block,
                        cursor_animating,
                        is_float,
                        &mode,
                        &prim_metrics,
                        start_gen,
                        &mut scratch_buf,
                        &mut row_placements,
                    ) {
                        return false;
                    }
                }
                bg_scroll_end = (self.bg_instances.len() / QUAD_STRIDE_FLOATS) as u32;
                primitive_scroll_end =
                    (self.primitive_instances.len() / PRIMITIVE_STRIDE_FLOATS) as u32;
                glyph_scroll_end = (self.glyph_instances.len() / GLYPH_STRIDE_FLOATS) as u32;
            }

            if cursor_animating && state.cursor_grid == layer.grid_id {
                let [cx, cy, cw_cur, ch_cur] = anim.cursor_anim_xywh();
                let cc = if mode.attr_id > 0 {
                    let (_cfg, cbg) = state.resolve_colors(mode.attr_id);
                    rgb_to_rgba_f32(cbg)
                } else {
                    rgb_to_rgba_f32(default_fg)
                };
                let alpha = if is_block_cursor { 0.78 } else { 1.0 };
                self.anim_cursor_overlay_index = Some(self.overlay_instances.len());
                self.overlay_instances.extend_from_slice(&[
                    cx, cy, cw_cur, ch_cur, cc[0], cc[1], cc[2], alpha,
                ]);
            }

            let bg_end = (self.bg_instances.len() / QUAD_STRIDE_FLOATS) as u32;
            let primitive_end = (self.primitive_instances.len() / PRIMITIVE_STRIDE_FLOATS) as u32;
            let glyph_end = (self.glyph_instances.len() / GLYPH_STRIDE_FLOATS) as u32;
            let overlay_end = (self.overlay_instances.len() / QUAD_STRIDE_FLOATS) as u32;

            let vp = state.viewports.get(&layer.grid_id);
            let margins = state.viewport_margins.get(&layer.grid_id);

            self.layers.push(RenderLayer {
                grid_id: layer.grid_id,
                win_id: layer.win_id,
                kind: layer.kind,
                is_floating: layer.kind == LayerKind::Float,
                focusable: layer.focusable,
                zindex: layer.zindex,
                msg_scrolled: layer.msg_scrolled,
                grid_row: layer.row,
                grid_col: layer.col,
                grid_width: layer.width as u32,
                grid_height: layer.height as u32,
                origin_x,
                origin_y,
                clip_x: origin_x,
                clip_y: origin_y,
                clip_w,
                clip_h,
                has_viewport: vp.is_some(),
                viewport_topline: vp.map_or(0, |v| v.topline),
                viewport_botline: vp.map_or(0, |v| v.botline),
                viewport_line_count: vp.map_or(0, |v| v.line_count),
                viewport_scroll_delta: vp.map_or(0, |v| v.scroll_delta),
                margin_top: margins.map_or(0, |m| m.top),
                margin_bottom: margins.map_or(0, |m| m.bottom),
                margin_left: margins.map_or(0, |m| m.left),
                margin_right: margins.map_or(0, |m| m.right),
                scroll_offset_y: scroll_offset_px,
                bg_start,
                bg_count: bg_end - bg_start,
                primitive_start,
                primitive_count: primitive_end - primitive_start,
                glyph_start,
                glyph_count: glyph_end - glyph_start,
                overlay_start,
                overlay_count: overlay_end - overlay_start,
                bg_scroll_start,
                bg_scroll_end,
                primitive_scroll_start,
                primitive_scroll_end,
                glyph_scroll_start,
                glyph_scroll_end,
                applied_scroll_y: scroll_offset_px,
            });
        }
        true
    }

    fn layer_coords(layer: &RenderLayer, x_px: f32, y_px: f32, cw: f32, ch: f32) -> HitTestCoords {
        let max_row = layer.grid_height.saturating_sub(1);
        let max_col = layer.grid_width.saturating_sub(1);
        let row = if ch > 0.0 {
            ((y_px - layer.origin_y) / ch).floor().max(0.0) as u32
        } else {
            0
        }
        .min(max_row);
        let col = if cw > 0.0 {
            ((x_px - layer.origin_x) / cw).floor().max(0.0) as u32
        } else {
            0
        }
        .min(max_col);
        HitTestCoords {
            grid_id: layer.grid_id as u32,
            row,
            col,
            is_floating: layer.is_floating,
        }
    }

    /// Maps canvas pixel coordinates `(x_px, y_px)` to the topmost visible focusable `(grid, row, col)`.
    pub fn hit_test(&self, x_px: f32, y_px: f32, cw: f32, ch: f32) -> HitTestCoords {
        for layer in self.layers.iter().rev() {
            if !layer.focusable {
                continue;
            }
            if x_px >= layer.clip_x
                && x_px < layer.clip_x + layer.clip_w
                && y_px >= layer.clip_y
                && y_px < layer.clip_y + layer.clip_h
            {
                return Self::layer_coords(layer, x_px, y_px, cw, ch);
            }
        }
        if let Some(root) = self.layers.first() {
            return Self::layer_coords(root, x_px, y_px, cw, ch);
        }
        HitTestCoords {
            grid_id: 1,
            row: 0,
            col: 0,
            is_floating: false,
        }
    }

    /// Maps `(x_px, y_px)` into a specific grid's cell coordinates (clamped to that grid's bounds).
    pub fn hit_test_grid(
        &self,
        grid_id: u64,
        x_px: f32,
        y_px: f32,
        cw: f32,
        ch: f32,
    ) -> HitTestCoords {
        if let Some(layer) = self.layers.iter().find(|l| l.grid_id == grid_id) {
            return Self::layer_coords(layer, x_px, y_px, cw, ch);
        }
        self.hit_test(x_px, y_px, cw, ch)
    }
}
