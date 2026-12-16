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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grid_clear_resets_all_cells_to_space_and_hl_zero() {
        let mut grid = Grid::new(4, 3);
        grid.set_cell(0, 0, "A".to_string(), 5);
        grid.set_cell(1, 2, "B".to_string(), 9);
        grid.set_cell(2, 3, "C".to_string(), 3);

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
                    grid.set_cell(r, c, "X".to_string(), 7);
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
}
