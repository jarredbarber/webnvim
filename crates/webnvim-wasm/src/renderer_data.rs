use std::collections::HashMap;

use rustybuzz::UnicodeBuffer;

use crate::animation::AnimationState;
use crate::atlas::{GlyphAtlas, GlyphKey, FONT_FALLBACK};
use crate::grid::{
    CursorShape, EditorState, LayerKind, ResolvedLayer, ResolvedStyle, UnderlineStyle,
};
use crate::placeholder::{self, IMAGE_STRIDE_FLOATS};
use crate::primitives::{
    emit_box_or_block, emit_strikethrough, emit_underline, is_box_or_block, PrimitiveMetrics,
    PRIMITIVE_STRIDE_FLOATS,
};
use crate::shaper::{shape_row_cells, ShapedPlacement};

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
    pub has_blend: bool,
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
    pub margin_top: u16,
    pub margin_bottom: u16,
    pub margin_left: u16,
    pub margin_right: u16,
    pub has_margins: bool,
    pub scroll_offset_y: f32,
    pub bg_start: u32,
    pub bg_count: u32,
    pub primitive_start: u32,
    pub primitive_count: u32,
    pub glyph_start: u32,
    pub glyph_count: u32,
    pub overlay_start: u32,
    pub overlay_count: u32,
    pub image_start: u32,
    pub image_count: u32,
    pub image_scroll_start: u32,
    pub image_scroll_end: u32,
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

impl Default for HitTestCoords {
    fn default() -> Self {
        Self {
            grid_id: 1,
            row: 0,
            col: 0,
            is_floating: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ShapeCacheKey {
    grid_epoch: u64,
    row_gen: u64,
    col_limit: usize,
    cursor_col: Option<usize>,
    cursor_draw_static_block: bool,
    cursor_mode_attr_id: u64,
    hl_version: u64,
    atlas_gen: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RowGeomKey {
    shape: ShapeCacheKey,
    origin_x_bits: u32,
    y_bits: u32,
    is_float: bool,
    paint_default_bg: bool,
    cursor_overlay: Option<(CursorShape, u16)>,
}

#[derive(Default)]
struct CachedRow {
    shape_key: Option<ShapeCacheKey>,
    placements: Vec<ShapedPlacement>,
    geom_key: Option<RowGeomKey>,
    has_blend: bool,
    bg: Vec<f32>,
    primitives: Vec<f32>,
    overlays: Vec<f32>,
    glyphs: Vec<f32>,
    images: Vec<f32>,
}

#[derive(Default)]
pub struct InstanceBuffers {
    pub bg_instances: Vec<f32>,
    pub glyph_instances: Vec<f32>,
    pub primitive_instances: Vec<f32>,
    pub overlay_instances: Vec<f32>,
    pub image_instances: Vec<f32>,
    pub layers: Vec<RenderLayer>,
    pub last_shaped_row_count: u32,
    anim_cursor_overlay_index: Option<usize>,
    built_with_cursor_animating: bool,
    built_with_block_cursor: bool,
    row_cache: HashMap<(u64, usize), CachedRow>,
    #[cfg(test)]
    shaped_glyphs: Vec<ShapedPlacement>,
}

struct RowEmitContext<'a> {
    state: &'a EditorState,
    grid: &'a crate::grid::Grid,
    effective_cursor: (u64, usize, usize),
    layer_grid_id: u64,
    is_float: bool,
    origin_x: f32,
    col_limit: usize,
    is_block_cursor: bool,
    cursor_draw_static_block: bool,
    cursor_animating: bool,
    mode: &'a crate::grid::ModeInfo,
    prim_metrics: &'a PrimitiveMetrics,
    start_gen: u64,
}

#[derive(Default)]
struct RowScratch {
    unicode_buf: Option<UnicodeBuffer>,
    has_blend: bool,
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
            self.image_instances.clear();
            self.layers.clear();
            self.anim_cursor_overlay_index = None;
            self.last_shaped_row_count = 0;
            #[cfg(test)]
            self.shaped_glyphs.clear();

            if self.rebuild_pass(state, atlas, anim, start_gen) {
                self.row_cache
                    .retain(|&(gid, r), _| state.grid(gid).is_some_and(|g| r < g.rows));
                return;
            }
        }
    }

    /// Fast-path update for animation frames when only vertical scroll offsets or cursor
    /// animation coordinates changed. Returns `false` if a full `rebuild` is required
    /// (e.g., when a scroll settles to `0.0` or block-cursor inversion toggles).
    pub fn apply_animation_deltas(
        &mut self,
        cursor_grid: u64,
        anim: &AnimationState,
    ) -> bool {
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
            if target_scroll == 0.0 && layer.applied_scroll_y != 0.0 && layer.has_margins {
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
                for idx in layer.image_scroll_start..layer.image_scroll_end {
                    self.image_instances[idx as usize * IMAGE_STRIDE_FLOATS + 1] += delta_y;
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
            if let Some(layer) = self.layers.iter().find(|l| l.grid_id == cursor_grid) {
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

    fn flush_underline_span(
        &mut self,
        span: Option<(UnderlineStyle, u32, usize, usize)>,
        origin_x: f32,
        y: f32,
        cw: f32,
        prim_metrics: &PrimitiveMetrics,
    ) {
        if let Some((cur_style, cur_sp, start_col, end_col)) = span {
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
    }

    fn flush_strikethrough_span(
        &mut self,
        span: Option<(u32, usize, usize)>,
        origin_x: f32,
        y: f32,
        cw: f32,
        prim_metrics: &PrimitiveMetrics,
    ) {
        if let Some((cur_fg, start_col, end_col)) = span {
            let sx = origin_x + start_col as f32 * cw;
            let sw = (end_col - start_col) as f32 * cw;
            emit_strikethrough(
                [sx, y, sw],
                prim_metrics,
                rgb_to_rgba_f32(cur_fg),
                &mut self.primitive_instances,
            );
        }
    }

    fn emit_rows(
        &mut self,
        ctx: &RowEmitContext<'_>,
        atlas: &mut GlyphAtlas,
        rows: impl Iterator<Item = usize>,
        y_base: f32,
        paint_default_bg: bool,
        scratch: &mut RowScratch,
    ) -> bool {
        let ch = atlas.cell_height;
        for row in rows {
            let y = y_base + row as f32 * ch;
            if !self.emit_row(ctx, atlas, row, y, paint_default_bg, scratch) {
                return false;
            }
        }
        true
    }

    fn emit_row(
        &mut self,
        ctx: &RowEmitContext<'_>,
        atlas: &mut GlyphAtlas,
        row: usize,
        y: f32,
        paint_default_bg: bool,
        scratch: &mut RowScratch,
    ) -> bool {
        let state = ctx.state;
        let cw = atlas.cell_width;
        let ch = atlas.cell_height;
        let baseline = atlas.baseline;
        let default_bg = state.default_colors.bg;
        let default_fg = state.default_colors.fg;

        let cursor_col = if ctx.effective_cursor.0 == ctx.layer_grid_id
            && row == ctx.effective_cursor.1
        {
            Some(ctx.effective_cursor.2)
        } else {
            None
        };
        let row_cells = ctx.grid.row_cells(row);
        let row_gen = ctx.grid.row_gens.get(row).copied().unwrap_or(0);
        let cursor_mode_attr_id = if cursor_col.is_some() && ctx.cursor_draw_static_block {
            ctx.mode.attr_id
        } else {
            0
        };
        let shape_key = ShapeCacheKey {
            grid_epoch: ctx.grid.epoch,
            row_gen,
            col_limit: ctx.col_limit,
            cursor_col,
            cursor_draw_static_block: cursor_col.is_some() && ctx.cursor_draw_static_block,
            cursor_mode_attr_id,
            hl_version: state.hl_version,
            atlas_gen: ctx.start_gen,
        };
        let cursor_overlay =
            if cursor_col.is_some() && !ctx.is_block_cursor && !ctx.cursor_animating {
                Some((ctx.mode.cursor_shape, ctx.mode.cell_percentage))
            } else {
                None
            };
        let geom_key = RowGeomKey {
            shape: shape_key,
            origin_x_bits: ctx.origin_x.to_bits(),
            y_bits: y.to_bits(),
            is_float: ctx.is_float,
            paint_default_bg,
            cursor_overlay,
        };

        if let Some(cached) = self.row_cache.get(&(ctx.layer_grid_id, row)) {
            if cached.geom_key == Some(geom_key) {
                scratch.has_blend |= cached.has_blend;
                self.bg_instances.extend_from_slice(&cached.bg);
                self.primitive_instances
                    .extend_from_slice(&cached.primitives);
                self.overlay_instances.extend_from_slice(&cached.overlays);
                self.glyph_instances.extend_from_slice(&cached.glyphs);
                self.image_instances.extend_from_slice(&cached.images);
                #[cfg(test)]
                self.shaped_glyphs.extend_from_slice(&cached.placements);
                return true;
            }
        }

        let bg_start = self.bg_instances.len();
        let prim_start = self.primitive_instances.len();
        let ovl_start = self.overlay_instances.len();
        let glyph_start = self.glyph_instances.len();
        let image_start = self.image_instances.len();

        let mut ul_span: Option<(UnderlineStyle, u32, usize, usize)> = None;
        let mut strike_span: Option<(u32, usize, usize)> = None;
        let mut row_has_blend = false;

        for col in 0..ctx.col_limit {
            let Some(cell) = row_cells.get(col) else {
                continue;
            };
            let x = ctx.origin_x + col as f32 * cw;
            let is_cursor = cursor_col == Some(col);
            let is_static_block_cursor = is_cursor && ctx.cursor_draw_static_block;
            let style = Self::resolve_cell_style(
                state,
                cell.hl_id,
                is_static_block_cursor,
                ctx.mode.attr_id,
            );

            if paint_default_bg || style.bg != default_bg || is_static_block_cursor {
                let c = rgb_to_rgba_f32(style.bg);
                let blend = if ctx.is_float && !is_static_block_cursor {
                    style.blend.min(100)
                } else {
                    0
                };
                if blend > 0 {
                    row_has_blend = true;
                }
                let alpha = (100u8 - blend) as f32 / 100.0;
                self.bg_instances
                    .extend_from_slice(&[x, y, cw, ch, c[0], c[1], c[2], alpha]);
            }

            if let Some(first_ch) = cell.text.chars().next() {
                if is_box_or_block(first_ch) {
                    let fc = rgb_to_rgba_f32(style.fg);
                    emit_box_or_block(
                        first_ch,
                        x,
                        y,
                        ctx.prim_metrics,
                        fc,
                        &mut self.primitive_instances,
                    );
                }
            }

            if let Some((image_row, image_col)) = placeholder::decode(cell.as_str()) {
                // The raw foreground is the image ID: `reverse` must not change it.
                let id = state.hl_attrs.get(&cell.hl_id).and_then(|a| a.fg);
                if let Some(id) = id.filter(|&id| id != 0) {
                    // With `ambiwidth=double` an empty cell follows, and the part covers both.
                    let wide = row_cells.get(col + 1).is_some_and(|c| c.as_str().is_empty());
                    let w = if wide { 2.0 * cw } else { cw };
                    self.image_instances.extend_from_slice(&[
                        x,
                        y,
                        w,
                        ch,
                        f32::from(image_col),
                        f32::from(image_row),
                        id as f32,
                        0.0,
                    ]);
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
                    self.flush_underline_span(prev, ctx.origin_x, y, cw, ctx.prim_metrics);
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
                    self.flush_strikethrough_span(prev, ctx.origin_x, y, cw, ctx.prim_metrics);
                    strike_span = if next_strike {
                        Some((style.fg, col, col + 1))
                    } else {
                        None
                    };
                }
            }

            if is_cursor && !ctx.is_block_cursor && !ctx.cursor_animating {
                let pct = (ctx.mode.cell_percentage.clamp(10, 100) as f32) / 100.0;
                let cc = rgb_to_rgba_f32(default_fg);
                match ctx.mode.cursor_shape {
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

        self.flush_underline_span(ul_span, ctx.origin_x, y, cw, ctx.prim_metrics);
        self.flush_strikethrough_span(strike_span, ctx.origin_x, y, cw, ctx.prim_metrics);

        let mut cached = self
            .row_cache
            .remove(&(ctx.layer_grid_id, row))
            .unwrap_or_default();
        if cached.shape_key != Some(shape_key) {
            cached.placements.clear();
            let shaped_slice = &row_cells[..ctx.col_limit.min(row_cells.len())];
            shape_row_cells(
                shaped_slice,
                cw,
                cursor_col,
                ctx.cursor_draw_static_block,
                |_col, hl_id, cursor_block| {
                    Self::resolve_cell_style(state, hl_id, cursor_block, ctx.mode.attr_id)
                },
                atlas,
                &mut scratch.unicode_buf,
                &mut cached.placements,
            );
            cached.shape_key = Some(shape_key);
            self.last_shaped_row_count += 1;
        }

        #[cfg(test)]
        self.shaped_glyphs.extend_from_slice(&cached.placements);

        let mut row_has_pending_fallback = false;
        for p in cached.placements.iter() {
            if p.col >= ctx.col_limit {
                continue;
            }
            let glyph = atlas.get_or_rasterize_glyph(GlyphKey {
                font_id: p.font_id,
                glyph_id: p.glyph_id,
                bold: p.bold,
                italic: p.italic,
            });
            if atlas.generation != ctx.start_gen {
                return false;
            }
            if p.font_id == FONT_FALLBACK && glyph.width == 0 {
                row_has_pending_fallback = true;
            }
            if glyph.width > 0 && glyph.height > 0 {
                let gx = ctx.origin_x + p.x_px + glyph.left as f32;
                let gy = y + baseline - glyph.top as f32 - p.y_offset_px;
                let gw = glyph.width as f32;
                let gh = glyph.height as f32;
                let fc = if glyph.is_color {
                    [1.0_f32, 1.0, 1.0, glyph.page as f32 + 0.5]
                } else {
                    let mut rgba = rgb_to_rgba_f32(p.fg);
                    rgba[3] = glyph.page as f32;
                    rgba
                };
                self.glyph_instances.extend_from_slice(&[
                    gx, gy, gw, gh, glyph.u0, glyph.v0, glyph.u1, glyph.v1, fc[0], fc[1], fc[2],
                    fc[3],
                ]);
            }
        }

        cached.bg.clear();
        cached
            .bg
            .extend_from_slice(&self.bg_instances[bg_start..]);
        cached.primitives.clear();
        cached
            .primitives
            .extend_from_slice(&self.primitive_instances[prim_start..]);
        cached.overlays.clear();
        cached
            .overlays
            .extend_from_slice(&self.overlay_instances[ovl_start..]);
        cached.glyphs.clear();
        cached
            .glyphs
            .extend_from_slice(&self.glyph_instances[glyph_start..]);
        cached.images.clear();
        cached
            .images
            .extend_from_slice(&self.image_instances[image_start..]);
        cached.geom_key = if row_has_pending_fallback {
            None
        } else {
            Some(geom_key)
        };
        cached.has_blend = row_has_blend;
        scratch.has_blend |= row_has_blend;
        self.row_cache.insert((ctx.layer_grid_id, row), cached);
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
        let effective_cursor = (state.cursor_grid, state.cursor_row, state.cursor_col);
        self.built_with_cursor_animating = cursor_animating;
        self.built_with_block_cursor = is_block_cursor;

        let mut scratch = RowScratch::default();

        let visible = state.visible_layers();
        for layer in visible {
            let Some(grid) = state.grid(layer.grid_id) else {
                continue;
            };

            let bg_start = (self.bg_instances.len() / QUAD_STRIDE_FLOATS) as u32;
            let primitive_start = (self.primitive_instances.len() / PRIMITIVE_STRIDE_FLOATS) as u32;
            let glyph_start = (self.glyph_instances.len() / GLYPH_STRIDE_FLOATS) as u32;
            let image_start = (self.image_instances.len() / IMAGE_STRIDE_FLOATS) as u32;
            let overlay_start = (self.overlay_instances.len() / QUAD_STRIDE_FLOATS) as u32;

            let origin_x = layer.col * cw;
            let origin_y = layer.row * ch;
            let clip_w = layer.width as f32 * cw;
            let clip_h = layer.height as f32 * ch;

            // Non-root opaque layers (splits and message grids) paint a backdrop quad first so
            // scrolling content does not expose gaps. Floating layers emit exactly one quad per
            // covered cell so winblend / float translucency never double-blends.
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

            let ctx = RowEmitContext {
                state,
                grid,
                effective_cursor,
                layer_grid_id: layer.grid_id,
                is_float,
                origin_x,
                col_limit,
                is_block_cursor,
                cursor_draw_static_block,
                cursor_animating,
                mode: &mode,
                prim_metrics: &prim_metrics,
                start_gen,
            };

            let bg_scroll_start = (self.bg_instances.len() / QUAD_STRIDE_FLOATS) as u32;
            let primitive_scroll_start =
                (self.primitive_instances.len() / PRIMITIVE_STRIDE_FLOATS) as u32;
            let glyph_scroll_start = (self.glyph_instances.len() / GLYPH_STRIDE_FLOATS) as u32;
            let image_scroll_start = (self.image_instances.len() / IMAGE_STRIDE_FLOATS) as u32;
            scratch.has_blend = false;

            if has_margins {
                if !self.emit_rows(
                    &ctx,
                    atlas,
                    scroll_top..scroll_bot,
                    origin_y + scroll_offset_px,
                    is_float,
                    &mut scratch,
                ) {
                    return false;
                }
            } else if !self.emit_rows(
                &ctx,
                atlas,
                0..row_limit,
                origin_y + scroll_offset_px,
                is_float,
                &mut scratch,
            ) {
                return false;
            }

            let bg_scroll_end = (self.bg_instances.len() / QUAD_STRIDE_FLOATS) as u32;
            let primitive_scroll_end =
                (self.primitive_instances.len() / PRIMITIVE_STRIDE_FLOATS) as u32;
            let glyph_scroll_end = (self.glyph_instances.len() / GLYPH_STRIDE_FLOATS) as u32;
            let image_scroll_end = (self.image_instances.len() / IMAGE_STRIDE_FLOATS) as u32;

            if has_margins
                && !self.emit_rows(
                    &ctx,
                    atlas,
                    (0..scroll_top).chain(scroll_bot..row_limit),
                    origin_y,
                    true,
                    &mut scratch,
                )
            {
                return false;
            }

            if cursor_animating && effective_cursor.0 == layer.grid_id {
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
            let image_end = (self.image_instances.len() / IMAGE_STRIDE_FLOATS) as u32;

            let vp = state.viewports.get(&layer.grid_id);
            let margins = state.viewport_margins.get(&layer.grid_id);

            self.layers.push(RenderLayer {
                grid_id: layer.grid_id,
                win_id: layer.win_id,
                kind: layer.kind,
                is_floating: layer.kind == LayerKind::Float,
                has_blend: scratch.has_blend,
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
                margin_top: margins.map_or(0, |m| m.top),
                margin_bottom: margins.map_or(0, |m| m.bottom),
                margin_left: margins.map_or(0, |m| m.left),
                margin_right: margins.map_or(0, |m| m.right),
                has_margins,
                scroll_offset_y: scroll_offset_px,
                bg_start,
                bg_count: bg_end - bg_start,
                primitive_start,
                primitive_count: primitive_end - primitive_start,
                glyph_start,
                glyph_count: glyph_end - glyph_start,
                overlay_start,
                overlay_count: overlay_end - overlay_start,
                image_start,
                image_count: image_end - image_start,
                image_scroll_start,
                image_scroll_end,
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

}

fn resolved_layer_coords(
    layer: &ResolvedLayer,
    x_px: f32,
    y_px: f32,
    cw: f32,
    ch: f32,
) -> HitTestCoords {
    let origin_x = layer.col * cw;
    let origin_y = layer.row * ch;
    let max_row = layer.height.saturating_sub(1) as u32;
    let max_col = layer.width.saturating_sub(1) as u32;
    let row = if ch > 0.0 {
        ((y_px - origin_y) / ch).floor().max(0.0) as u32
    } else {
        0
    }
    .min(max_row);
    let col = if cw > 0.0 {
        ((x_px - origin_x) / cw).floor().max(0.0) as u32
    } else {
        0
    }
    .min(max_col);
    HitTestCoords {
        grid_id: layer.grid_id as u32,
        row,
        col,
        is_floating: layer.kind == LayerKind::Float,
    }
}

fn hit_test_layers(
    layers: &[ResolvedLayer],
    x_px: f32,
    y_px: f32,
    cw: f32,
    ch: f32,
) -> HitTestCoords {
    for layer in layers.iter().rev() {
        if !layer.focusable {
            continue;
        }
        let clip_x = layer.col * cw;
        let clip_y = layer.row * ch;
        let clip_w = layer.width as f32 * cw;
        let clip_h = layer.height as f32 * ch;
        if x_px >= clip_x && x_px < clip_x + clip_w && y_px >= clip_y && y_px < clip_y + clip_h {
            return resolved_layer_coords(layer, x_px, y_px, cw, ch);
        }
    }
    if let Some(root) = layers.first() {
        return resolved_layer_coords(root, x_px, y_px, cw, ch);
    }
    HitTestCoords::default()
}

/// Maps canvas pixel coordinates `(x_px, y_px)` to the topmost visible focusable `(grid, row, col)`
/// directly from `EditorState::visible_layers()` without rebuilding GPU instance buffers.
pub fn hit_test_state(
    state: &EditorState,
    x_px: f32,
    y_px: f32,
    cw: f32,
    ch: f32,
) -> HitTestCoords {
    let layers = state.visible_layers();
    hit_test_layers(&layers, x_px, y_px, cw, ch)
}

/// Maps `(x_px, y_px)` into a specific grid's cell coordinates (clamped to that grid's bounds)
/// directly from `EditorState::visible_layers()` without rebuilding GPU instance buffers.
pub fn hit_test_grid_state(
    state: &EditorState,
    grid_id: u64,
    x_px: f32,
    y_px: f32,
    cw: f32,
    ch: f32,
) -> HitTestCoords {
    let layers = state.visible_layers();
    if let Some(layer) = layers.iter().find(|l| l.grid_id == grid_id) {
        return resolved_layer_coords(layer, x_px, y_px, cw, ch);
    }
    hit_test_layers(&layers, x_px, y_px, cw, ch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grid::{BatchScrollInfo, HlAttr, WinViewportMargins};
    use crate::primitives::PRIM_UNDERCURL;

    #[test]
    fn coalesces_underline_and_strikethrough_spans_mid_row_and_at_row_end() {
        let mut state = EditorState::default();
        state.default_colors.fg = 0xFFFFFF;
        state.default_colors.bg = 0x101010;
        state.hl_attrs.insert(
            1,
            HlAttr {
                fg: Some(0xFF0000),
                sp: Some(0x00FF00),
                underline: UnderlineStyle::Single,
                strikethrough: true,
                ..Default::default()
            },
        );
        state.hl_attrs.insert(
            2,
            HlAttr {
                fg: Some(0x0000FF),
                sp: Some(0xFFFF00),
                underline: UnderlineStyle::Curl,
                strikethrough: true,
                ..Default::default()
            },
        );

        state.resize_grid(1, 6, 2);
        state.cursor_row = 1;
        let grid = &mut state.grids.get_mut(&1).unwrap().grid;
        for (col, hl_id) in [1_u64, 1, 2, 0, 1, 1].into_iter().enumerate() {
            grid.set_cell(0, col, "a", hl_id);
        }

        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        let anim = AnimationState::default();
        let mut buffers = InstanceBuffers::default();
        buffers.rebuild(&state, &mut atlas, &anim);

        // Expect 3 underline spans: [0..2) Single, [2..3) Curl, [4..6) Single
        // Expect 3 strikethrough spans: [0..2) red, [2..3) blue, [4..6) red
        assert_eq!(
            buffers.primitive_instances.len(),
            6 * PRIMITIVE_STRIDE_FLOATS
        );
        let cw = atlas.cell_width;
        let (prim_chunks, prim_rem) = buffers
            .primitive_instances
            .as_chunks::<PRIMITIVE_STRIDE_FLOATS>();
        assert!(prim_rem.is_empty());
        let prims: Vec<(f32, f32, f32)> = prim_chunks.iter().map(|c| (c[0], c[2], c[8])).collect();
        // At col 2 transition: col 0..2 underline & strike flush, then at col 3 transition: col 2..3 underline & strike flush,
        // then at row end: col 4..6 underline & strike flush.
        assert!((prims[0].0 - 0.0).abs() < 1e-4 && (prims[0].1 - 2.0 * cw).abs() < 1e-4);
        assert!((prims[1].0 - 0.0).abs() < 1e-4 && (prims[1].1 - 2.0 * cw).abs() < 1e-4);
        assert!(
            (prims[2].0 - 2.0 * cw).abs() < 1e-4
                && (prims[2].1 - cw).abs() < 1e-4
                && (prims[2].2 - PRIM_UNDERCURL).abs() < 1e-4
        );
        assert!((prims[3].0 - 2.0 * cw).abs() < 1e-4 && (prims[3].1 - cw).abs() < 1e-4);
        assert!((prims[4].0 - 4.0 * cw).abs() < 1e-4 && (prims[4].1 - 2.0 * cw).abs() < 1e-4);
        assert!((prims[5].0 - 4.0 * cw).abs() < 1e-4 && (prims[5].1 - 2.0 * cw).abs() < 1e-4);
    }

    #[test]
    fn rebuild_splits_scrolling_rows_and_pinned_margins_when_margins_active() {
        let mut state = EditorState::default();
        state.resize_grid(1, 4, 4);
        {
            let grid = &mut state.grids.get_mut(&1).unwrap().grid;
            for row in 0..4 {
                grid.set_cell(
                    row,
                    0,
                    char::from_digit(row as u32, 10).unwrap().to_string(),
                    0,
                );
            }
        }
        state.viewport_margins.insert(
            1,
            WinViewportMargins {
                win: 1,
                top: 1,
                bottom: 1,
                left: 0,
                right: 0,
            },
        );
        state.batch_scroll.insert(
            1,
            BatchScrollInfo {
                grid_scroll_rows: 1,
                has_grid_scroll: true,
                grid_scroll_top: 1,
                grid_scroll_bot: 3,
                prev_viewport: None,
                had_viewport: false,
                had_resize: false,
            },
        );

        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        let cw = atlas.cell_width;
        let ch = atlas.cell_height;
        let mut anim = AnimationState::default();
        anim.on_redraw_flush(&mut state, cw, ch);
        assert!(anim.grid_scroll_offset_px(1) > 0.0);

        let mut buffers = InstanceBuffers::default();
        buffers.rebuild(&state, &mut atlas, &anim);

        assert_eq!(buffers.layers.len(), 1);
        let layer = &buffers.layers[0];
        // Rows 1..3 are in the scrollable interior (2 glyphs), rows 0 and 3 are pinned margins (2 glyphs)
        assert_eq!(layer.glyph_count, 4);
        assert_eq!(layer.glyph_scroll_start, 0);
        assert_eq!(layer.glyph_scroll_end, 2);
        // Margin rows (indices 0 and 3) emit background quads for all 4 cols each (paint_default_bg = true)
        assert_eq!(layer.bg_scroll_start, 0);
        assert_eq!(layer.bg_scroll_end, 0);
        assert_eq!(layer.bg_count, 8);
        // Scrollable glyph row 1 is shifted downward by scroll_offset_px > 0
        let y_row1 = buffers.glyph_instances[1];
        let y_row0 = buffers.glyph_instances[2 * GLYPH_STRIDE_FLOATS + 1];
        assert!(y_row1 > ch);
        assert!(y_row0 < ch);
    }

    /// A grid of `cols` x 2 whose row 0 holds image cells with highlight 7.
    fn image_state(cells: &[&str]) -> EditorState {
        let mut state = EditorState::default();
        state.hl_attrs.insert(
            7,
            HlAttr {
                fg: Some(0x112233),
                bg: Some(0x445566),
                reverse: true,
                ..Default::default()
            },
        );
        state.resize_grid(1, cells.len(), 2);
        state.cursor_row = 1;
        let grid = &mut state.grids.get_mut(&1).unwrap().grid;
        for (col, text) in cells.iter().enumerate() {
            grid.set_cell(0, col, *text, 7);
        }
        state
    }

    #[test]
    fn placeholder_cells_become_image_instances_with_the_raw_foreground_as_id() {
        let state = image_state(&["\u{10EEEE}\u{030D}\u{0305}", "\u{10EEEE}\u{030D}\u{030D}"]);
        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        let mut buffers = InstanceBuffers::default();
        buffers.rebuild(&state, &mut atlas, &AnimationState::default());

        let (cw, ch) = (atlas.cell_width, atlas.cell_height);
        let id = 0x112233 as f32;
        let expected = [
            [0.0, 0.0, cw, ch, 0.0, 1.0, id, 0.0],
            [cw, 0.0, cw, ch, 1.0, 1.0, id, 0.0],
        ];
        assert_eq!(buffers.image_instances, expected.concat());
        assert_eq!(buffers.layers[0].image_count, 2);
        assert!(buffers.glyph_instances.is_empty());
        assert!(buffers.shaped_glyphs.is_empty());

        // A cached row emits the same instances.
        buffers.rebuild(&state, &mut atlas, &AnimationState::default());
        assert_eq!(buffers.image_instances, expected.concat());
    }

    #[test]
    fn placeholder_followed_by_an_empty_cell_is_two_cells_wide() {
        let state = image_state(&["\u{10EEEE}\u{0305}\u{0305}", ""]);
        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        let mut buffers = InstanceBuffers::default();
        buffers.rebuild(&state, &mut atlas, &AnimationState::default());

        assert_eq!(buffers.image_instances.len(), IMAGE_STRIDE_FLOATS);
        assert_eq!(buffers.image_instances[2], 2.0 * atlas.cell_width);
    }

    #[test]
    fn image_instances_move_with_smooth_scroll() {
        let mut state = image_state(&["\u{10EEEE}\u{0305}\u{0305}"]);
        state.batch_scroll.insert(
            1,
            BatchScrollInfo {
                grid_scroll_rows: 1,
                has_grid_scroll: true,
                grid_scroll_top: 0,
                grid_scroll_bot: 2,
                prev_viewport: None,
                had_viewport: false,
                had_resize: false,
            },
        );
        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        let mut anim = AnimationState::default();
        anim.on_redraw_flush(&mut state, atlas.cell_width, atlas.cell_height);
        let mut buffers = InstanceBuffers::default();
        buffers.rebuild(&state, &mut atlas, &anim);
        let before = buffers.image_instances[1];
        assert!(before > 0.0);

        anim.step(&state, atlas.cell_width, atlas.cell_height, 1.0 / 60.0);
        let delta = anim.grid_scroll_offset_px(1) - buffers.layers[0].applied_scroll_y;
        assert!(delta != 0.0);
        assert!(buffers.apply_animation_deltas(1, &anim));
        assert_eq!(buffers.image_instances[1], before + delta);
    }

    #[test]
    fn apply_animation_deltas_skips_rebuild_on_settle_without_margins() {
        let mut state = EditorState::default();
        state.resize_grid(1, 4, 4);
        state.grids.get_mut(&1).unwrap().grid.set_cell(0, 0, "A", 0);
        state.batch_scroll.insert(
            1,
            BatchScrollInfo {
                grid_scroll_rows: 1,
                has_grid_scroll: true,
                grid_scroll_top: 0,
                grid_scroll_bot: 4,
                prev_viewport: None,
                had_viewport: false,
                had_resize: false,
            },
        );

        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        let mut anim = AnimationState::default();
        anim.on_redraw_flush(&mut state, atlas.cell_width, atlas.cell_height);
        let mut buffers = InstanceBuffers::default();
        buffers.rebuild(&state, &mut atlas, &anim);

        assert!(!buffers.layers[0].has_margins);
        assert!(buffers.layers[0].applied_scroll_y > 0.0);

        // Settle the spring to exact 0.0
        assert!(anim.step(&state, atlas.cell_width, atlas.cell_height, 1.0));
        assert_eq!(anim.grid_scroll_offset_px(1), 0.0);

        assert!(buffers.apply_animation_deltas(1, &anim));
        assert_eq!(buffers.layers[0].applied_scroll_y, 0.0);
        assert_eq!(buffers.layers[0].scroll_offset_y, 0.0);
    }

    #[test]
    fn apply_animation_deltas_requests_rebuild_on_settle_with_viewport_margins() {
        let mut state = EditorState::default();
        state.resize_grid(1, 4, 4);
        state.grids.get_mut(&1).unwrap().grid.set_cell(1, 0, "A", 0);
        state.viewport_margins.insert(
            1,
            WinViewportMargins {
                win: 1,
                top: 1,
                bottom: 0,
                left: 0,
                right: 0,
            },
        );
        state.batch_scroll.insert(
            1,
            BatchScrollInfo {
                grid_scroll_rows: 1,
                has_grid_scroll: true,
                grid_scroll_top: 1,
                grid_scroll_bot: 4,
                prev_viewport: None,
                had_viewport: false,
                had_resize: false,
            },
        );

        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        let mut anim = AnimationState::default();
        anim.on_redraw_flush(&mut state, atlas.cell_width, atlas.cell_height);
        let mut buffers = InstanceBuffers::default();
        buffers.rebuild(&state, &mut atlas, &anim);

        assert!(buffers.layers[0].has_margins);
        assert!(anim.step(&state, atlas.cell_width, atlas.cell_height, 1.0));
        assert_eq!(anim.grid_scroll_offset_px(1), 0.0);

        assert!(!buffers.apply_animation_deltas(1, &anim));
    }

    #[test]
    fn apply_animation_deltas_requests_rebuild_on_settle_with_partial_scroll_bounds() {
        let mut state = EditorState::default();
        state.resize_grid(1, 4, 4);
        state.grids.get_mut(&1).unwrap().grid.set_cell(1, 0, "A", 0);
        state.batch_scroll.insert(
            1,
            BatchScrollInfo {
                grid_scroll_rows: 1,
                has_grid_scroll: true,
                grid_scroll_top: 1,
                grid_scroll_bot: 3,
                prev_viewport: None,
                had_viewport: false,
                had_resize: false,
            },
        );

        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        let mut anim = AnimationState::default();
        anim.on_redraw_flush(&mut state, atlas.cell_width, atlas.cell_height);
        let mut buffers = InstanceBuffers::default();
        buffers.rebuild(&state, &mut atlas, &anim);

        assert!(buffers.layers[0].has_margins);
        // Settling clears grid_scroll_bounds, so apply_animation_deltas must rely on layer.has_margins
        assert!(anim.step(&state, atlas.cell_width, atlas.cell_height, 1.0));
        assert_eq!(anim.grid_scroll_offset_px(1), 0.0);
        assert_eq!(anim.grid_scroll_bounds(1), None);

        assert!(!buffers.apply_animation_deltas(1, &anim));
    }
}
