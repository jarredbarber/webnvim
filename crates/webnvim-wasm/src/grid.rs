use std::collections::HashMap;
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cell {
    pub text: String,
    pub hl_id: u64,
}

impl Default for Cell {
    fn default() -> Self {
        Self {
            text: " ".to_string(),
            hl_id: 0,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Grid {
    pub cols: usize,
    pub rows: usize,
    pub cells: Vec<Cell>,
}

impl Grid {
    pub fn new(cols: usize, rows: usize) -> Self {
        Self {
            cols,
            rows,
            cells: vec![Cell::default(); cols.saturating_mul(rows)],
        }
    }

    pub fn resize(&mut self, cols: usize, rows: usize) {
        let mut next = vec![Cell::default(); cols.saturating_mul(rows)];
        let copy_rows = self.rows.min(rows);
        let copy_cols = self.cols.min(cols);
        for r in 0..copy_rows {
            for c in 0..copy_cols {
                next[r * cols + c] = self.cells[r * self.cols + c].clone();
            }
        }
        self.cols = cols;
        self.rows = rows;
        self.cells = next;
    }

    pub fn clear(&mut self) {
        for cell in &mut self.cells {
            cell.text.clear();
            cell.text.push(' ');
            cell.hl_id = 0;
        }
    }

    pub fn cell(&self, row: usize, col: usize) -> Option<&Cell> {
        if row < self.rows && col < self.cols {
            Some(&self.cells[row * self.cols + col])
        } else {
            None
        }
    }

    pub fn set_cell(&mut self, row: usize, col: usize, text: String, hl_id: u64) {
        if row < self.rows && col < self.cols {
            let idx = row * self.cols + col;
            self.cells[idx].text = text;
            self.cells[idx].hl_id = hl_id;
        }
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
                    self.set_cell(r, c, " ".to_string(), 0);
                }
            }
            return;
        }

        if rows > 0 {
            // Scroll up: destination r gets source r + shift
            for r in top..(bot - shift) {
                let src_r = r + shift;
                for c in left..right {
                    let src = self.cells[src_r * self.cols + c].clone();
                    self.cells[r * self.cols + c] = src;
                }
            }
            for r in (bot - shift)..bot {
                for c in left..right {
                    self.set_cell(r, c, " ".to_string(), 0);
                }
            }
        } else {
            // Scroll down: destination r gets source r - shift (iterate bottom-up)
            for r in ((top + shift)..bot).rev() {
                let src_r = r - shift;
                for c in left..right {
                    let src = self.cells[src_r * self.cols + c].clone();
                    self.cells[r * self.cols + c] = src;
                }
            }
            for r in top..(top + shift) {
                for c in left..right {
                    self.set_cell(r, c, " ".to_string(), 0);
                }
            }
        }
    }

    pub fn row_text(&self, row: usize) -> String {
        if row >= self.rows {
            return String::new();
        }
        let mut out = String::with_capacity(self.cols);
        for c in 0..self.cols {
            let t = &self.cells[row * self.cols + c].text;
            if t.is_empty() {
                continue;
            }
            out.push_str(t);
        }
        out
    }
}

#[derive(Debug, Clone)]
pub struct EditorState {
    pub grid: Grid,
    pub default_colors: DefaultColors,
    pub hl_attrs: HashMap<u64, HlAttr>,
    pub modes: Vec<ModeInfo>,
    pub current_mode_idx: usize,
    pub current_mode_name: String,
    pub cursor_grid: u64,
    pub cursor_row: usize,
    pub cursor_col: usize,
    pub cursor_style_enabled: bool,
    pub flush_count: u64,
    pub pending_resync: bool,
}

impl Default for EditorState {
    fn default() -> Self {
        Self {
            grid: Grid::new(DEFAULT_COLS as usize, DEFAULT_ROWS as usize),
            default_colors: DefaultColors::default(),
            hl_attrs: HashMap::new(),
            modes: vec![ModeInfo::default()],
            current_mode_idx: 0,
            current_mode_name: "normal".to_string(),
            cursor_grid: 1,
            cursor_row: 0,
            cursor_col: 0,
            cursor_style_enabled: true,
            flush_count: 0,
            pending_resync: false,
        }
    }
}

impl EditorState {
    /// Clears stale grid cells and highlight attributes when the first `redraw` after
    /// re-attaching arrives.
    pub fn reset_for_resync(&mut self) {
        self.grid.clear();
        self.hl_attrs.clear();
        self.pending_resync = false;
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
}
