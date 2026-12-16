use std::collections::VecDeque;

use crate::grid::{Cell, CellText, EditorState, LayerKind, WinViewportMargins};

/// Milliseconds to suppress speculative predictions after an operator/command/unpredictable key.
const SUPPRESSION_MS: f64 = 600.0;
/// Milliseconds after which unconfirmed pending operations expire.
const EXPIRY_MS: f64 = 1500.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PredictionConfig {
    pub enabled: bool,
    pub underline: bool,
}

impl Default for PredictionConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            underline: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpKind {
    InsertChar(char),
    Backspace,
    InsertLeft,
    InsertRight,
    NormalLeft,
    NormalDown,
    NormalUp,
    NormalRight,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PendingOp {
    pub kind: OpKind,
    pub created_at_ms: f64,
}

#[derive(Debug, Clone)]
pub struct PredictionOverlay {
    pub grid_id: u64,
    pub cursor_row: usize,
    pub cursor_col: usize,
    pub edited_row: Option<usize>,
    pub row_cells: Vec<Cell>,
    pub unconfirmed: Vec<bool>,
}

#[derive(Debug, Clone)]
struct AnchorState {
    grid_id: u64,
    grid_epoch: u64,
    grid_rows: usize,
    mode: String,
    viewport_topline: Option<u64>,
    row: usize,
    col: usize,
    min_editable_col: usize,
    col_limit: usize,
    row_snapshot: Vec<Cell>,
}

#[derive(Debug, Clone)]
struct SimState {
    row: usize,
    col: usize,
    curswant: usize,
    row_cells: Vec<Cell>,
    unconfirmed: Vec<bool>,
    trailing_ws_end: usize,
    edited: bool,
}

#[derive(Debug, Default)]
pub struct PredictionEngine {
    pub config: PredictionConfig,
    ops: VecDeque<PendingOp>,
    anchor: Option<AnchorState>,
    overlay: Option<PredictionOverlay>,
    overlay_version: u64,
    suppressed_until_ms: f64,
    suppressed_from_mode: Option<String>,
    suppressed_mode_version: u32,
    suppressed_left_origin_mode: bool,
    unflushed_dirty: bool,
    last_now_ms: f64,
}

impl PredictionEngine {
    pub fn new(config: PredictionConfig) -> Self {
        Self {
            config,
            ..Default::default()
        }
    }

    pub fn overlay(&self) -> Option<&PredictionOverlay> {
        if self.unflushed_dirty {
            None
        } else {
            self.overlay.as_ref()
        }
    }

    pub fn overlay_version(&self) -> u64 {
        self.overlay_version
    }

    pub fn pending_count(&self) -> usize {
        self.ops.len()
    }

    pub fn last_now_ms(&self) -> f64 {
        self.last_now_ms
    }

    /// Returns the remaining milliseconds until the oldest pending op expires,
    /// or `0.0` when no predictions are pending.
    pub fn next_expiry_delay_ms(&self, now_ms: f64) -> f64 {
        let Some(front) = self.ops.front() else {
            return 0.0;
        };
        (front.created_at_ms + EXPIRY_MS - now_ms).max(0.0)
    }

    pub fn effective_cursor(&self, state: &EditorState) -> (u64, usize, usize) {
        if let Some(ov) = self.overlay() {
            (ov.grid_id, ov.cursor_row, ov.cursor_col)
        } else {
            (state.cursor_grid, state.cursor_row, state.cursor_col)
        }
    }

    fn activate_suppression(&mut self, state: &EditorState, now_ms: f64) {
        self.suppressed_until_ms = now_ms + SUPPRESSION_MS;
        self.suppressed_from_mode = Some(state.current_mode_name.clone());
        self.suppressed_mode_version = state.mode_version;
        self.suppressed_left_origin_mode = false;
    }

    fn clear_suppression(&mut self) {
        self.suppressed_until_ms = 0.0;
        self.suppressed_from_mode = None;
        self.suppressed_mode_version = 0;
        self.suppressed_left_origin_mode = false;
    }

    /// Marks that `EditorState` received an unflushed (`flushed == false`) redraw frame.
    /// Suspends overlay synthesis until `on_redraw_flush` reconciles the settled frame.
    pub fn on_unflushed_redraw(&mut self) {
        self.unflushed_dirty = true;
    }

    /// Clears all pending ops and overlay state. Returns `true` if an overlay was active.
    pub fn clear(&mut self) -> bool {
        let had_overlay = self.overlay.is_some() || !self.ops.is_empty();
        self.ops.clear();
        self.anchor = None;
        if self.overlay.take().is_some() {
            self.overlay_version = self.overlay_version.wrapping_add(1);
        }
        had_overlay
    }

    /// Resets all prediction and suppression state (e.g. on session re-attach).
    pub fn reset(&mut self) -> bool {
        self.clear_suppression();
        self.unflushed_dirty = false;
        self.clear()
    }

    /// Updates config preferences. Returns `true` if visible rendering may have changed.
    pub fn set_prefs(&mut self, enabled: bool, underline: bool) -> bool {
        let prev = self.config;
        self.config = PredictionConfig { enabled, underline };
        if !enabled {
            self.clear_suppression();
            return self.clear();
        }
        prev.underline != underline && self.overlay().is_some_and(|o| o.edited_row.is_some())
    }

    /// Expires predictions older than `1500.0 ms`. Returns `true` if the overlay cleared.
    pub fn expire(&mut self, now_ms: f64) -> bool {
        self.last_now_ms = self.last_now_ms.max(now_ms);
        if let Some(front) = self.ops.front() {
            if now_ms - front.created_at_ms > EXPIRY_MS {
                return self.clear();
            }
        }
        false
    }

    /// Speculatively predicts a single input key string in the current editor state.
    /// Never mutates `EditorState`. Returns `true` if the visual overlay or cursor changed.
    pub fn predict_input(&mut self, state: &EditorState, keys: &str, now_ms: f64) -> bool {
        self.last_now_ms = self.last_now_ms.max(now_ms);

        if !self.config.enabled || keys.is_empty() || !Self::can_predict_in_state(state) {
            return self.clear();
        }

        if self.unflushed_dirty {
            if parse_predictable_key(&state.current_mode_name, keys).is_none() {
                self.activate_suppression(state, now_ms);
            }
            return self.clear();
        }

        let mut changed = self.expire(now_ms);

        let Some(kind) = parse_predictable_key(&state.current_mode_name, keys) else {
            changed |= self.clear();
            self.activate_suppression(state, now_ms);
            return changed;
        };

        if now_ms < self.suppressed_until_ms {
            changed |= self.clear();
            return changed;
        }
        self.clear_suppression();

        // Ensure any existing anchor still matches authoritative state (mode, grid, epoch, topline, dims).
        if let Some(anchor) = &self.anchor {
            if !anchor_matches_state_frame(anchor, state) {
                changed |= self.clear();
            }
        }

        if self.anchor.is_none() {
            let Some(anchor) = build_anchor(state) else {
                return changed | self.clear();
            };
            self.anchor = Some(anchor);
        }

        let Some(anchor) = &self.anchor else {
            return changed;
        };

        // Simulate existing ops + candidate op to check bounds and detect no-ops / boundary clears.
        let Ok(prev_sim) = simulate_ops(state, anchor, self.ops.as_slices()) else {
            return changed | self.clear();
        };
        let candidate = PendingOp {
            kind,
            created_at_ms: now_ms,
        };
        let mut next_sim = prev_sim.clone();
        if apply_op(state, anchor, &mut next_sim, kind).is_err() {
            // Right-margin wrap/scroll boundary or invalid state: clear and briefly suppress.
            let cleared = self.clear();
            self.activate_suppression(state, now_ms);
            return changed | cleared;
        }

        if next_sim.row == prev_sim.row
            && next_sim.col == prev_sim.col
            && next_sim.row_cells == prev_sim.row_cells
        {
            // Clamped boundary no-op (e.g. 'k' at row 0, 'h' or '<BS>' at gutter): keep existing overlay.
            return changed;
        }

        self.ops.push_back(candidate);
        self.overlay = Some(build_overlay(anchor, next_sim));
        self.overlay_version = self.overlay_version.wrapping_add(1);
        true
    }

    /// Reconciles pending predictions against the latest authoritative `EditorState` on `flush`.
    /// Returns `true` if the overlay or cursor changed.
    pub fn on_redraw_flush(&mut self, state: &EditorState, now_ms: f64) -> bool {
        self.last_now_ms = self.last_now_ms.max(now_ms);
        self.unflushed_dirty = false;
        let has_float = has_visible_float(state);
        if self.suppressed_until_ms > 0.0 {
            if now_ms >= self.suppressed_until_ms {
                self.clear_suppression();
            } else {
                let mode = state.current_mode_name.as_str();
                if self
                    .suppressed_from_mode
                    .as_deref()
                    .is_some_and(|from| from != mode)
                {
                    self.suppressed_left_origin_mode = true;
                }
                let mode_transitioned = self.suppressed_left_origin_mode
                    || state.mode_version != self.suppressed_mode_version;
                if !has_float && mode_transitioned && (mode == "insert" || mode == "normal") {
                    self.clear_suppression();
                }
            }
        }

        if self.ops.is_empty() {
            return self.clear();
        }

        if !self.config.enabled || has_float {
            return self.clear();
        }

        let Some(anchor) = self.anchor.as_ref() else {
            return self.clear();
        };

        if !anchor_matches_state_frame(anchor, state) {
            return self.clear();
        }
        if state
            .batch_scroll
            .get(&anchor.grid_id)
            .is_some_and(|b| b.has_grid_scroll || b.had_resize)
        {
            return self.clear();
        }

        let Some(grid) = state.grid(anchor.grid_id) else {
            return self.clear();
        };

        // Longest-prefix match: try confirming k = ops.len() down to 1.
        let n = self.ops.len();
        let ops_vec: Vec<PendingOp> = self.ops.iter().copied().collect();
        let mut matched_k = 0;

        for k in (1..=n).rev() {
            let Ok(sim) = simulate_ops(state, anchor, (&ops_vec[..k], &[])) else {
                continue;
            };
            if sim.row != state.cursor_row || sim.col != state.cursor_col {
                continue;
            }
            if anchor.mode == "insert"
                && !rows_text_match(
                    grid.row_cells(anchor.row),
                    &sim.row_cells,
                    anchor.min_editable_col,
                    anchor.col_limit,
                )
            {
                continue;
            }
            matched_k = k;
            break;
        }

        if matched_k >= 1 {
            self.ops.drain(..matched_k);
            if self.ops.is_empty() {
                self.anchor = None;
                self.overlay = None;
                self.overlay_version = self.overlay_version.wrapping_add(1);
                return true;
            }
            let Some(new_anchor) = build_anchor(state) else {
                return self.clear();
            };
            let Ok(sim) = simulate_ops(state, &new_anchor, self.ops.as_slices()) else {
                return self.clear();
            };
            self.overlay = Some(build_overlay(&new_anchor, sim));
            self.anchor = Some(new_anchor);
            self.overlay_version = self.overlay_version.wrapping_add(1);
            return true;
        }

        // k == 0: check if authoritative cursor & anchor row are completely unchanged
        // (unrelated redraw such as clock/statusline update).
        let cursor_unchanged =
            state.cursor_row == anchor.row && state.cursor_col == anchor.col;
        let row_unchanged = rows_text_match(
            grid.row_cells(anchor.row),
            &anchor.row_snapshot,
            anchor.min_editable_col,
            anchor.col_limit,
        );

        if cursor_unchanged && row_unchanged {
            return self.expire(now_ms);
        }

        self.clear()
    }

    fn can_predict_in_state(state: &EditorState) -> bool {
        if has_visible_float(state) {
            return false;
        }
        let Some(grid) = state.grid(state.cursor_grid) else {
            return false;
        };
        grid.cols > 0
            && grid.rows > 0
            && state.cursor_row < grid.rows
            && state.cursor_col < grid.cols
    }
}

#[inline]
fn has_visible_float(state: &EditorState) -> bool {
    state
        .visible_layers()
        .iter()
        .any(|l| l.kind == LayerKind::Float)
}

fn parse_predictable_key(mode: &str, keys: &str) -> Option<OpKind> {
    match mode {
        "insert" => match keys {
            "<Space>" => Some(OpKind::InsertChar(' ')),
            "<lt>" => Some(OpKind::InsertChar('<')),
            "<BS>" => Some(OpKind::Backspace),
            "<Left>" => Some(OpKind::InsertLeft),
            "<Right>" => Some(OpKind::InsertRight),
            _ if keys.len() == 1 => {
                let b = keys.as_bytes()[0];
                (0x20..=0x7E).contains(&b).then_some(OpKind::InsertChar(b as char))
            }
            _ => None,
        },
        "normal" => match keys {
            "h" | "<Left>" => Some(OpKind::NormalLeft),
            "j" | "<Down>" => Some(OpKind::NormalDown),
            "k" | "<Up>" => Some(OpKind::NormalUp),
            "l" | "<Right>" => Some(OpKind::NormalRight),
            _ => None,
        },
        _ => None,
    }
}

fn anchor_matches_state_frame(anchor: &AnchorState, state: &EditorState) -> bool {
    if state.current_mode_name != anchor.mode || state.cursor_grid != anchor.grid_id {
        return false;
    }
    let Some(grid) = state.grid(anchor.grid_id) else {
        return false;
    };
    if grid.epoch != anchor.grid_epoch
        || grid.rows != anchor.grid_rows
        || grid.cols != anchor.row_snapshot.len()
        || anchor.row >= grid.rows
    {
        return false;
    }
    let topline = state.viewports.get(&anchor.grid_id).map(|v| v.topline);
    topline == anchor.viewport_topline
}

fn build_anchor(state: &EditorState) -> Option<AnchorState> {
    let grid_id = state.cursor_grid;
    let grid = state.grid(grid_id)?;
    if grid.cols == 0
        || grid.rows == 0
        || state.cursor_row >= grid.rows
        || state.cursor_col >= grid.cols
    {
        return None;
    }
    let margins = state.viewport_margins.get(&grid_id);
    let col_limit = grid
        .cols
        .saturating_sub(margins.map_or(0, |m| m.right as usize))
        .min(grid.cols);
    if col_limit == 0 {
        return None;
    }
    let row_snapshot = grid.row_cells(state.cursor_row).to_vec();
    let max_gutter = if state.current_mode_name == "insert" {
        Some(state.cursor_col)
    } else {
        None
    };
    let min_editable_col =
        row_min_editable_col(&row_snapshot, margins, max_gutter).min(col_limit.saturating_sub(1));

    Some(AnchorState {
        grid_id,
        grid_epoch: grid.epoch,
        grid_rows: grid.rows,
        mode: state.current_mode_name.clone(),
        viewport_topline: state.viewports.get(&grid_id).map(|v| v.topline),
        row: state.cursor_row,
        col: state.cursor_col,
        min_editable_col,
        col_limit,
        row_snapshot,
    })
}

fn build_overlay(anchor: &AnchorState, sim: SimState) -> PredictionOverlay {
    let edited_row = (anchor.mode == "insert"
        && (sim.edited || sim.row_cells != anchor.row_snapshot))
        .then_some(anchor.row);
    PredictionOverlay {
        grid_id: anchor.grid_id,
        cursor_row: sim.row,
        cursor_col: sim.col,
        edited_row,
        row_cells: if edited_row.is_some() {
            sim.row_cells
        } else {
            Vec::new()
        },
        unconfirmed: if edited_row.is_some() {
            sim.unconfirmed
        } else {
            Vec::new()
        },
    }
}

fn simulate_ops(
    state: &EditorState,
    anchor: &AnchorState,
    ops: (&[PendingOp], &[PendingOp]),
) -> Result<SimState, ()> {
    let is_insert = anchor.mode == "insert";
    let mut sim = SimState {
        row: anchor.row,
        col: anchor.col,
        curswant: anchor.col,
        row_cells: if is_insert {
            anchor.row_snapshot.clone()
        } else {
            Vec::new()
        },
        unconfirmed: if is_insert {
            vec![false; anchor.row_snapshot.len()]
        } else {
            Vec::new()
        },
        trailing_ws_end: anchor.col,
        edited: false,
    };
    for op in ops.0.iter().chain(ops.1.iter()) {
        apply_op(state, anchor, &mut sim, op.kind)?;
    }
    Ok(sim)
}

#[inline]
fn is_continuation(cells: &[Cell], col: usize) -> bool {
    cells.get(col).is_some_and(|c| c.as_str().is_empty())
}

#[inline]
fn snap_left_from_continuation(cells: &[Cell], mut col: usize, min_col: usize) -> usize {
    while col > min_col && is_continuation(cells, col) {
        col -= 1;
    }
    col.max(min_col)
}

#[inline]
fn step_left_cell(cells: &[Cell], col: usize, min_col: usize) -> usize {
    if col <= min_col {
        return min_col;
    }
    snap_left_from_continuation(cells, col - 1, min_col)
}

#[inline]
fn step_right_cell(cells: &[Cell], col: usize, max_col: usize) -> usize {
    if col >= max_col {
        return max_col;
    }
    let mut next = col + 1;
    while next < max_col && is_continuation(cells, next) {
        next += 1;
    }
    next.min(max_col)
}

fn apply_op(
    state: &EditorState,
    anchor: &AnchorState,
    sim: &mut SimState,
    kind: OpKind,
) -> Result<(), ()> {
    match kind {
        OpKind::InsertChar(ch) => {
            if sim.col + 1 >= anchor.col_limit || is_continuation(&sim.row_cells, sim.col) {
                return Err(());
            }
            let hl_id = if sim.col > anchor.min_editable_col {
                sim.row_cells[sim.col - 1].hl_id
            } else if sim.col < anchor.col_limit {
                sim.row_cells[sim.col].hl_id
            } else {
                0
            };
            let pushed_off_continuation = is_continuation(&sim.row_cells, anchor.col_limit - 1);
            for c in (sim.col + 1..anchor.col_limit).rev() {
                sim.row_cells[c] = sim.row_cells[c - 1].clone();
                sim.unconfirmed[c] = sim.unconfirmed[c - 1];
            }
            if pushed_off_continuation {
                // Lead cell shifted into `col_limit - 1` lost its `""` continuation partner.
                sim.row_cells[anchor.col_limit - 1] = Cell::default();
                sim.unconfirmed[anchor.col_limit - 1] = false;
            }
            let mut utf8 = [0_u8; 4];
            let s = ch.encode_utf8(&mut utf8);
            sim.row_cells[sim.col] = Cell {
                text: CellText::from_text(s),
                hl_id,
            };
            sim.unconfirmed[sim.col] = true;
            sim.col += 1;
            if sim.col <= sim.trailing_ws_end {
                sim.trailing_ws_end =
                    (sim.trailing_ws_end + 1).min(anchor.col_limit.saturating_sub(1));
            } else {
                sim.trailing_ws_end = sim.col;
            }
            sim.edited = true;
        }
        OpKind::Backspace => {
            if sim.col > anchor.min_editable_col {
                let blank_hl = sim
                    .row_cells
                    .get(anchor.col_limit.saturating_sub(1))
                    .filter(|c| c.as_str() == " ")
                    .map_or(0, |c| c.hl_id);
                let del_col = sim.col - 1;
                let width = if is_continuation(&sim.row_cells, del_col) {
                    if del_col == anchor.min_editable_col
                        || is_continuation(&sim.row_cells, del_col - 1)
                    {
                        return Err(());
                    }
                    2
                } else {
                    1
                };
                let start_col = sim.col - width;
                for c in start_col..anchor.col_limit.saturating_sub(width) {
                    sim.row_cells[c] = sim.row_cells[c + width].clone();
                    sim.unconfirmed[c] = sim.unconfirmed[c + width];
                }
                for c in anchor.col_limit.saturating_sub(width)..anchor.col_limit {
                    sim.row_cells[c] = Cell {
                        text: CellText::SPACE,
                        hl_id: blank_hl,
                    };
                    sim.unconfirmed[c] = false;
                }
                if sim.col <= sim.trailing_ws_end {
                    sim.trailing_ws_end =
                        sim.trailing_ws_end.saturating_sub(width).max(start_col);
                }
                sim.col = start_col;
                sim.edited = true;
            }
        }
        OpKind::InsertLeft => {
            sim.col = step_left_cell(&sim.row_cells, sim.col, anchor.min_editable_col);
        }
        OpKind::InsertRight => {
            let last_content = (anchor.min_editable_col..anchor.col_limit)
                .rfind(|&c| sim.row_cells[c].as_str() != " " || sim.unconfirmed[c]);
            let content_end = last_content.map_or(anchor.min_editable_col, |c| {
                (c + 1).min(anchor.col_limit.saturating_sub(1))
            });
            let insert_limit = snap_left_from_continuation(
                &sim.row_cells,
                content_end
                    .max(sim.trailing_ws_end)
                    .min(anchor.col_limit.saturating_sub(1)),
                anchor.min_editable_col,
            );
            let next = step_right_cell(&sim.row_cells, sim.col, insert_limit);
            sim.col = snap_left_from_continuation(
                &sim.row_cells,
                next.min(insert_limit).max(anchor.min_editable_col),
                anchor.min_editable_col,
            );
        }
        OpKind::NormalLeft | OpKind::NormalRight | OpKind::NormalDown | OpKind::NormalUp => {
            let grid = state.grid(anchor.grid_id).ok_or(())?;
            let margins = state.viewport_margins.get(&anchor.grid_id);
            let row_top = margins.map_or(0, |m| m.top as usize).min(grid.rows);
            let row_bot = grid
                .rows
                .saturating_sub(margins.map_or(0, |m| m.bottom as usize))
                .max(row_top);
            if row_top >= row_bot {
                return Err(());
            }
            let max_row = row_bot - 1;
            let col_limit = grid
                .cols
                .saturating_sub(margins.map_or(0, |m| m.right as usize))
                .min(grid.cols);
            if col_limit == 0 {
                return Err(());
            }

            match kind {
                OpKind::NormalLeft => {
                    let cells = grid.row_cells(sim.row);
                    let min_col = row_min_editable_col(cells, margins, None).min(col_limit - 1);
                    sim.col = step_left_cell(cells, sim.col, min_col);
                    sim.curswant = sim.col;
                }
                OpKind::NormalRight => {
                    let cells = grid.row_cells(sim.row);
                    let (min_col, end_col) = normal_row_bounds(cells, margins, col_limit);
                    let next = step_right_cell(cells, sim.col, end_col);
                    sim.col = snap_left_from_continuation(
                        cells,
                        next.min(end_col).max(min_col),
                        min_col,
                    );
                    sim.curswant = sim.col;
                }
                OpKind::NormalDown => {
                    sim.row = (sim.row + 1).min(max_row).max(row_top);
                    let cells = grid.row_cells(sim.row);
                    let (min_col, end_col) = normal_row_bounds(cells, margins, col_limit);
                    sim.col = snap_left_from_continuation(
                        cells,
                        sim.curswant.clamp(min_col, end_col),
                        min_col,
                    );
                }
                OpKind::NormalUp => {
                    sim.row = sim.row.saturating_sub(1).max(row_top).min(max_row);
                    let cells = grid.row_cells(sim.row);
                    let (min_col, end_col) = normal_row_bounds(cells, margins, col_limit);
                    sim.col = snap_left_from_continuation(
                        cells,
                        sim.curswant.clamp(min_col, end_col),
                        min_col,
                    );
                }
                _ => unreachable!(),
            }
        }
    }
    Ok(())
}

fn normal_row_bounds(
    cells: &[Cell],
    margins: Option<&WinViewportMargins>,
    col_limit: usize,
) -> (usize, usize) {
    if col_limit == 0 || cells.is_empty() {
        return (0, 0);
    }
    let limit = col_limit.min(cells.len());
    let min_col = row_min_editable_col(cells, margins, None).min(limit - 1);
    let last_non_space = (min_col..limit).rfind(|&c| {
        let t = cells[c].as_str();
        t != " " && !t.is_empty()
    });
    let end_col = last_non_space.unwrap_or(min_col).max(min_col);
    (min_col, end_col)
}

/// Detects leading gutter columns (`viewport_margins.left`, `SignColumn`/`FoldColumn`, and
/// `LineNr`/`CursorLineNr`) without mistaking syntax-highlighted code or `CursorLine` fills
/// for a non-editable gutter.
pub fn row_min_editable_col(
    cells: &[Cell],
    margins: Option<&WinViewportMargins>,
    max_col: Option<usize>,
) -> usize {
    let len = cells.len();
    if len == 0 {
        return 0;
    }
    let limit = max_col.map_or(len, |m| m.min(len));
    let margin_left = margins.map_or(0, |m| m.left as usize).min(limit);
    let scan_end = limit.min(margin_left + 16);
    if margin_left >= scan_end {
        return margin_left;
    }

    let trailing_check_col = len
        .saturating_sub(margins.map_or(0, |m| m.right as usize))
        .saturating_sub(1);
    let trailing_hl = cells
        .get(trailing_check_col)
        .filter(|c| c.as_str() == " ")
        .map_or(0, |c| c.hl_id);

    // 1. Look for a LineNr run (`[ ' ' ]* [ '0'..='9' ]+ [ ' ' ]?`) sharing a distinct non-zero hl_id,
    // optionally preceded by SignColumn/FoldColumn cells sharing distinct non-zero hl_ids.
    for nr_start in margin_left..scan_end {
        let hl = cells[nr_start].hl_id;
        if hl == 0 || hl == trailing_hl {
            break;
        }
        let mut nr_end = nr_start;
        while nr_end < scan_end && cells[nr_end].hl_id == hl {
            nr_end += 1;
        }
        if is_line_number_run(&cells[nr_start..nr_end]) {
            return nr_end;
        }
    }

    // 2. Fallback: sign/fold column without line numbers (e.g. `signcolumn=yes` with `nonumber`),
    // such as `"  "` or `"E "` with non-zero hl_id distinct from trailing blank fill.
    let sign_limit = scan_end.min(margin_left + 4);
    let mut sign_end = margin_left;
    let mut non_space_count = 0usize;
    while sign_end < sign_limit {
        let cell = &cells[sign_end];
        if cell.hl_id == 0 || cell.hl_id == trailing_hl {
            break;
        }
        if cell.as_str() != " " {
            non_space_count += 1;
            if non_space_count > 1 {
                break;
            }
        }
        sign_end += 1;
    }
    if sign_end >= margin_left + 2
        && non_space_count <= 1
        && cells[sign_end - 1].as_str() == " "
    {
        return sign_end;
    }

    margin_left
}

fn is_line_number_run(run: &[Cell]) -> bool {
    if run.is_empty() {
        return false;
    }
    let starts_with_space = run[0].as_str() == " ";
    let ends_with_space = run[run.len() - 1].as_str() == " ";
    if !starts_with_space && !ends_with_space {
        return false;
    }

    // Phase 0: leading spaces, Phase 1: digits, Phase 2: at most one trailing space.
    let mut phase = 0u8;
    let mut digit_count = 0usize;
    let mut trailing_spaces = 0usize;
    for cell in run {
        let s = cell.as_str();
        if s == " " {
            match phase {
                0 => {}
                1 => {
                    phase = 2;
                    trailing_spaces += 1;
                }
                _ => return false,
            }
        } else if s.len() == 1 && s.as_bytes()[0].is_ascii_digit() {
            if phase > 1 {
                return false;
            }
            phase = 1;
            digit_count += 1;
        } else {
            return false;
        }
    }
    digit_count >= 1 && trailing_spaces <= 1
}

fn rows_text_match(a: &[Cell], b: &[Cell], start_col: usize, end_col: usize) -> bool {
    if a.len() < end_col || b.len() < end_col || start_col > end_col {
        return false;
    }
    (start_col..end_col).all(|c| a[c].as_str() == b[c].as_str())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grid::{BatchScrollInfo, PlacementKind, WinViewport, WindowPlacement};

    fn make_state(cols: usize, rows: usize, mode: &str) -> EditorState {
        let mut state = EditorState::default();
        state.resize_grid(1, cols, rows);
        state.batch_scroll.clear();
        state.current_mode_name = mode.to_string();
        state
    }

    fn write_row(state: &mut EditorState, row: usize, start_col: usize, text: &str, hl_id: u64) {
        let grid = &mut state.grids.get_mut(&1).unwrap().grid;
        for (i, ch) in text.chars().enumerate() {
            grid.set_cell(row, start_col + i, ch.to_string(), hl_id);
        }
    }

    #[test]
    fn strict_isolation_and_config_defaults() {
        let mut engine = PredictionEngine::default();
        assert!(engine.config.enabled);
        assert!(!engine.config.underline);

        let mut state = make_state(20, 4, "insert");
        write_row(&mut state, 0, 0, "hello", 3);
        state.cursor_row = 0;
        state.cursor_col = 5;

        assert!(engine.predict_input(&state, "!", 100.0));
        assert_eq!(engine.pending_count(), 1);
        assert_eq!(engine.effective_cursor(&state), (1, 0, 6));
        assert_eq!(engine.overlay().unwrap().row_cells[5].as_str(), "!");
        assert_eq!(engine.overlay().unwrap().row_cells[5].hl_id, 3);
        assert!(engine.overlay().unwrap().unconfirmed[5]);

        // Authoritative EditorState must remain 100% untouched.
        assert_eq!(state.cursor_col, 5);
        assert!(state.root_grid().row_text(0).starts_with("hello "));
    }

    #[test]
    fn disabled_empty_missing_grid_and_float_suppress_and_clear() {
        let mut engine = PredictionEngine::default();
        let mut state = make_state(20, 4, "insert");
        state.cursor_col = 0;

        assert!(!engine.predict_input(&state, "", 10.0));
        assert!(engine.predict_input(&state, "a", 20.0));
        assert_eq!(engine.pending_count(), 1);

        // Disabling clears existing overlay and ignores future keys.
        assert!(engine.set_prefs(false, false));
        assert_eq!(engine.pending_count(), 0);
        assert!(!engine.predict_input(&state, "b", 30.0));

        // Re-enable and insert; then open a Float layer -> clears immediately.
        engine.set_prefs(true, false);
        assert!(engine.predict_input(&state, "a", 40.0));
        state.ensure_grid(2);
        state.resize_grid(2, 10, 3);
        state.placements.insert(
            2,
            WindowPlacement {
                kind: PlacementKind::Float {
                    win: 1002,
                    anchor: crate::grid::FloatAnchor::NW,
                    anchor_grid: 1,
                    anchor_row: 0.0,
                    anchor_col: 0.0,
                    focusable: true,
                    zindex: 50,
                    compindex: 0,
                    screen_row: None,
                    screen_col: None,
                    order: 1,
                },
                hidden: false,
            },
        );
        assert!(engine.predict_input(&state, "b", 50.0));
        assert_eq!(engine.pending_count(), 0);
        assert!(!engine.predict_input(&state, "c", 60.0));

        // Missing active grid clears safely.
        state.placements.remove(&2);
        state.cursor_grid = 99;
        assert!(!engine.predict_input(&state, "d", 70.0));
    }

    #[test]
    fn insert_printable_space_lt_arrows_and_right_boundary_guard() {
        let mut engine = PredictionEngine::default();
        let mut state = make_state(10, 2, "insert");
        write_row(&mut state, 0, 0, "ab", 7);
        state.cursor_col = 2;

        assert!(engine.predict_input(&state, "<Space>", 100.0));
        assert!(engine.predict_input(&state, "<lt>", 110.0));
        assert!(engine.predict_input(&state, "<Left>", 120.0));
        assert!(engine.predict_input(&state, "X", 130.0));

        let ov = engine.overlay().unwrap();
        assert_eq!(crate::grid::Grid::cells_text(&ov.row_cells), "ab X<     ");
        assert_eq!(ov.cursor_col, 4);
        assert!(ov.unconfirmed[2]); // ' '
        assert!(ov.unconfirmed[3]); // 'X'
        assert!(ov.unconfirmed[4]); // '<' shifted right

        // Moving <Right> advances to 5 and stops at row_insert_limit (5).
        assert!(engine.predict_input(&state, "<Right>", 140.0));
        assert_eq!(engine.effective_cursor(&state).2, 5);
        assert!(!engine.predict_input(&state, "<Right>", 150.0));
        assert_eq!(engine.effective_cursor(&state).2, 5);

        // Typing until col_limit - 1 (9): col 8 -> 9 hits right boundary and clears+suppresses.
        for (i, ch) in ["1", "2", "3", "4"].into_iter().enumerate() {
            assert!(engine.predict_input(&state, ch, 160.0 + i as f64));
        }
        assert_eq!(engine.effective_cursor(&state).2, 9);
        assert!(engine.predict_input(&state, "Z", 200.0));
        assert_eq!(engine.pending_count(), 0);
        // Suppressed right after boundary hit.
        assert!(!engine.predict_input(&state, "Y", 210.0));
    }

    #[test]
    fn insert_backspace_respects_gutter_and_never_false_positives_on_code() {
        // Case 1: Line number gutter `" 12 "` (hl_id=5) + `"ab"` (hl_id=0)
        let mut engine = PredictionEngine::default();
        let mut state = make_state(20, 2, "insert");
        write_row(&mut state, 0, 0, " 12 ", 5);
        write_row(&mut state, 0, 4, "ab", 0);
        state.cursor_col = 6;

        assert!(engine.predict_input(&state, "<BS>", 100.0));
        assert!(engine.predict_input(&state, "<BS>", 110.0));
        assert_eq!(engine.effective_cursor(&state), (1, 0, 4));
        assert_eq!(
            crate::grid::Grid::cells_text(&engine.overlay().unwrap().row_cells),
            " 12                 "
        );
        // Next <BS> at gutter boundary must NOT eat the line number.
        assert!(!engine.predict_input(&state, "<BS>", 120.0));
        assert_eq!(engine.effective_cursor(&state), (1, 0, 4));
        assert_eq!(
            crate::grid::Grid::cells_text(&engine.overlay().unwrap().row_cells),
            " 12                 "
        );

        // Case 2: Syntax-highlighted keyword `"let x"` at col 0 (hl_id=10 on "let") MUST delete.
        let mut code_engine = PredictionEngine::default();
        let mut code_state = make_state(20, 2, "insert");
        write_row(&mut code_state, 0, 0, "let", 10);
        write_row(&mut code_state, 0, 3, " x", 0);
        code_state.cursor_col = 3;
        for i in 0..3 {
            assert!(code_engine.predict_input(&code_state, "<BS>", 100.0 + i as f64));
        }
        assert_eq!(code_engine.effective_cursor(&code_state), (1, 0, 0));
        assert_eq!(
            crate::grid::Grid::cells_text(&code_engine.overlay().unwrap().row_cells),
            " x                  "
        );

        // Case 3: CursorLine fill (hl_id=20 on leading indentation AND trailing blanks) MUST delete.
        let mut cl_engine = PredictionEngine::default();
        let mut cl_state = make_state(12, 2, "insert");
        write_row(&mut cl_state, 0, 0, "            ", 20);
        write_row(&mut cl_state, 0, 2, "hi", 21);
        cl_state.cursor_col = 2;
        assert!(cl_engine.predict_input(&cl_state, "<BS>", 100.0));
        assert_eq!(cl_engine.effective_cursor(&cl_state), (1, 0, 1));
    }

    #[test]
    fn normal_mode_hjkl_clamping_margins_gutter_and_curswant() {
        let mut engine = PredictionEngine::default();
        let mut state = make_state(20, 5, "normal");
        // Top margin 1, bottom margin 1 -> valid rows are 1..=3.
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
        // Line numbers in cols 0..3 (" 1 ", " 2 ", " 3 ") with hl_id = 5.
        write_row(&mut state, 1, 0, " 1 ", 5);
        write_row(&mut state, 1, 3, "abcdef", 0);
        write_row(&mut state, 2, 0, " 2 ", 5); // empty line
        write_row(&mut state, 3, 0, " 3 ", 5);
        write_row(&mut state, 3, 3, "xyz123", 0);

        state.cursor_row = 1;
        state.cursor_col = 7; // 'e'

        // 'k' at top margin 1 is clamped (no scroll predicted).
        assert!(!engine.predict_input(&state, "k", 10.0));
        assert_eq!(engine.effective_cursor(&state), (1, 1, 7));

        // 'l' moves to 'f' (col 8), then clamps at col 8 (last non-space).
        assert!(engine.predict_input(&state, "l", 20.0));
        assert_eq!(engine.effective_cursor(&state), (1, 1, 8));
        assert!(!engine.predict_input(&state, "l", 30.0));

        // 'j' onto empty row 2 clamps to gutter end (col 3), preserving curswant=8.
        assert!(engine.predict_input(&state, "j", 40.0));
        assert_eq!(engine.effective_cursor(&state), (1, 2, 3));

        // 'j' onto row 3 restores curswant=8 ('3').
        assert!(engine.predict_input(&state, "j", 50.0));
        assert_eq!(engine.effective_cursor(&state), (1, 3, 8));

        // 'j' at bottom margin 3 is clamped (no scroll predicted).
        assert!(!engine.predict_input(&state, "j", 60.0));
        assert_eq!(engine.effective_cursor(&state), (1, 3, 8));

        // 'h' cannot enter gutter (stops at col 3).
        for i in 0..5 {
            assert!(engine.predict_input(&state, "h", 70.0 + i as f64));
        }
        assert_eq!(engine.effective_cursor(&state), (1, 3, 3));
        assert!(!engine.predict_input(&state, "h", 80.0));
    }

    #[test]
    fn operator_pending_and_command_suppression_lifts_on_settled_flush() {
        let mut engine = PredictionEngine::default();
        let mut state = make_state(20, 4, "normal");
        write_row(&mut state, 0, 0, "hello", 0);
        write_row(&mut state, 1, 0, "world", 0);

        // Operator 'd' suppresses 'j' (`dj`) for 600ms.
        assert!(!engine.predict_input(&state, "d", 100.0));
        assert!(!engine.predict_input(&state, "j", 120.0));
        assert_eq!(engine.pending_count(), 0);

        // Flush while in `"operator"` mode keeps suppression active.
        state.current_mode_name = "operator".to_string();
        assert!(!engine.on_redraw_flush(&state, 150.0));
        assert!(!engine.predict_input(&state, "j", 160.0));

        // Once Neovim settles back to `"normal"`, suppression clears immediately!
        state.current_mode_name = "normal".to_string();
        assert!(!engine.on_redraw_flush(&state, 180.0));
        assert!(engine.predict_input(&state, "j", 190.0));
        assert_eq!(engine.effective_cursor(&state), (1, 1, 0));

        // Counts (`5j`), `ciw`, `rh`, `<Esc>`, `<CR>`, `<C-w>` also suppress.
        for key in ["5", "c", "r", "<Esc>", "<CR>", "<Tab>", "<C-w>", "<M-x>"] {
            engine.on_redraw_flush(&state, 200.0);
            engine.predict_input(&state, key, 210.0);
            assert!(!engine.predict_input(&state, "j", 220.0), "key {key} did not suppress");
        }

        // Without a flush, suppression expires after 600ms.
        assert!(engine.predict_input(&state, "j", 850.0));
    }

    #[test]
    fn prefix_batch_confirmation_partial_unrelated_redraw_and_divergence() {
        let mut engine = PredictionEngine::default();
        let mut state = make_state(20, 4, "insert");
        write_row(&mut state, 0, 0, "hi", 0);
        state.cursor_col = 2;

        // Type 'a', 'b', 'c' speculatively.
        assert!(engine.predict_input(&state, "a", 100.0));
        assert!(engine.predict_input(&state, "b", 110.0));
        assert!(engine.predict_input(&state, "c", 120.0));
        assert_eq!(engine.pending_count(), 3);

        // Unrelated statusline redraw on row 3 before Neovim sees 'a' keeps all 3 ops.
        write_row(&mut state, 3, 0, "12:00", 0);
        assert!(!engine.on_redraw_flush(&state, 130.0));
        assert_eq!(engine.pending_count(), 3);
        assert_eq!(
            crate::grid::Grid::cells_text(&engine.overlay().unwrap().row_cells),
            "hiabc               "
        );

        // Partial batch confirmation: Neovim confirms 'a' and 'b' (cursor_col=4, row="hiab").
        write_row(&mut state, 0, 0, "hiab", 0);
        state.cursor_col = 4;
        assert!(engine.on_redraw_flush(&state, 140.0));
        assert_eq!(engine.pending_count(), 1);
        let ov = engine.overlay().unwrap();
        assert_eq!(ov.cursor_col, 5);
        assert_eq!(crate::grid::Grid::cells_text(&ov.row_cells), "hiabc               ");
        assert!(!ov.unconfirmed[2]);
        assert!(!ov.unconfirmed[3]);
        assert!(ov.unconfirmed[4]); // only 'c' remains unconfirmed

        // Confirm final 'c'.
        write_row(&mut state, 0, 0, "hiabc", 0);
        state.cursor_col = 5;
        assert!(engine.on_redraw_flush(&state, 150.0));
        assert_eq!(engine.pending_count(), 0);
        assert!(engine.overlay().is_none());

        // Divergence rollback (e.g. autopair turns `(` into `()` at cursor_col=6).
        assert!(engine.predict_input(&state, "(", 200.0));
        write_row(&mut state, 0, 0, "hiabc()", 0);
        state.cursor_col = 6; // matches predicted cursor_col, but cell text differs!
        assert!(engine.on_redraw_flush(&state, 220.0));
        assert_eq!(engine.pending_count(), 0);
        assert!(engine.overlay().is_none());
    }

    #[test]
    fn flush_clears_on_scroll_mode_grid_epoch_float_and_timeout() {
        let mut engine = PredictionEngine::default();
        let mut state = make_state(20, 4, "insert");
        state.viewports.insert(
            1,
            WinViewport {
                win: 1000,
                topline: 1,
                ..Default::default()
            },
        );

        // 1. Scroll (viewport.topline change) clears.
        assert!(engine.predict_input(&state, "x", 100.0));
        state.viewports.get_mut(&1).unwrap().topline = 2;
        assert!(engine.on_redraw_flush(&state, 110.0));
        assert_eq!(engine.pending_count(), 0);

        // 2. grid_scroll batch flag clears even without win_viewport change.
        assert!(engine.predict_input(&state, "x", 200.0));
        state.batch_scroll.insert(
            1,
            BatchScrollInfo {
                has_grid_scroll: true,
                grid_scroll_rows: 1,
                ..Default::default()
            },
        );
        assert!(engine.on_redraw_flush(&state, 210.0));
        assert_eq!(engine.pending_count(), 0);
        state.batch_scroll.clear();

        // 3. Mode change clears.
        assert!(engine.predict_input(&state, "x", 300.0));
        state.current_mode_name = "normal".to_string();
        assert!(engine.on_redraw_flush(&state, 310.0));
        assert_eq!(engine.pending_count(), 0);

        // 4. Grid epoch change clears.
        state.current_mode_name = "insert".to_string();
        assert!(engine.predict_input(&state, "x", 400.0));
        state.grids.get_mut(&1).unwrap().grid.epoch += 1;
        assert!(engine.on_redraw_flush(&state, 410.0));
        assert_eq!(engine.pending_count(), 0);

        // 5. Timeout (> 1500ms) expires both via expire() and on unrelated redraw flush.
        assert!(engine.predict_input(&state, "x", 500.0));
        assert!(!engine.expire(2000.0)); // exactly 1500.0ms -> not expired yet
        assert!(engine.expire(2000.1)); // > 1500.0ms -> expired
        assert_eq!(engine.pending_count(), 0);

        assert!(engine.predict_input(&state, "y", 2100.0));
        assert!(engine.on_redraw_flush(&state, 3700.0));
        assert_eq!(engine.pending_count(), 0);
    }

    fn write_wide_cells(state: &mut EditorState, row: usize, start_col: usize, tokens: &[&str], hl_id: u64) {
        let grid = &mut state.grids.get_mut(&1).unwrap().grid;
        for (i, tok) in tokens.iter().enumerate() {
            grid.set_cell(row, start_col + i, *tok, hl_id);
        }
    }

    #[test]
    fn insert_double_width_backspace_arrows_clipping_and_prefix_confirm() {
        // Row: `" 1 "` (LineNr gutter cols 0..3) + `["你", "", "好", "", "a", " ", " "]` (cols 3..10)
        let mut engine = PredictionEngine::default();
        let mut state = make_state(10, 2, "insert");
        write_row(&mut state, 0, 0, " 1 ", 5);
        write_wide_cells(&mut state, 0, 3, &["你", "", "好", "", "a"], 0);
        state.cursor_col = 7; // right after "好" (`""` at col 6)

        // <BS> deletes both "好" (col 5) and its `""` continuation (col 6), shifting "a" to col 5.
        assert!(engine.predict_input(&state, "<BS>", 100.0));
        assert_eq!(engine.effective_cursor(&state), (1, 0, 5));
        let ov = engine.overlay().unwrap();
        assert_eq!(crate::grid::Grid::cells_text(&ov.row_cells), " 1 你a    ");
        assert_eq!(ov.row_cells[3].as_str(), "你");
        assert_eq!(ov.row_cells[4].as_str(), "");
        assert_eq!(ov.row_cells[5].as_str(), "a");
        assert_eq!(ov.row_cells[6].as_str(), " ");

        // <Left> from col 5 steps over `""` (col 4) to lead cell "你" (col 3), and stops at gutter.
        assert!(engine.predict_input(&state, "<Left>", 110.0));
        assert_eq!(engine.effective_cursor(&state), (1, 0, 3));
        assert!(!engine.predict_input(&state, "<Left>", 120.0));

        // <Right> from col 3 steps over `""` (col 4) to "a" (col 5), then to end (col 6).
        assert!(engine.predict_input(&state, "<Right>", 130.0));
        assert_eq!(engine.effective_cursor(&state), (1, 0, 5));
        assert!(engine.predict_input(&state, "<Right>", 140.0));
        assert_eq!(engine.effective_cursor(&state), (1, 0, 6));

        // Second <BS> from col 6 deletes "a" (col 5) -> col 5, then third <BS> deletes "你" -> col 3.
        assert!(engine.predict_input(&state, "<BS>", 150.0));
        assert_eq!(engine.effective_cursor(&state), (1, 0, 5));
        assert!(engine.predict_input(&state, "<BS>", 160.0));
        assert_eq!(engine.effective_cursor(&state), (1, 0, 3));
        assert_eq!(
            crate::grid::Grid::cells_text(&engine.overlay().unwrap().row_cells),
            " 1        "
        );
        // Gutter guard still prevents deleting into `" 1 "`.
        assert!(!engine.predict_input(&state, "<BS>", 170.0));

        // Prefix batch confirmation when Neovim confirms deleting "好" (col 5, row=" 1 你a    ").
        let mut engine2 = PredictionEngine::default();
        assert!(engine2.predict_input(&state, "<BS>", 200.0));
        assert!(engine2.predict_input(&state, "Z", 210.0));
        write_wide_cells(&mut state, 0, 3, &["你", "", "a", " ", " ", " ", " "], 0);
        state.cursor_col = 5;
        assert!(engine2.on_redraw_flush(&state, 220.0));
        assert_eq!(engine2.pending_count(), 1); // only "Z" remains
        assert_eq!(engine2.effective_cursor(&state), (1, 0, 6));
        assert_eq!(
            crate::grid::Grid::cells_text(&engine2.overlay().unwrap().row_cells),
            " 1 你Za   "
        );

        // InsertChar near col_limit must not strand a wide lead cell at `col_limit - 1`.
        let mut clip_engine = PredictionEngine::default();
        let mut clip_state = make_state(6, 1, "insert");
        write_wide_cells(&mut clip_state, 0, 0, &["a", "b", " ", " ", "🦀", ""], 0);
        clip_state.cursor_col = 2;
        assert!(clip_engine.predict_input(&clip_state, "x", 300.0));
        let clip_ov = clip_engine.overlay().unwrap();
        assert_eq!(clip_ov.row_cells[5].as_str(), " ");
        assert_eq!(crate::grid::Grid::cells_text(&clip_ov.row_cells), "abx   ");
    }

    #[test]
    fn normal_double_width_hjkl_steps_and_snaps_off_continuation_cells() {
        let mut engine = PredictionEngine::default();
        let mut state = make_state(8, 3, "normal");
        // Row 0: `["a", "b", "c", "d", "e"]`
        // Row 1: `["你", "", "好", "", "z"]`
        // Row 2: `["x", "🦀", ""]`
        write_row(&mut state, 0, 0, "abcde", 0);
        write_wide_cells(&mut state, 1, 0, &["你", "", "好", "", "z"], 0);
        write_wide_cells(&mut state, 2, 0, &["x", "🦀", ""], 0);

        state.cursor_row = 0;
        state.cursor_col = 3; // 'd'

        // 'j' from col 3 onto row 1 where col 3 is `""` snaps left to "好" (col 2), keeping curswant=3.
        assert!(engine.predict_input(&state, "j", 10.0));
        assert_eq!(engine.effective_cursor(&state), (1, 1, 2));

        // 'j' onto row 2 where col 3 > end_col (1) clamps to "🦀" (col 1, not `""` at col 2!).
        assert!(engine.predict_input(&state, "j", 20.0));
        assert_eq!(engine.effective_cursor(&state), (1, 2, 1));
        assert!(!engine.predict_input(&state, "l", 30.0)); // clamped at lead cell of trailing wide char

        // 'k' back to row 1 preserves curswant=3 -> snaps to "好" (col 2).
        assert!(engine.predict_input(&state, "k", 40.0));
        assert_eq!(engine.effective_cursor(&state), (1, 1, 2));

        // 'l' from "好" (col 2) steps over `""` (col 3) to 'z' (col 4).
        assert!(engine.predict_input(&state, "l", 50.0));
        assert_eq!(engine.effective_cursor(&state), (1, 1, 4));

        // 'h' from 'z' (col 4) steps to "好" (col 2), then over `""` (col 1) to "你" (col 0).
        assert!(engine.predict_input(&state, "h", 60.0));
        assert_eq!(engine.effective_cursor(&state), (1, 1, 2));
        assert!(engine.predict_input(&state, "h", 70.0));
        assert_eq!(engine.effective_cursor(&state), (1, 1, 0));

        // 'l' from "你" (col 0) steps over `""` (col 1) to "好" (col 2).
        assert!(engine.predict_input(&state, "l", 80.0));
        assert_eq!(engine.effective_cursor(&state), (1, 1, 2));

        // 'j' from col 1 on row 0 onto row 1 where col 1 is `""` snaps left to "你" (col 0).
        let mut engine2 = PredictionEngine::default();
        state.cursor_row = 0;
        state.cursor_col = 1;
        assert!(engine2.predict_input(&state, "j", 90.0));
        assert_eq!(engine2.effective_cursor(&state), (1, 1, 0));
    }

    #[test]
    fn unrelated_flushes_preserve_active_suppression_until_mode_transition_or_timeout() {
        let mut engine = PredictionEngine::default();
        let mut state = make_state(20, 4, "normal");
        write_row(&mut state, 0, 0, "hello", 0);
        write_row(&mut state, 1, 0, "world", 0);

        // 1. Operator 'd' in normal mode suppresses 'j' even when unrelated normal-mode flushes arrive.
        assert!(!engine.predict_input(&state, "d", 100.0));
        write_row(&mut state, 3, 0, "12:01", 0);
        assert!(!engine.on_redraw_flush(&state, 150.0));
        assert!(!engine.predict_input(&state, "j", 160.0));
        assert_eq!(engine.pending_count(), 0);

        // Transitioning through "operator" and back to "normal" lifts suppression early.
        state.current_mode_name = "operator".to_string();
        assert!(!engine.on_redraw_flush(&state, 180.0));
        assert!(!engine.predict_input(&state, "j", 190.0));
        state.current_mode_name = "normal".to_string();
        assert!(!engine.on_redraw_flush(&state, 200.0));
        assert!(engine.predict_input(&state, "j", 210.0));
        assert_eq!(engine.effective_cursor(&state), (1, 1, 0));

        // 2. <Esc> in insert mode suppresses even when an in-flight insert flush arrives.
        let mut ins_engine = PredictionEngine::default();
        let mut ins_state = make_state(20, 4, "insert");
        write_row(&mut ins_state, 0, 0, "hi", 0);
        ins_state.cursor_col = 2;

        assert!(!ins_engine.predict_input(&ins_state, "<Esc>", 300.0));
        write_row(&mut ins_state, 0, 2, "!", 0);
        ins_state.cursor_col = 3;
        assert!(!ins_engine.on_redraw_flush(&ins_state, 320.0));
        assert!(!ins_engine.predict_input(&ins_state, "j", 330.0));

        // Mode transition "insert" -> "normal" lifts suppression immediately.
        ins_state.current_mode_name = "normal".to_string();
        assert!(!ins_engine.on_redraw_flush(&ins_state, 350.0));
        assert!(ins_engine.predict_input(&ins_state, "j", 360.0));
        ins_state.cursor_row = 1;
        assert!(ins_engine.on_redraw_flush(&ins_state, 380.0));

        // 3. Without a mode transition, unrelated flushes keep suppression active until SUPPRESSION_MS.
        assert!(!ins_engine.predict_input(&ins_state, "d", 400.0));
        assert!(!ins_engine.on_redraw_flush(&ins_state, 500.0));
        assert!(!ins_engine.predict_input(&ins_state, "j", 510.0));
        assert!(!ins_engine.on_redraw_flush(&ins_state, 1000.0));
        assert!(ins_engine.predict_input(&ins_state, "j", 1010.0));
    }

    #[test]
    fn unflushed_redraw_suspends_overlay_and_blocks_stale_prediction_until_flush() {
        let mut engine = PredictionEngine::default();
        let mut state = make_state(20, 4, "insert");
        write_row(&mut state, 0, 0, "hello", 0);
        state.cursor_col = 5;

        assert!(engine.predict_input(&state, "a", 100.0));
        assert!(engine.overlay().is_some());
        assert_eq!(engine.effective_cursor(&state), (1, 0, 6));

        // Simulate an unflushed (flushed == false) batch modifying statusline only.
        engine.on_unflushed_redraw();
        write_row(&mut state, 3, 0, "12:00", 0);
        assert!(engine.overlay().is_none());
        assert_eq!(engine.effective_cursor(&state), (1, 0, 5));

        // Once the batch flushes, unrelated statusline redraw restores the pending overlay.
        assert!(!engine.on_redraw_flush(&state, 120.0));
        assert!(engine.overlay().is_some());
        assert_eq!(engine.effective_cursor(&state), (1, 0, 6));

        // Now simulate an unflushed grid_resize shrinking cols before flush, and predict_input mid-batch.
        engine.on_unflushed_redraw();
        state.resize_grid(1, 3, 2);
        state.cursor_col = 2;
        assert!(engine.overlay().is_none());
        assert_eq!(engine.effective_cursor(&state), (1, 0, 2));
        // Mid-batch predict_input clears stale ops rather than compositing stale row_snapshot.
        engine.predict_input(&state, "b", 130.0);
        assert!(engine.overlay().is_none());
        assert_eq!(engine.pending_count(), 0);
    }

    #[test]
    fn next_expiry_delay_ms_tracks_oldest_pending_op() {
        let mut engine = PredictionEngine::default();
        let mut state = make_state(20, 4, "insert");
        state.cursor_col = 0;

        assert_eq!(engine.next_expiry_delay_ms(100.0), 0.0);
        assert!(engine.predict_input(&state, "a", 100.0));
        assert!((engine.next_expiry_delay_ms(100.0) - 1500.0).abs() < 1e-6);

        assert!(engine.predict_input(&state, "b", 600.0));
        assert!(engine.predict_input(&state, "c", 1100.0));
        assert!((engine.next_expiry_delay_ms(1100.0) - 500.0).abs() < 1e-6);
        assert_eq!(engine.next_expiry_delay_ms(1700.0), 0.0);
    }
}
