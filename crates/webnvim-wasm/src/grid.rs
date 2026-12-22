use std::collections::{btree_map::Entry, BTreeMap, HashMap, HashSet};
use webnvim_protocol::{DEFAULT_COLS, DEFAULT_ROWS};

/// Default foreground color (Catppuccin Mocha text-like light gray).
pub const FALLBACK_FG: u32 = 0xCDD6F4;
/// Default background color (dark slate).
pub const FALLBACK_BG: u32 = 0x1E1E2E;
/// Default special color.
pub const FALLBACK_SP: u32 = 0xF38BA8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DefaultColors {
    pub fg: u32,
    pub bg: u32,
    pub sp: u32,
}

impl Default for DefaultColors {
    fn default() -> Self {
        Self {
            fg: FALLBACK_FG,
            bg: FALLBACK_BG,
            sp: FALLBACK_SP,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum UnderlineStyle {
    #[default]
    None,
    Single,
    Double,
    Curl,
    Dotted,
    Dashed,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HlAttr {
    pub fg: Option<u32>,
    pub bg: Option<u32>,
    pub sp: Option<u32>,
    pub blend: u8,
    pub reverse: bool,
    pub bold: bool,
    pub italic: bool,
    pub underline: UnderlineStyle,
    pub strikethrough: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolvedStyle {
    pub fg: u32,
    pub bg: u32,
    pub sp: u32,
    pub blend: u8,
    pub bold: bool,
    pub italic: bool,
    pub underline: UnderlineStyle,
    pub strikethrough: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CursorShape {
    #[default]
    Block,
    Vertical,
    Horizontal,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModeInfo {
    pub name: String,
    pub short_name: String,
    pub cursor_shape: CursorShape,
    pub cell_percentage: u16,
    pub attr_id: u64,
}

impl Default for ModeInfo {
    fn default() -> Self {
        Self {
            name: "normal".to_string(),
            short_name: "n".to_string(),
            cursor_shape: CursorShape::Block,
            cell_percentage: 0,
            attr_id: 0,
        }
    }
}

/// Compact cell text: stores 0-4 UTF-8 bytes inline (covering empty wide-char
/// continuations, ASCII, BMP, and single non-BMP codepoints) without heap allocation,
/// spilling to `Box<str>` only for multi-codepoint grapheme clusters > 4 UTF-8 bytes.
#[derive(Clone, Eq)]
pub enum CellText {
    Inline { bytes: [u8; 4], len: u8 },
    Heap(Box<str>),
}

impl CellText {
    pub const SPACE: Self = Self::Inline {
        bytes: [b' ', 0, 0, 0],
        len: 1,
    };

    #[inline]
    pub fn from_text(s: &str) -> Self {
        let b = s.as_bytes();
        if b.len() <= 4 {
            let mut bytes = [0_u8; 4];
            bytes[..b.len()].copy_from_slice(b);
            Self::Inline {
                bytes,
                len: b.len() as u8,
            }
        } else {
            Self::Heap(s.into())
        }
    }

    #[inline]
    pub fn as_str(&self) -> &str {
        match self {
            Self::Inline { bytes, len } => {
                let n = (*len as usize).min(4);
                std::str::from_utf8(&bytes[..n]).unwrap_or("")
            }
            Self::Heap(s) => s,
        }
    }

    #[inline]
    pub fn is_inline(&self) -> bool {
        matches!(self, Self::Inline { .. })
    }
}

impl Default for CellText {
    #[inline]
    fn default() -> Self {
        Self::SPACE
    }
}

impl std::ops::Deref for CellText {
    type Target = str;

    #[inline]
    fn deref(&self) -> &str {
        self.as_str()
    }
}

impl AsRef<str> for CellText {
    #[inline]
    fn as_ref(&self) -> &str {
        self.as_str()
    }
}

impl From<&str> for CellText {
    #[inline]
    fn from(s: &str) -> Self {
        Self::from_text(s)
    }
}

impl PartialEq for CellText {
    #[inline]
    fn eq(&self, other: &Self) -> bool {
        self.as_str() == other.as_str()
    }
}

impl PartialEq<&str> for CellText {
    #[inline]
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

impl PartialEq<str> for CellText {
    #[inline]
    fn eq(&self, other: &str) -> bool {
        self.as_str() == other
    }
}

impl PartialEq<String> for CellText {
    #[inline]
    fn eq(&self, other: &String) -> bool {
        self.as_str() == other.as_str()
    }
}

impl std::fmt::Debug for CellText {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Debug::fmt(self.as_str(), f)
    }
}

impl std::fmt::Display for CellText {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Display::fmt(self.as_str(), f)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cell {
    pub text: CellText,
    pub hl_id: u64,
}

impl Cell {
    #[inline]
    pub fn as_str(&self) -> &str {
        self.text.as_str()
    }
}

impl Default for Cell {
    #[inline]
    fn default() -> Self {
        Self {
            text: CellText::SPACE,
            hl_id: 0,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Grid {
    pub cols: usize,
    pub rows: usize,
    pub cells: Vec<Cell>,
    pub row_gens: Vec<u64>,
    pub epoch: u64,
    next_row_gen: u64,
}

impl Grid {
    pub fn new(cols: usize, rows: usize) -> Self {
        Self {
            cols,
            rows,
            cells: vec![Cell::default(); cols.saturating_mul(rows)],
            row_gens: vec![1; rows],
            epoch: 0,
            next_row_gen: 2,
        }
    }

    #[inline]
    fn alloc_row_gen(&mut self) -> u64 {
        let gen = self.next_row_gen;
        self.next_row_gen = self.next_row_gen.wrapping_add(1);
        gen
    }

    #[inline]
    fn bump_row(&mut self, row: usize) {
        if row < self.row_gens.len() {
            let gen = self.alloc_row_gen();
            self.row_gens[row] = gen;
        }
    }

    pub fn resize(&mut self, cols: usize, rows: usize) {
        let mut next = vec![Cell::default(); cols.saturating_mul(rows)];
        let copy_rows = self.rows.min(rows);
        let copy_cols = self.cols.min(cols);
        let resized_gen = self.alloc_row_gen();
        let next_gens = vec![resized_gen; rows];
        for r in 0..copy_rows {
            for c in 0..copy_cols {
                next[r * cols + c] = self.cells[r * self.cols + c].clone();
            }
        }
        self.cols = cols;
        self.rows = rows;
        self.cells = next;
        self.row_gens = next_gens;
    }

    pub fn clear(&mut self) {
        for cell in &mut self.cells {
            *cell = Cell::default();
        }
        let cleared_gen = self.alloc_row_gen();
        self.row_gens.fill(cleared_gen);
    }

    pub fn cell(&self, row: usize, col: usize) -> Option<&Cell> {
        if row < self.rows && col < self.cols {
            Some(&self.cells[row * self.cols + col])
        } else {
            None
        }
    }

    #[inline]
    pub fn set_cell_text(&mut self, row: usize, col: usize, text: CellText, hl_id: u64) {
        if row < self.rows && col < self.cols {
            let idx = row * self.cols + col;
            self.cells[idx].text = text;
            self.cells[idx].hl_id = hl_id;
            self.bump_row(row);
        }
    }

    pub fn set_cell(&mut self, row: usize, col: usize, text: impl AsRef<str>, hl_id: u64) {
        self.set_cell_text(row, col, CellText::from_text(text.as_ref()), hl_id);
    }

    /// Implements Neovim `grid_scroll`: shifts cells inside `[top..bot, left..right]`
    /// by `rows` (>0 scrolls up, <0 scrolls down) and clears newly exposed cells.
    pub fn scroll(
        &mut self,
        top: usize,
        bot: usize,
        left: usize,
        right: usize,
        rows: isize,
        _cols: isize,
    ) {
        let top = top.min(self.rows);
        let bot = bot.min(self.rows);
        let left = left.min(self.cols);
        let right = right.min(self.cols);
        if top >= bot || left >= right || rows == 0 {
            return;
        }

        let height = bot - top;
        let shift = rows.unsigned_abs();
        if shift >= height {
            for r in top..bot {
                for c in left..right {
                    self.cells[r * self.cols + c] = Cell::default();
                }
                self.bump_row(r);
            }
            return;
        }

        if rows > 0 {
            for r in top..(bot - shift) {
                let src_r = r + shift;
                for c in left..right {
                    let src = self.cells[src_r * self.cols + c].clone();
                    self.cells[r * self.cols + c] = src;
                }
                self.bump_row(r);
            }
            for r in (bot - shift)..bot {
                for c in left..right {
                    self.cells[r * self.cols + c] = Cell::default();
                }
                self.bump_row(r);
            }
        } else {
            for r in ((top + shift)..bot).rev() {
                let src_r = r - shift;
                for c in left..right {
                    let src = self.cells[src_r * self.cols + c].clone();
                    self.cells[r * self.cols + c] = src;
                }
                self.bump_row(r);
            }
            for r in top..(top + shift) {
                for c in left..right {
                    self.cells[r * self.cols + c] = Cell::default();
                }
                self.bump_row(r);
            }
        }
    }

    pub fn row_cells(&self, row: usize) -> &[Cell] {
        if row >= self.rows || self.cols == 0 {
            return &[];
        }
        let start = row * self.cols;
        &self.cells[start..start + self.cols]
    }

    pub fn cells_text(cells: &[Cell]) -> String {
        let mut out = String::with_capacity(cells.len());
        for cell in cells {
            let t = cell.as_str();
            if t.is_empty() {
                continue;
            }
            out.push_str(t);
        }
        out
    }

    pub fn row_text(&self, row: usize) -> String {
        Self::cells_text(self.row_cells(row))
    }
}

#[derive(Debug, Clone)]
pub struct GridEntry {
    pub grid: Grid,
    pub explicitly_resized: bool,
    pub has_received_lines: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum FloatAnchor {
    #[default]
    NW,
    NE,
    SW,
    SE,
}

impl FloatAnchor {
    pub fn parse(s: &str) -> Self {
        match s {
            "NE" => Self::NE,
            "SW" => Self::SW,
            "SE" => Self::SE,
            _ => Self::NW,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum LayerKind {
    Root = 0,
    Split = 1,
    Message = 2,
    Float = 3,
}

#[derive(Debug, Clone, PartialEq)]
pub enum PlacementKind {
    Root,
    Split {
        win: u64,
        start_row: usize,
        start_col: usize,
        width: usize,
        height: usize,
    },
    Float {
        win: u64,
        anchor: FloatAnchor,
        anchor_grid: u64,
        anchor_row: f64,
        anchor_col: f64,
        focusable: bool,
        zindex: i64,
        compindex: i64,
        screen_row: Option<f64>,
        screen_col: Option<f64>,
        order: u64,
    },
    Message {
        row: usize,
        scrolled: bool,
        sep_char: String,
        zindex: i64,
        order: u64,
    },
    External {
        win: u64,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct WindowPlacement {
    pub kind: PlacementKind,
    pub hidden: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct WinViewport {
    pub win: u64,
    pub topline: u64,
    pub botline: u64,
    pub curline: u64,
    pub curcol: u64,
    pub line_count: u64,
    pub scroll_delta: i64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct WinViewportMargins {
    pub win: u64,
    pub top: u16,
    pub bottom: u16,
    pub left: u16,
    pub right: u16,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct BatchScrollInfo {
    pub grid_scroll_rows: i64,
    pub has_grid_scroll: bool,
    pub grid_scroll_top: usize,
    pub grid_scroll_bot: usize,
    pub prev_viewport: Option<WinViewport>,
    pub had_viewport: bool,
    pub had_resize: bool,
}

#[derive(Debug, Clone)]
pub struct ResolvedLayer {
    pub grid_id: u64,
    pub win_id: u64,
    pub kind: LayerKind,
    pub row: f32,
    pub col: f32,
    pub width: usize,
    pub height: usize,
    pub focusable: bool,
    pub zindex: i64,
    pub compindex: i64,
    pub order: u64,
    pub msg_scrolled: bool,
}

#[derive(Debug, Clone)]
pub struct EditorState {
    pub grids: BTreeMap<u64, GridEntry>,
    pub placements: BTreeMap<u64, WindowPlacement>,
    pub viewports: HashMap<u64, WinViewport>,
    pub viewport_margins: HashMap<u64, WinViewportMargins>,
    pub default_colors: DefaultColors,
    pub hl_attrs: HashMap<u64, HlAttr>,
    pub hl_version: u64,
    pub modes: Vec<ModeInfo>,
    pub current_mode_idx: usize,
    pub current_mode_name: String,
    pub mode_version: u32,
    pub cursor_grid: u64,
    pub cursor_row: usize,
    pub cursor_col: usize,
    pub cursor_style_enabled: bool,
    pub flush_count: u64,
    pub pending_resync: bool,
    pub placement_seq: u64,
    pub pending_placements: HashSet<u64>,
    pub batch_scroll: HashMap<u64, BatchScrollInfo>,
    pub removed_anim_grids: Vec<u64>,
    pub pending_anim_reset: bool,
    next_grid_epoch: u64,
}

impl Default for EditorState {
    fn default() -> Self {
        let mut grids = BTreeMap::new();
        let mut root_grid = Grid::new(DEFAULT_COLS as usize, DEFAULT_ROWS as usize);
        root_grid.epoch = 1;
        grids.insert(
            1,
            GridEntry {
                grid: root_grid,
                explicitly_resized: true,
                has_received_lines: true,
            },
        );
        let mut placements = BTreeMap::new();
        placements.insert(
            1,
            WindowPlacement {
                kind: PlacementKind::Root,
                hidden: false,
            },
        );
        Self {
            grids,
            placements,
            viewports: HashMap::new(),
            viewport_margins: HashMap::new(),
            default_colors: DefaultColors::default(),
            hl_attrs: HashMap::new(),
            hl_version: 1,
            modes: vec![ModeInfo::default()],
            current_mode_idx: 0,
            current_mode_name: "normal".to_string(),
            mode_version: 0,
            cursor_grid: 1,
            cursor_row: 0,
            cursor_col: 0,
            cursor_style_enabled: true,
            flush_count: 0,
            pending_resync: false,
            placement_seq: 0,
            pending_placements: HashSet::new(),
            batch_scroll: HashMap::new(),
            removed_anim_grids: Vec::new(),
            pending_anim_reset: false,
            next_grid_epoch: 2,
        }
    }
}

static EMPTY_GRID: Grid = Grid {
    cols: 0,
    rows: 0,
    cells: Vec::new(),
    row_gens: Vec::new(),
    epoch: 0,
    next_row_gen: 1,
};

impl EditorState {
    fn alloc_grid_epoch(&mut self) -> u64 {
        let epoch = self.next_grid_epoch;
        self.next_grid_epoch = self.next_grid_epoch.wrapping_add(1);
        epoch
    }

    pub fn root_grid(&self) -> &Grid {
        self.grids.get(&1).map_or(&EMPTY_GRID, |e| &e.grid)
    }

    pub fn grid(&self, grid_id: u64) -> Option<&Grid> {
        self.grids.get(&grid_id).map(|e| &e.grid)
    }

    /// Ensures a grid entry exists, initializing any newly seen grid to root dimensions.
    pub fn ensure_grid_entry(&mut self, grid_id: u64) -> &mut GridEntry {
        let root_cols = self.root_grid().cols;
        let root_rows = self.root_grid().rows;
        let next_epoch = self.next_grid_epoch;
        match self.grids.entry(grid_id) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => {
                self.next_grid_epoch = self.next_grid_epoch.wrapping_add(1);
                let mut grid = Grid::new(root_cols, root_rows);
                grid.epoch = next_epoch;
                entry.insert(GridEntry {
                    grid,
                    explicitly_resized: false,
                    has_received_lines: grid_id == 1,
                })
            }
        }
    }

    /// Ensures a grid exists, initializing any newly seen grid to root dimensions.
    pub fn ensure_grid(&mut self, grid_id: u64) -> &mut Grid {
        &mut self.ensure_grid_entry(grid_id).grid
    }

    pub fn resize_grid(&mut self, grid_id: u64, cols: usize, rows: usize) {
        let next_epoch = self.next_grid_epoch;
        match self.grids.entry(grid_id) {
            Entry::Occupied(entry) => {
                let entry = entry.into_mut();
                entry.grid.resize(cols, rows);
                entry.explicitly_resized = true;
            }
            Entry::Vacant(entry) => {
                self.next_grid_epoch = self.next_grid_epoch.wrapping_add(1);
                let mut grid = Grid::new(cols, rows);
                grid.epoch = next_epoch;
                entry.insert(GridEntry {
                    grid,
                    explicitly_resized: true,
                    has_received_lines: grid_id == 1,
                });
            }
        }
        self.batch_scroll.entry(grid_id).or_default().had_resize = true;

        if grid_id > 1 && !self.placements.contains_key(&grid_id) {
            self.pending_placements.insert(grid_id);
        }

        if grid_id == 1 {
            // Keep implicitly sized message grids matched to root dimensions.
            let msg_grids: Vec<u64> = self
                .placements
                .iter()
                .filter_map(|(&gid, p)| match p.kind {
                    PlacementKind::Message { .. } => Some(gid),
                    _ => None,
                })
                .collect();
            for gid in msg_grids {
                if let Some(msg_entry) = self.grids.get_mut(&gid) {
                    if !msg_entry.explicitly_resized {
                        msg_entry.grid.resize(cols, rows);
                    }
                }
            }
        }
    }

    pub fn next_seq(&mut self) -> u64 {
        self.placement_seq = self.placement_seq.wrapping_add(1);
        self.placement_seq
    }

    /// Clears stale grid cells, subgrids, and highlight attributes when the first `redraw`
    /// after re-attaching arrives.
    pub fn reset_for_resync(&mut self) {
        let root_cols = self.root_grid().cols;
        let root_rows = self.root_grid().rows;
        let mut root_grid = Grid::new(root_cols, root_rows);
        root_grid.epoch = self.alloc_grid_epoch();
        root_grid.clear();

        self.grids.clear();
        self.grids.insert(
            1,
            GridEntry {
                grid: root_grid,
                explicitly_resized: true,
                has_received_lines: true,
            },
        );
        self.placements.clear();
        self.placements.insert(
            1,
            WindowPlacement {
                kind: PlacementKind::Root,
                hidden: false,
            },
        );
        self.viewports.clear();
        self.viewport_margins.clear();
        self.hl_attrs.clear();
        self.hl_version = self.hl_version.wrapping_add(1);
        self.cursor_grid = 1;
        self.cursor_row = 0;
        self.cursor_col = 0;
        self.placement_seq = 0;
        self.pending_placements.clear();
        self.batch_scroll.clear();
        self.removed_anim_grids.clear();
        self.pending_anim_reset = true;
        self.pending_resync = false;
    }

    pub fn has_unplaced_grids(&self) -> bool {
        !self.pending_placements.is_empty()
    }

    pub fn needs_multigrid_resync(&self) -> bool {
        if !self.pending_placements.is_empty() {
            return true;
        }
        if self.cursor_grid > 1 {
            let cursor_placed = self.placements.get(&self.cursor_grid).is_some_and(|p| {
                !p.hidden
                    && matches!(
                        p.kind,
                        PlacementKind::Split { .. }
                            | PlacementKind::Float { .. }
                            | PlacementKind::Message { .. }
                    )
            });
            let cursor_has_lines = self
                .grids
                .get(&self.cursor_grid)
                .is_some_and(|entry| entry.has_received_lines);
            if !cursor_placed || !cursor_has_lines {
                return true;
            }
        }
        self.placements.iter().any(|(&gid, placement)| {
            !placement.hidden
                && matches!(
                    placement.kind,
                    PlacementKind::Split { .. } | PlacementKind::Float { .. }
                )
                && self
                    .grids
                    .get(&gid)
                    .is_some_and(|entry| !entry.has_received_lines)
        })
    }

    /// Resolves effective `(fg, bg)` 24-bit RGB colors for a highlight id.
    pub fn resolve_colors(&self, hl_id: u64) -> (u32, u32) {
        let style = self.resolve_style(hl_id);
        (style.fg, style.bg)
    }

    /// Resolves full visual attributes for a highlight id, applying reverse video and `sp -> fg` fallback.
    pub fn resolve_style(&self, hl_id: u64) -> ResolvedStyle {
        let attr = self.hl_attrs.get(&hl_id);
        let mut fg = attr.and_then(|a| a.fg).unwrap_or(self.default_colors.fg);
        let mut bg = attr.and_then(|a| a.bg).unwrap_or(self.default_colors.bg);
        if attr.is_some_and(|a| a.reverse) {
            std::mem::swap(&mut fg, &mut bg);
        }
        let sp = attr.and_then(|a| a.sp).unwrap_or(fg);
        ResolvedStyle {
            fg,
            bg,
            sp,
            blend: attr.map_or(0, |a| a.blend.min(100)),
            bold: attr.is_some_and(|a| a.bold),
            italic: attr.is_some_and(|a| a.italic),
            underline: attr.map_or(UnderlineStyle::None, |a| a.underline),
            strikethrough: attr.is_some_and(|a| a.strikethrough),
        }
    }

    pub fn current_mode(&self) -> ModeInfo {
        self.modes
            .get(self.current_mode_idx)
            .cloned()
            .unwrap_or_else(|| ModeInfo {
                name: self.current_mode_name.clone(),
                ..ModeInfo::default()
            })
    }

    fn resolve_origin(&self, grid_id: u64, depth: u8) -> (f64, f64) {
        if grid_id == 1 || depth >= 8 {
            return (0.0, 0.0);
        }
        let Some(placement) = self.placements.get(&grid_id) else {
            return (0.0, 0.0);
        };
        match &placement.kind {
            PlacementKind::Root | PlacementKind::External { .. } => (0.0, 0.0),
            PlacementKind::Split {
                start_row,
                start_col,
                ..
            } => (*start_row as f64, *start_col as f64),
            PlacementKind::Message { row, .. } => (*row as f64, 0.0),
            PlacementKind::Float {
                anchor,
                anchor_grid,
                anchor_row,
                anchor_col,
                screen_row,
                screen_col,
                ..
            } => {
                if let (Some(sr), Some(sc)) = (screen_row, screen_col) {
                    return (*sr, *sc);
                }
                let Some(grid) = self.grid(grid_id) else {
                    return (0.0, 0.0);
                };
                let (base_row, base_col) = self.resolve_origin(*anchor_grid, depth + 1);
                let abs_row = base_row + anchor_row;
                let abs_col = base_col + anchor_col;
                let w = grid.cols as f64;
                let h = grid.rows as f64;
                let (raw_row, raw_col) = match anchor {
                    FloatAnchor::NW => (abs_row, abs_col),
                    FloatAnchor::NE => (abs_row, abs_col - w),
                    FloatAnchor::SW => (abs_row - h, abs_col),
                    FloatAnchor::SE => (abs_row - h, abs_col - w),
                };
                let root = self.root_grid();
                let max_row = root.rows.saturating_sub(grid.rows) as f64;
                let max_col = root.cols.saturating_sub(grid.cols) as f64;
                (raw_row.clamp(0.0, max_row), raw_col.clamp(0.0, max_col))
            }
        }
    }

    /// Returns all visible layers sorted back-to-front:
    /// Root (grid 1) -> Split windows -> Overlay layers (Message and Float by zindex, compindex, order, grid_id).
    pub fn visible_layers(&self) -> Vec<ResolvedLayer> {
        let root = self.root_grid();
        let root_cols = root.cols;
        let root_rows = root.rows;
        let mut layers = Vec::with_capacity(self.placements.len());

        for (&grid_id, placement) in &self.placements {
            if placement.hidden {
                continue;
            }
            let Some(grid) = self.grid(grid_id) else {
                continue;
            };
            match &placement.kind {
                PlacementKind::Root => {
                    if grid.cols == 0 || grid.rows == 0 {
                        continue;
                    }
                    let win_id = self.viewports.get(&grid_id).map_or(0, |v| v.win);
                    layers.push(ResolvedLayer {
                        grid_id,
                        win_id,
                        kind: LayerKind::Root,
                        row: 0.0,
                        col: 0.0,
                        width: grid.cols,
                        height: grid.rows,
                        focusable: true,
                        zindex: 0,
                        compindex: 0,
                        order: 0,
                        msg_scrolled: false,
                    });
                }
                PlacementKind::Split {
                    win,
                    start_row,
                    start_col,
                    width,
                    height,
                } => {
                    let w = (*width)
                        .min(grid.cols)
                        .min(root_cols.saturating_sub(*start_col));
                    let h = (*height)
                        .min(grid.rows)
                        .min(root_rows.saturating_sub(*start_row));
                    if w == 0 || h == 0 {
                        continue;
                    }
                    let win_id = if *win != 0 {
                        *win
                    } else {
                        self.viewports.get(&grid_id).map_or(0, |v| v.win)
                    };
                    layers.push(ResolvedLayer {
                        grid_id,
                        win_id,
                        kind: LayerKind::Split,
                        row: *start_row as f32,
                        col: *start_col as f32,
                        width: w,
                        height: h,
                        focusable: true,
                        zindex: 0,
                        compindex: 0,
                        order: 0,
                        msg_scrolled: false,
                    });
                }
                PlacementKind::Message {
                    row,
                    scrolled,
                    zindex,
                    order,
                    ..
                } => {
                    let r = (*row).min(root_rows.saturating_sub(1));
                    let w = grid.cols.min(root_cols);
                    let h = root_rows.saturating_sub(r).min(grid.rows);
                    if w == 0 || h == 0 {
                        continue;
                    }
                    layers.push(ResolvedLayer {
                        grid_id,
                        win_id: 0,
                        kind: LayerKind::Message,
                        row: r as f32,
                        col: 0.0,
                        width: w,
                        height: h,
                        focusable: true,
                        zindex: *zindex,
                        compindex: 0,
                        order: *order,
                        msg_scrolled: *scrolled,
                    });
                }
                PlacementKind::Float {
                    win,
                    focusable,
                    zindex,
                    compindex,
                    order,
                    ..
                } => {
                    let w = grid.cols.min(root_cols);
                    let h = grid.rows.min(root_rows);
                    if w == 0 || h == 0 {
                        continue;
                    }
                    let (row_f, col_f) = self.resolve_origin(grid_id, 0);
                    let max_row = root_rows.saturating_sub(h) as f64;
                    let max_col = root_cols.saturating_sub(w) as f64;
                    let win_id = if *win != 0 {
                        *win
                    } else {
                        self.viewports.get(&grid_id).map_or(0, |v| v.win)
                    };
                    layers.push(ResolvedLayer {
                        grid_id,
                        win_id,
                        kind: LayerKind::Float,
                        row: row_f.clamp(0.0, max_row) as f32,
                        col: col_f.clamp(0.0, max_col) as f32,
                        width: w,
                        height: h,
                        focusable: *focusable,
                        zindex: *zindex,
                        compindex: *compindex,
                        order: *order,
                        msg_scrolled: false,
                    });
                }
                PlacementKind::External { .. } => {}
            }
        }

        fn layer_group(kind: LayerKind) -> u8 {
            match kind {
                LayerKind::Root => 0,
                LayerKind::Split => 1,
                LayerKind::Message | LayerKind::Float => 2,
            }
        }

        layers.sort_by(|a, b| {
            layer_group(a.kind)
                .cmp(&layer_group(b.kind))
                .then_with(|| match layer_group(a.kind) {
                    1 => (a.row as usize)
                        .cmp(&(b.row as usize))
                        .then_with(|| (a.col as usize).cmp(&(b.col as usize)))
                        .then_with(|| a.grid_id.cmp(&b.grid_id)),
                    2 => a
                        .zindex
                        .cmp(&b.zindex)
                        .then_with(|| a.compindex.cmp(&b.compindex))
                        .then_with(|| a.order.cmp(&b.order))
                        .then_with(|| a.grid_id.cmp(&b.grid_id)),
                    _ => a.grid_id.cmp(&b.grid_id),
                })
        });

        layers
    }

    /// Resolves the `ext_multigrid` `grid_id` currently hosting `win_id`.
    pub fn grid_for_win(&self, win_id: u64) -> Option<u64> {
        if win_id == 0 {
            return None;
        }
        for (&gid, placement) in &self.placements {
            match placement.kind {
                PlacementKind::Split { win, .. }
                | PlacementKind::Float { win, .. }
                | PlacementKind::External { win }
                    if win == win_id =>
                {
                    return Some(gid);
                }
                _ => {}
            }
        }
        self.viewports
            .iter()
            .find_map(|(&gid, vp)| (vp.win == win_id).then_some(gid))
    }

    /// Returns the composited visible text across all layers at root `row`.
    pub fn composited_row_text(&self, row: usize) -> String {
        let root_cols = self.root_grid().cols;
        let root_rows = self.root_grid().rows;
        if row >= root_rows || root_cols == 0 {
            return String::new();
        }
        let mut cells = vec![CellText::SPACE; root_cols];
        for layer in self.visible_layers() {
            let Some(grid) = self.grid(layer.grid_id) else {
                continue;
            };
            let start_row = layer.row.round() as isize;
            let start_col = layer.col.round() as isize;
            let rel_r = row as isize - start_row;
            if rel_r < 0 || rel_r >= layer.height as isize {
                continue;
            }
            let local_r = rel_r as usize;
            for local_c in 0..layer.width {
                let global_c = start_col + local_c as isize;
                if global_c < 0 || global_c >= root_cols as isize {
                    continue;
                }
                if let Some(cell) = grid.cell(local_r, local_c) {
                    cells[global_c as usize] = cell.text.clone();
                }
            }
        }
        let mut out = String::with_capacity(root_cols);
        for t in &cells {
            let s = t.as_str();
            if !s.is_empty() {
                out.push_str(s);
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grid_clear_resets_all_cells_to_space_and_hl_zero() {
        let mut grid = Grid::new(4, 3);
        grid.set_cell(0, 0, "A", 5);
        grid.set_cell(1, 2, "B", 9);
        grid.set_cell(2, 3, "C", 3);

        grid.clear();

        for r in 0..3 {
            for c in 0..4 {
                let cell = grid.cell(r, c).unwrap();
                assert_eq!(cell.text, " ");
                assert_eq!(cell.hl_id, 0);
            }
        }
    }

    #[test]
    fn grid_scroll_downward_shifts_bounded_region_and_clears_top_rows() {
        let mut grid = Grid::new(4, 5);
        // Populate rows 0..5 with row-tagged characters and distinct hl_ids;
        // col 0 and col 3 sit outside [left=1..right=3].
        for r in 0..5 {
            for c in 0..4 {
                grid.set_cell(r, c, format!("{r}"), (r * 10 + c) as u64);
            }
        }

        // Scroll region rows [1..4], cols [1..3] downward by 1 (rows = -1)
        grid.scroll(1, 4, 1, 3, -1, 0);

        // Row 0 (above region) is untouched
        assert_eq!(grid.row_text(0), "0000");

        // Row 1 (exposed top row inside [1..3]) is cleared to " " with hl_id = 0
        assert_eq!(grid.cell(1, 0).unwrap().text, "1");
        assert_eq!(grid.cell(1, 0).unwrap().hl_id, 10);
        assert_eq!(grid.cell(1, 1).unwrap().text, " ");
        assert_eq!(grid.cell(1, 1).unwrap().hl_id, 0);
        assert_eq!(grid.cell(1, 2).unwrap().text, " ");
        assert_eq!(grid.cell(1, 2).unwrap().hl_id, 0);
        assert_eq!(grid.cell(1, 3).unwrap().text, "1");
        assert_eq!(grid.cell(1, 3).unwrap().hl_id, 13);

        // Row 2 inside [1..3] receives former row 1 (text & hl_id)
        assert_eq!(grid.cell(2, 1).unwrap().text, "1");
        assert_eq!(grid.cell(2, 1).unwrap().hl_id, 11);
        assert_eq!(grid.cell(2, 2).unwrap().text, "1");
        assert_eq!(grid.cell(2, 2).unwrap().hl_id, 12);

        // Row 3 inside [1..3] receives former row 2 (text & hl_id)
        assert_eq!(grid.cell(3, 1).unwrap().text, "2");
        assert_eq!(grid.cell(3, 1).unwrap().hl_id, 21);
        assert_eq!(grid.cell(3, 2).unwrap().text, "2");
        assert_eq!(grid.cell(3, 2).unwrap().hl_id, 22);

        // Row 4 (below region) is untouched
        assert_eq!(grid.row_text(4), "4444");
    }

    #[test]
    fn grid_scroll_clears_entire_region_when_shift_meets_or_exceeds_height() {
        for shift in [3_isize, 5, -3, -5] {
            let mut grid = Grid::new(4, 5);
            for r in 0..5 {
                for c in 0..4 {
                    grid.set_cell(r, c, "X", 7);
                }
            }

            // Region height is 4 - 1 = 3; |shift| >= 3 clears all cells in [1..4, 1..3]
            grid.scroll(1, 4, 1, 3, shift, 0);

            for r in 0..5 {
                for c in 0..4 {
                    let cell = grid.cell(r, c).unwrap();
                    if (1..4).contains(&r) && (1..3).contains(&c) {
                        assert_eq!(cell.text, " ", "shift={shift} at ({r},{c})");
                        assert_eq!(cell.hl_id, 0, "shift={shift} at ({r},{c})");
                    } else {
                        assert_eq!(cell.text, "X", "shift={shift} outside at ({r},{c})");
                        assert_eq!(cell.hl_id, 7, "shift={shift} outside at ({r},{c})");
                    }
                }
            }
        }
    }

    #[test]
    fn resolve_style_swaps_explicit_and_default_colors_when_reverse_is_true() {
        let mut state = EditorState {
            default_colors: DefaultColors {
                fg: 0xAA_BB_CC,
                bg: 0x11_22_33,
                sp: 0xFF_00_00,
            },
            ..Default::default()
        };

        // Explicit fg + bg with reverse: true (and omitted sp falls back to swapped fg)
        state.hl_attrs.insert(
            1,
            HlAttr {
                fg: Some(0xFE_DC_BA),
                bg: Some(0x12_34_56),
                sp: None,
                reverse: true,
                bold: true,
                ..HlAttr::default()
            },
        );
        assert_eq!(state.resolve_colors(1), (0x12_34_56, 0xFE_DC_BA));
        let style1 = state.resolve_style(1);
        assert_eq!(style1.fg, 0x12_34_56);
        assert_eq!(style1.bg, 0xFE_DC_BA);
        assert_eq!(style1.sp, 0x12_34_56);
        assert!(style1.bold);

        // Omitted fg + bg with reverse: true falls back to default_colors before swapping
        state.hl_attrs.insert(
            2,
            HlAttr {
                fg: None,
                bg: None,
                sp: None,
                reverse: true,
                ..HlAttr::default()
            },
        );
        assert_eq!(state.resolve_colors(2), (0x11_22_33, 0xAA_BB_CC));

        // Partial override: explicit fg, omitted bg -> bg defaults first, then swaps
        state.hl_attrs.insert(
            3,
            HlAttr {
                fg: Some(0x99_88_77),
                bg: None,
                sp: Some(0x44_55_66),
                reverse: true,
                ..HlAttr::default()
            },
        );
        let style3 = state.resolve_style(3);
        assert_eq!(style3.fg, 0x11_22_33);
        assert_eq!(style3.bg, 0x99_88_77);
        assert_eq!(style3.sp, 0x44_55_66);
    }

    #[test]
    fn resize_grid_only_marks_unplaced_subgrids_as_pending_placement() {
        let mut state = EditorState::default();
        assert!(!state.has_unplaced_grids());
        assert!(!state.needs_multigrid_resync());

        // Root grid resize never populates pending_placements
        state.resize_grid(1, 80, 24);
        assert!(!state.has_unplaced_grids());
        assert!(!state.needs_multigrid_resync());

        // Resizing an unplaced subgrid marks it pending until win_pos/win_float_pos places it
        state.resize_grid(3, 40, 22);
        assert!(state.has_unplaced_grids());
        assert!(state.needs_multigrid_resync());
        assert!(state.pending_placements.contains(&3));

        // Once placed and lines received, subsequent resize_grid on that placed subgrid
        // does not re-add it to pending_placements
        state.pending_placements.remove(&3);
        state.placements.insert(
            3,
            WindowPlacement {
                kind: PlacementKind::Split {
                    win: 1003,
                    start_row: 0,
                    start_col: 40,
                    width: 40,
                    height: 22,
                },
                hidden: false,
            },
        );
        state.grids.get_mut(&3).unwrap().has_received_lines = true;
        assert!(!state.needs_multigrid_resync());

        state.resize_grid(3, 35, 22);
        assert!(!state.has_unplaced_grids());
        assert!(!state.needs_multigrid_resync());
    }

    #[test]
    fn compact_cell_stores_1_to_4_byte_utf8_inline_and_spills_graphemes_to_heap() {
        let default_cell = Cell::default();
        assert_eq!(default_cell.as_str(), " ");
        assert!(default_cell.text.is_inline());

        let mut grid = Grid::new(6, 2);
        // 1-byte ASCII, 2-byte Latin, 3-byte CJK/BMP, 4-byte emoji (all inline), >4-byte ZWJ cluster (heap)
        let flag = "\u{1F1FA}\u{1F1F8}"; // 8 UTF-8 bytes
        grid.set_cell(0, 0, "A", 1);
        grid.set_cell(0, 1, "\u{00E9}", 2); // 2 bytes
        grid.set_cell(0, 2, "\u{4E2D}", 3); // 3 bytes
        grid.set_cell(0, 3, "\u{1F680}", 4); // 4 bytes
        grid.set_cell(0, 4, flag, 5); // 8 bytes -> heap
        grid.set_cell(0, 5, "", 6); // 0 bytes (wide continuation) -> inline

        assert!(grid.cell(0, 0).unwrap().text.is_inline());
        assert!(grid.cell(0, 1).unwrap().text.is_inline());
        assert!(grid.cell(0, 2).unwrap().text.is_inline());
        assert!(grid.cell(0, 3).unwrap().text.is_inline());
        assert!(!grid.cell(0, 4).unwrap().text.is_inline());
        assert!(grid.cell(0, 5).unwrap().text.is_inline());

        assert_eq!(grid.cell(0, 0).unwrap().as_str(), "A");
        assert_eq!(grid.cell(0, 1).unwrap().as_str(), "\u{00E9}");
        assert_eq!(grid.cell(0, 2).unwrap().as_str(), "\u{4E2D}");
        assert_eq!(grid.cell(0, 3).unwrap().as_str(), "\u{1F680}");
        assert_eq!(grid.cell(0, 4).unwrap().as_str(), flag);
        assert_eq!(grid.cell(0, 5).unwrap().as_str(), "");
        assert_eq!(grid.row_text(0), format!("A\u{00E9}\u{4E2D}\u{1F680}{flag}"));

        // Scroll downward preserves inline & heap cells and resets exposed top row to inline spaces
        grid.scroll(0, 2, 0, 6, -1, 0);
        assert_eq!(grid.row_text(0), "      ");
        assert!(grid.cell(0, 4).unwrap().text.is_inline());
        assert_eq!(grid.cell(1, 0).unwrap().as_str(), "A");
        assert_eq!(grid.cell(1, 3).unwrap().as_str(), "\u{1F680}");
        assert_eq!(grid.cell(1, 4).unwrap().as_str(), flag);
        assert_eq!(grid.cell(1, 4).unwrap().hl_id, 5);

        grid.clear();
        assert_eq!(grid.row_text(1), "      ");
        assert!(grid.cell(1, 4).unwrap().text.is_inline());
    }

    #[test]
    fn root_grid_ensure_grid_and_resize_grid_handle_edge_cases() {
        let mut state = EditorState::default();
        state.resize_grid(1, 42, 12);
        assert_eq!(state.root_grid().cols, 42);
        assert_eq!(state.root_grid().rows, 12);

        // ensure_grid creates missing subgrid with root dimensions and preserves existing cells
        {
            let sub = state.ensure_grid(7);
            assert_eq!(sub.cols, 42);
            assert_eq!(sub.rows, 12);
            sub.set_cell(0, 0, "X", 3);
        }
        let sub_again = state.ensure_grid(7);
        assert_eq!(sub_again.cell(0, 0).unwrap().as_str(), "X");
        assert!(!state.grids.get(&7).unwrap().explicitly_resized);

        // resize_grid creates a new grid if absent and updates existing grids
        state.resize_grid(8, 10, 4);
        assert_eq!(state.grid(8).unwrap().cols, 10);
        assert_eq!(state.grid(8).unwrap().rows, 4);
        assert!(state.grids.get(&8).unwrap().explicitly_resized);

        // Removing root grid 1 falls back to empty grid without panicking
        state.grids.remove(&1);
        let fallback = state.root_grid();
        assert_eq!(fallback.cols, 0);
        assert_eq!(fallback.rows, 0);
    }
}
