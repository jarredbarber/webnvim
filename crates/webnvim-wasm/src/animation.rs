use std::collections::HashMap;

use crate::atlas::clamp_dpr;
use crate::grid::{CursorShape, EditorState, ResolvedLayer};

/// Angular frequency (rad/s) for per-window smooth vertical scrolling.
const SCROLL_OMEGA: f32 = 40.0;
/// Angular frequency (rad/s) for leading cursor edges.
const CURSOR_OMEGA_LEAD: f32 = 32.0;
/// Angular frequency (rad/s) for trailing cursor edges.
const CURSOR_OMEGA_TRAIL: f32 = 20.0;
/// Sub-pixel convergence threshold in CSS pixels for all springs (scaled by DPR).
const SETTLE_EPSILON_CSS_PX: f32 = 0.25;

#[derive(Debug, Clone, Copy, Default)]
pub struct CriticallyDampedSpring {
    pub value: f32,
    pub velocity: f32,
}

impl CriticallyDampedSpring {
    #[inline]
    pub fn snap(&mut self, target: f32) {
        self.value = target;
        self.velocity = 0.0;
    }

    /// Advances the critically damped spring toward `target` over `dt` seconds.
    /// Returns `true` if still active (not yet settled within `epsilon_px`).
    pub fn step(&mut self, target: f32, dt: f32, omega: f32, epsilon_px: f32) -> bool {
        let disp = self.value - target;
        if disp.abs() <= epsilon_px && self.velocity.abs() <= epsilon_px * 4.0 {
            self.snap(target);
            return false;
        }
        let e = (-omega * dt).exp();
        let next_disp = e * (disp + (self.velocity + omega * disp) * dt);
        let next_vel = e * (self.velocity - (self.velocity + omega * disp) * omega * dt);
        if next_disp.abs() <= epsilon_px && next_vel.abs() <= epsilon_px * 4.0 {
            self.snap(target);
            false
        } else {
            self.value = target + next_disp;
            self.velocity = next_vel;
            true
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct ScrollSpringEntry {
    spring: CriticallyDampedSpring,
    scroll_top: usize,
    scroll_bot: Option<usize>,
}

#[derive(Debug, Clone, Copy, Default)]
struct CursorSpring {
    initialized: bool,
    /// `[left, top, right, bottom]` edge springs in canvas pixels.
    edges: [CriticallyDampedSpring; 4],
    /// `[left, top, right, bottom]` target rect in canvas pixels.
    target: [f32; 4],
    active: bool,
}

impl CursorSpring {
    fn snap_to(&mut self, rect: [f32; 4]) {
        for (edge, &val) in self.edges.iter_mut().zip(rect.iter()) {
            edge.snap(val);
        }
        self.target = rect;
        self.initialized = true;
        self.active = false;
    }

    fn set_target(&mut self, rect: [f32; 4], animate: bool, cell_height: f32, epsilon_px: f32) {
        if !self.initialized || !animate {
            self.snap_to(rect);
            return;
        }
        let cur_cy = (self.edges[1].value + self.edges[3].value) * 0.5;
        let tgt_cy = (rect[1] + rect[3]) * 0.5;
        if (cur_cy - tgt_cy).abs() >= 0.5 * cell_height {
            self.snap_to(rect);
            return;
        }
        self.target = rect;
        let moved = (0..4).any(|i| (self.edges[i].value - rect[i]).abs() > epsilon_px);
        if moved {
            self.active = true;
        } else if !self.active {
            self.snap_to(rect);
        }
    }

    fn step(&mut self, dt: f32, epsilon_px: f32) -> bool {
        if !self.active {
            return false;
        }
        let cur_cx = (self.edges[0].value + self.edges[2].value) * 0.5;
        let tgt_cx = (self.target[0] + self.target[2]) * 0.5;
        let (omega_l, omega_r) = if tgt_cx > cur_cx + 0.01 {
            (CURSOR_OMEGA_TRAIL, CURSOR_OMEGA_LEAD)
        } else if tgt_cx < cur_cx - 0.01 {
            (CURSOR_OMEGA_LEAD, CURSOR_OMEGA_TRAIL)
        } else {
            (CURSOR_OMEGA_LEAD, CURSOR_OMEGA_LEAD)
        };

        let cur_cy = (self.edges[1].value + self.edges[3].value) * 0.5;
        let tgt_cy = (self.target[1] + self.target[3]) * 0.5;
        let (omega_t, omega_b) = if tgt_cy > cur_cy + 0.01 {
            (CURSOR_OMEGA_TRAIL, CURSOR_OMEGA_LEAD)
        } else if tgt_cy < cur_cy - 0.01 {
            (CURSOR_OMEGA_LEAD, CURSOR_OMEGA_TRAIL)
        } else {
            (CURSOR_OMEGA_LEAD, CURSOR_OMEGA_LEAD)
        };

        let omegas = [omega_l, omega_t, omega_r, omega_b];
        let mut any_active = false;
        for ((edge, &target), &omega) in self
            .edges
            .iter_mut()
            .zip(self.target.iter())
            .zip(omegas.iter())
        {
            if edge.step(target, dt, omega, epsilon_px) {
                any_active = true;
            }
        }
        self.active = any_active;
        true
    }

    fn anim_xywh(&self) -> [f32; 4] {
        let x0 = self.edges[0].value.min(self.edges[2].value);
        let x1 = self.edges[0].value.max(self.edges[2].value);
        let y0 = self.edges[1].value.min(self.edges[3].value);
        let y1 = self.edges[1].value.max(self.edges[3].value);
        [x0, y0, (x1 - x0).max(1.0), (y1 - y0).max(1.0)]
    }

    fn target_xywh(&self) -> [f32; 4] {
        let x0 = self.target[0].min(self.target[2]);
        let x1 = self.target[0].max(self.target[2]);
        let y0 = self.target[1].min(self.target[3]);
        let y1 = self.target[1].max(self.target[3]);
        [x0, y0, (x1 - x0).max(1.0), (y1 - y0).max(1.0)]
    }
}

#[derive(Debug, Clone)]
pub struct AnimationState {
    pub smooth_scroll: bool,
    pub cursor_animation: bool,
    dpr: f32,
    scrolls: HashMap<u64, ScrollSpringEntry>,
    cursor: CursorSpring,
}

impl Default for AnimationState {
    fn default() -> Self {
        Self {
            smooth_scroll: true,
            cursor_animation: false,
            dpr: 1.0,
            scrolls: HashMap::new(),
            cursor: CursorSpring::default(),
        }
    }
}

impl AnimationState {
    pub fn set_dpr(&mut self, dpr: f32) {
        self.dpr = clamp_dpr(dpr);
    }

    #[inline]
    pub fn scroll_settle_epsilon_px(&self) -> f32 {
        SETTLE_EPSILON_CSS_PX * self.dpr
    }
    pub fn set_preferences(
        &mut self,
        smooth_scroll: bool,
        cursor_animation: bool,
        state: &EditorState,
        cw: f32,
        ch: f32,
    ) -> bool {
        let mut changed = false;
        self.smooth_scroll = smooth_scroll;
        self.cursor_animation = cursor_animation;

        if !smooth_scroll && !self.scrolls.is_empty() {
            self.scrolls.clear();
            changed = true;
        }
        if !cursor_animation && self.cursor.active {
            let layers = state.visible_layers();
            if let Some(target) = self.compute_cursor_target(state, &layers, cw, ch) {
                self.cursor.snap_to(target);
            } else {
                self.cursor.active = false;
            }
            changed = true;
        }
        changed
    }

    pub fn snap_all(&mut self, state: &EditorState, cw: f32, ch: f32) {
        self.scrolls.clear();
        let layers = state.visible_layers();
        if let Some(target) = self.compute_cursor_target(state, &layers, cw, ch) {
            self.cursor.snap_to(target);
        } else {
            self.cursor.initialized = false;
            self.cursor.active = false;
        }
    }

    pub fn has_active_animations(&self) -> bool {
        !self.scrolls.is_empty() || self.cursor.active
    }

    pub fn is_cursor_animating(&self) -> bool {
        self.cursor.active
    }

    pub fn grid_scroll_offset_px(&self, grid_id: u64) -> f32 {
        self.scrolls.get(&grid_id).map_or(0.0, |e| e.spring.value)
    }

    pub fn grid_scroll_bounds(&self, grid_id: u64) -> Option<(usize, usize)> {
        self.scrolls
            .get(&grid_id)
            .and_then(|e| e.scroll_bot.map(|bot| (e.scroll_top, bot)))
    }

    pub fn cursor_anim_xywh(&self) -> [f32; 4] {
        self.cursor.anim_xywh()
    }

    pub fn cursor_target_xywh(&self) -> [f32; 4] {
        self.cursor.target_xywh()
    }

    fn update_cursor_target(
        &mut self,
        state: &EditorState,
        layers: &[ResolvedLayer],
        cw: f32,
        ch: f32,
    ) {
        if let Some(target) = self.compute_cursor_target(state, layers, cw, ch) {
            let epsilon_px = self.scroll_settle_epsilon_px();
            self.cursor
                .set_target(target, self.cursor_animation, ch, epsilon_px);
        } else {
            self.cursor.active = false;
            self.cursor.initialized = false;
            for edge in &mut self.cursor.edges {
                edge.velocity = 0.0;
            }
        }
    }

    /// Processes accumulated redraw events at `flush` to update scroll and cursor springs.
    pub fn on_redraw_flush(&mut self, state: &mut EditorState, cw: f32, ch: f32) {
        for gid in state.removed_anim_grids.drain(..) {
            self.scrolls.remove(&gid);
        }

        let layers = state.visible_layers();
        self.scrolls
            .retain(|gid, _| layers.iter().any(|l| l.grid_id == *gid));

        for (grid_id, batch) in state.batch_scroll.drain() {
            if batch.had_resize {
                self.scrolls.remove(&grid_id);
                continue;
            }
            let Some(layer) = layers.iter().find(|l| l.grid_id == grid_id) else {
                continue;
            };

            let delta_lines = if batch.had_viewport {
                if let Some(vp) = state.viewports.get(&grid_id) {
                    if vp.scroll_delta != 0 {
                        vp.scroll_delta
                    } else if batch.has_grid_scroll && batch.grid_scroll_rows != 0 {
                        batch.grid_scroll_rows
                    } else if let Some(prev) = batch.prev_viewport {
                        if prev.win == vp.win
                            && prev.line_count == vp.line_count
                            && vp.topline != prev.topline
                        {
                            vp.topline as i64 - prev.topline as i64
                        } else {
                            0
                        }
                    } else {
                        0
                    }
                } else {
                    0
                }
            } else if batch.has_grid_scroll {
                batch.grid_scroll_rows
            } else {
                0
            };

            if self.smooth_scroll && delta_lines != 0 {
                let max_offset = (layer.height.max(1) as f32) * ch * 1.5;
                let entry = self.scrolls.entry(grid_id).or_default();
                entry.spring.value =
                    (entry.spring.value + delta_lines as f32 * ch).clamp(-max_offset, max_offset);
                if !state.viewport_margins.contains_key(&grid_id)
                    && batch.has_grid_scroll
                    && batch.grid_scroll_bot > batch.grid_scroll_top
                {
                    entry.scroll_top = batch.grid_scroll_top;
                    entry.scroll_bot = Some(batch.grid_scroll_bot);
                } else {
                    entry.scroll_top = 0;
                    entry.scroll_bot = None;
                }
            }
        }

        if !self.smooth_scroll {
            self.scrolls.clear();
        }

        self.update_cursor_target(state, &layers, cw, ch);
    }

    /// Advances all active springs by `dt_secs`. Returns `true` if any render state changed.
    pub fn step(&mut self, state: &EditorState, cw: f32, ch: f32, dt_secs: f32) -> bool {
        if !dt_secs.is_finite() || dt_secs <= 0.0 {
            return false;
        }
        let dt = dt_secs.min(1.0);
        let mut changed = false;

        if !self.scrolls.is_empty() {
            let epsilon_px = self.scroll_settle_epsilon_px();
            let mut settled = Vec::new();
            for (&gid, entry) in &mut self.scrolls {
                if !entry.spring.step(0.0, dt, SCROLL_OMEGA, epsilon_px) {
                    settled.push(gid);
                }
                changed = true;
            }
            for gid in settled {
                self.scrolls.remove(&gid);
            }
        }

        let layers = state.visible_layers();
        if let Some(target) = self.compute_cursor_target(state, &layers, cw, ch) {
            if self.cursor.active {
                self.cursor.target = target;
                if self.cursor.step(dt, self.scroll_settle_epsilon_px()) {
                    changed = true;
                }
            } else if changed || !self.cursor.initialized {
                // Keep stationary cursor locked to its scrolling line
                self.cursor.snap_to(target);
            }
        } else if self.cursor.active {
            self.cursor.active = false;
            self.cursor.initialized = false;
            for edge in &mut self.cursor.edges {
                edge.velocity = 0.0;
            }
            changed = true;
        }

        changed
    }

    fn compute_cursor_target(
        &self,
        state: &EditorState,
        layers: &[ResolvedLayer],
        cw: f32,
        ch: f32,
    ) -> Option<[f32; 4]> {
        let (cursor_grid, cursor_row, cursor_col) =
            (state.cursor_grid, state.cursor_row, state.cursor_col);
        let layer = layers.iter().find(|l| l.grid_id == cursor_grid)?;
        let row = cursor_row.min(layer.height.saturating_sub(1));
        let col = cursor_col.min(layer.width.saturating_sub(1));

        let scroll_y = self.scroll_offset_for_row(state, layer.grid_id, layer.height, row);
        let gx = layer.col * cw + col as f32 * cw;
        let gy = layer.row * ch + row as f32 * ch + scroll_y;

        let mode = state.current_mode();
        let shape = if state.cursor_style_enabled {
            mode.cursor_shape
        } else {
            CursorShape::Block
        };

        let rect = match shape {
            CursorShape::Block => [gx, gy, gx + cw, gy + ch],
            CursorShape::Vertical => {
                let pct = (mode.cell_percentage.clamp(10, 100) as f32) / 100.0;
                let w = (cw * pct).max(2.0);
                [gx, gy, gx + w, gy + ch]
            }
            CursorShape::Horizontal => {
                let pct = (mode.cell_percentage.clamp(10, 100) as f32) / 100.0;
                let h = (ch * pct).max(2.0);
                [gx, gy + ch - h, gx + cw, gy + ch]
            }
        };
        Some(rect)
    }

    pub fn scrollable_row_range(
        &self,
        state: &EditorState,
        grid_id: u64,
        row_limit: usize,
    ) -> (usize, usize) {
        if let Some(margins) = state.viewport_margins.get(&grid_id) {
            let top = (margins.top as usize).min(row_limit);
            let bot = row_limit.saturating_sub(margins.bottom as usize).max(top);
            (top, bot)
        } else if let Some((t, b)) = self.grid_scroll_bounds(grid_id) {
            let top = t.min(row_limit);
            let bot = b.min(row_limit).max(top);
            (top, bot)
        } else {
            (0, row_limit)
        }
    }

    fn scroll_offset_for_row(
        &self,
        state: &EditorState,
        grid_id: u64,
        row_limit: usize,
        row: usize,
    ) -> f32 {
        let offset = self.grid_scroll_offset_px(grid_id);
        if offset == 0.0 {
            return 0.0;
        }
        let (top, bot) = self.scrollable_row_range(state, grid_id, row_limit);
        if row >= top && row < bot {
            offset
        } else {
            0.0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grid::BatchScrollInfo;

    fn make_scroll_state(rows: usize, delta_rows: i64) -> EditorState {
        let mut state = EditorState::default();
        state.resize_grid(1, 20, rows);
        state.batch_scroll.insert(
            1,
            BatchScrollInfo {
                grid_scroll_rows: delta_rows,
                has_grid_scroll: true,
                grid_scroll_top: 0,
                grid_scroll_bot: rows,
                prev_viewport: None,
                had_viewport: false,
                had_resize: false,
            },
        );
        state
    }

    fn measure_settle_ms(delta_rows: i64, dpr: f32) -> (u32, f32) {
        let mut state = make_scroll_state(40, delta_rows);
        let ch = 22.0 * dpr;
        let cw = 10.0 * dpr;
        let mut anim = AnimationState::default();
        anim.set_dpr(dpr);
        anim.on_redraw_flush(&mut state, cw, ch);

        let initial = anim.grid_scroll_offset_px(1);
        assert!((initial - delta_rows as f32 * ch).abs() < 1e-3);

        let mut prev = initial;
        let mut step_ms = 0_u32;
        let mut halfway_ms = 0_u32;
        let dt_ms = 4_u32;
        let dt = dt_ms as f32 / 1000.0;

        while anim.has_active_animations() && step_ms < 2000 {
            anim.step(&state, cw, ch, dt);
            step_ms += dt_ms;
            let cur = anim.grid_scroll_offset_px(1);
            // Monotonic decay with zero overshoot
            assert!(cur >= 0.0, "overshoot at {step_ms}ms (dpr={dpr}): {cur}");
            assert!(cur <= prev + 1e-4, "non-monotonic at {step_ms}ms (dpr={dpr}): {cur} > {prev}");
            if halfway_ms == 0 && cur <= initial * 0.5 {
                halfway_ms = step_ms;
            }
            prev = cur;
        }
        assert!(!anim.has_active_animations(), "failed to settle within 2s (dpr={dpr})");
        assert_eq!(anim.grid_scroll_offset_px(1), 0.0);
        (halfway_ms, step_ms as f32)
    }

    #[test]
    fn scroll_spring_settles_fast_and_identically_on_1x_and_2x_dpr() {
        // Single-line keyboard scrolls animate through the fast spring (no discontinuity
        // between 1-line and multi-line scrolls) and settle identically across 1x and 2x DPR.
        let (half_1x_1l, settle_1x_1l) = measure_settle_ms(1, 1.0);
        let (half_2x_1l, settle_2x_1l) = measure_settle_ms(1, 2.0);
        assert!(half_1x_1l <= 60, "1x 1-line 50% response too slow: {half_1x_1l}ms");
        assert!(half_2x_1l <= 60, "2x 1-line 50% response too slow: {half_2x_1l}ms");
        assert!(settle_1x_1l <= 260.0, "1x 1-line settle too slow: {settle_1x_1l}ms");
        assert!(settle_2x_1l <= 260.0, "2x 1-line settle too slow: {settle_2x_1l}ms");
        assert_eq!(settle_1x_1l, settle_2x_1l);

        let (_half_1x_15l, settle_1x_15l) = measure_settle_ms(15, 1.0);
        let (_half_2x_15l, settle_2x_15l) = measure_settle_ms(15, 2.0);
        assert!(settle_1x_15l <= 340.0, "1x 15-line settle too slow: {settle_1x_15l}ms");
        assert!(settle_2x_15l <= 340.0, "2x 15-line settle too slow: {settle_2x_15l}ms");
        assert_eq!(settle_1x_15l, settle_2x_15l);
    }

    #[test]
    fn scroll_settle_epsilon_scales_with_clamped_dpr() {
        let mut anim = AnimationState::default();
        assert!((anim.scroll_settle_epsilon_px() - SETTLE_EPSILON_CSS_PX).abs() < 1e-6);

        anim.set_dpr(2.0);
        assert!((anim.scroll_settle_epsilon_px() - SETTLE_EPSILON_CSS_PX * 2.0).abs() < 1e-6);

        anim.set_dpr(0.0);
        assert!((anim.scroll_settle_epsilon_px() - SETTLE_EPSILON_CSS_PX).abs() < 1e-6);
    }
}
