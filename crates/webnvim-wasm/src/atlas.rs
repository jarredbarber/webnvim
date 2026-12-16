use std::collections::HashMap;
use swash::scale::{image::Content, Render, ScaleContext, Source};
use swash::zeno::{Angle, Transform};
use swash::FontRef;

const PRIMARY_FONT_BYTES: &[u8] = include_bytes!("../assets/JetBrainsMono-Regular.ttf");
const NERD_FONT_BYTES: &[u8] = include_bytes!("../assets/SymbolsNerdFontMono-Regular.ttf");

pub const FONT_PRIMARY: u8 = 0;
pub const FONT_NERD_SYMBOLS: u8 = 1;

const INITIAL_ATLAS_SIZE: u32 = 1024;
const MAX_ATLAS_SIZE: u32 = 2048;
const GLYPH_PADDING: u32 = 1;
pub const MIN_DPR: f32 = 0.25;

#[inline]
pub fn clamp_dpr(dpr: f32) -> f32 {
    if dpr.is_finite() && dpr > 0.0 {
        dpr.max(MIN_DPR)
    } else {
        1.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct GlyphKey {
    pub font_id: u8,
    pub glyph_id: u16,
    pub bold: bool,
    pub italic: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct GlyphEntry {
    pub u0: f32,
    pub v0: f32,
    pub u1: f32,
    pub v1: f32,
    pub left: i32,
    pub top: i32,
    pub width: u32,
    pub height: u32,
}

pub struct GlyphAtlas {
    pub font_size_px: f32,
    pub nerd_font_size_px: f32,
    pub line_height: f32,
    pub cell_width: f32,
    pub cell_height: f32,
    pub baseline: f32,
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
    pub dirty: bool,
    pub needs_full_upload: bool,
    pub dirty_y_min: u32,
    pub dirty_y_max: u32,
    pub generation: u64,
    pen_x: u32,
    pen_y: u32,
    row_height: u32,
    entries: HashMap<GlyphKey, GlyphEntry>,
    scale_context: ScaleContext,
    primary_font: FontRef<'static>,
    nerd_font: FontRef<'static>,
    primary_face: rustybuzz::Face<'static>,
    nerd_face: rustybuzz::Face<'static>,
    pub ascii_glyph_ids: [u16; 128],
}

impl GlyphAtlas {
    pub fn new(font_size_css: f32, line_height: f32, dpr: f32) -> Self {
        let primary_font = FontRef::from_index(PRIMARY_FONT_BYTES, 0)
            .expect("embedded JetBrainsMono TTF is valid for swash");
        let nerd_font = FontRef::from_index(NERD_FONT_BYTES, 0)
            .expect("embedded SymbolsNerdFontMono TTF is valid for swash");
        let primary_face = rustybuzz::Face::from_slice(PRIMARY_FONT_BYTES, 0)
            .expect("embedded JetBrainsMono TTF is valid for rustybuzz");
        let nerd_face = rustybuzz::Face::from_slice(NERD_FONT_BYTES, 0)
            .expect("embedded SymbolsNerdFontMono TTF is valid for rustybuzz");

        let mut ascii_glyph_ids = [0_u16; 128];
        for b in 0x20_u8..=0x7E_u8 {
            ascii_glyph_ids[b as usize] = primary_font.charmap().map(b as char);
        }

        let mut atlas = Self {
            font_size_px: 14.0,
            nerd_font_size_px: 9.0,
            line_height: 1.25,
            cell_width: 9.0,
            cell_height: 18.0,
            baseline: 14.0,
            width: INITIAL_ATLAS_SIZE,
            height: INITIAL_ATLAS_SIZE,
            pixels: vec![0_u8; (INITIAL_ATLAS_SIZE * INITIAL_ATLAS_SIZE) as usize],
            dirty: true,
            needs_full_upload: true,
            dirty_y_min: 0,
            dirty_y_max: INITIAL_ATLAS_SIZE,
            generation: 0,
            pen_x: GLYPH_PADDING,
            pen_y: GLYPH_PADDING,
            row_height: 0,
            entries: HashMap::new(),
            scale_context: ScaleContext::new(),
            primary_font,
            nerd_font,
            primary_face,
            nerd_face,
            ascii_glyph_ids,
        };
        atlas.set_metrics(font_size_css, line_height, dpr);
        atlas
    }

    #[inline]
    pub fn font_ref(&self, font_id: u8) -> FontRef<'static> {
        match font_id {
            FONT_NERD_SYMBOLS => self.nerd_font,
            _ => self.primary_font,
        }
    }

    #[inline]
    pub fn face(&self, font_id: u8) -> &rustybuzz::Face<'static> {
        match font_id {
            FONT_NERD_SYMBOLS => &self.nerd_face,
            _ => &self.primary_face,
        }
    }

    #[inline]
    pub fn font_scale_px(&self, font_id: u8) -> f32 {
        match font_id {
            FONT_NERD_SYMBOLS => self.nerd_font_size_px,
            _ => self.font_size_px,
        }
    }

    /// Resolves which bundled font slot should render `text` by checking charmaps in fallback order.
    pub fn resolve_font(&self, text: &str) -> u8 {
        let bytes = text.as_bytes();
        if bytes.len() == 1 {
            let b = bytes[0];
            if b < 128 {
                if b == b' ' || b == 0 || self.ascii_glyph_ids[b as usize] != 0 {
                    return FONT_PRIMARY;
                }
                return if self.font_ref(FONT_NERD_SYMBOLS).charmap().map(b as char) != 0 {
                    FONT_NERD_SYMBOLS
                } else {
                    FONT_PRIMARY
                };
            }
        }
        let Some(ch) = text.chars().find(|c| *c != ' ' && *c != '\0') else {
            return FONT_PRIMARY;
        };
        let primary_hit = if (ch as u32) < 128 {
            self.ascii_glyph_ids[ch as usize] != 0
        } else {
            self.font_ref(FONT_PRIMARY).charmap().map(ch) != 0
        };
        if primary_hit {
            FONT_PRIMARY
        } else if self.font_ref(FONT_NERD_SYMBOLS).charmap().map(ch) != 0 {
            FONT_NERD_SYMBOLS
        } else {
            FONT_PRIMARY
        }
    }

    /// Maps a single character to `(font_id, glyph_id)` using the bundled fallback chain.
    #[cfg(test)]
    pub fn resolve_char_glyph(&self, ch: char) -> (u8, u16) {
        let primary_gid = self.font_ref(FONT_PRIMARY).charmap().map(ch);
        if primary_gid != 0 {
            return (FONT_PRIMARY, primary_gid);
        }
        let nerd_gid = self.font_ref(FONT_NERD_SYMBOLS).charmap().map(ch);
        if nerd_gid != 0 {
            return (FONT_NERD_SYMBOLS, nerd_gid);
        }
        (FONT_PRIMARY, 0)
    }

    /// Returns the unligatured glyph ID for a single character in its resolved font.
    #[cfg(test)]
    pub fn shape_char_glyph_id(&self, ch: char) -> u16 {
        self.resolve_char_glyph(ch).1
    }

    pub fn set_metrics(&mut self, font_size_css: f32, line_height: f32, dpr: f32) -> bool {
        let clamped_dpr = clamp_dpr(dpr);
        let px = (font_size_css.max(6.0) * clamped_dpr).round().max(2.0);
        let lh = line_height.clamp(0.8, 3.0);
        if (self.font_size_px - px).abs() < 0.01
            && (self.line_height - lh).abs() < 0.001
            && !self.entries.is_empty()
        {
            return false;
        }
        self.font_size_px = px;
        self.line_height = lh;

        let font = self.font_ref(FONT_PRIMARY);
        let metrics = font.metrics(&[]).scale(px);
        let m_gid = font.charmap().map('M');
        let advance = font.glyph_metrics(&[]).scale(px).advance_width(m_gid);

        let raw_line_height = (metrics.ascent + metrics.descent + metrics.leading).max(px);
        self.cell_width = advance.max(px * 0.5).ceil();
        self.cell_height = (raw_line_height * lh).ceil();
        let extra = (self.cell_height - raw_line_height).max(0.0);
        self.baseline = (metrics.ascent + extra * 0.5).round();

        // Fit Nerd Font Mono fallback icons inside a single cell width so 1em icons do not
        // overflow into adjacent monospace cells.
        let nerd_font = self.font_ref(FONT_NERD_SYMBOLS);
        let nerd_gid = nerd_font.charmap().map('\u{f121}');
        let nerd_adv = nerd_font.glyph_metrics(&[]).scale(px).advance_width(nerd_gid);
        self.nerd_font_size_px = if nerd_adv > self.cell_width && nerd_adv > 0.0 {
            (px * (self.cell_width / nerd_adv)).max(1.0)
        } else {
            px
        };

        self.reset_atlas(INITIAL_ATLAS_SIZE);
        for code in 33_u8..=126_u8 {
            let gid = font.charmap().map(code as char);
            if gid != 0 {
                self.get_or_rasterize_glyph(GlyphKey {
                    font_id: FONT_PRIMARY,
                    glyph_id: gid,
                    bold: false,
                    italic: false,
                });
            }
        }
        true
    }

    pub fn clear_dirty(&mut self) {
        self.dirty = false;
        self.needs_full_upload = false;
        self.dirty_y_min = u32::MAX;
        self.dirty_y_max = 0;
    }

    #[inline]
    pub fn dirty_y_min(&self) -> u32 {
        if self.dirty {
            self.dirty_y_min.min(self.height)
        } else {
            0
        }
    }

    #[inline]
    pub fn dirty_y_max(&self) -> u32 {
        if self.dirty {
            self.dirty_y_max.min(self.height)
        } else {
            0
        }
    }

    fn reset_atlas(&mut self, size: u32) {
        self.width = size;
        self.height = size;
        self.pixels.clear();
        self.pixels.resize((size * size) as usize, 0);
        self.pen_x = GLYPH_PADDING;
        self.pen_y = GLYPH_PADDING;
        self.row_height = 0;
        self.entries.clear();
        self.dirty = true;
        self.needs_full_upload = true;
        self.dirty_y_min = 0;
        self.dirty_y_max = size;
        self.generation = self.generation.wrapping_add(1);
    }

    #[cfg(test)]
    pub fn get_or_rasterize(&mut self, ch: char) -> GlyphEntry {
        if ch == ' ' || ch == '\0' {
            return GlyphEntry::default();
        }
        let (font_id, glyph_id) = self.resolve_char_glyph(ch);
        self.get_or_rasterize_glyph(GlyphKey {
            font_id,
            glyph_id,
            bold: false,
            italic: false,
        })
    }

    pub fn get_or_rasterize_glyph(&mut self, key: GlyphKey) -> GlyphEntry {
        if let Some(&entry) = self.entries.get(&key) {
            return entry;
        }

        if key.glyph_id == 0 {
            let empty = GlyphEntry::default();
            self.entries.insert(key, empty);
            return empty;
        }

        let font = self.font_ref(key.font_id);
        let scale_px = self.font_scale_px(key.font_id);
        let mut scaler = self
            .scale_context
            .builder(font)
            .size(scale_px)
            .hint(!key.italic)
            .build();

        let mut render = Render::new(&[Source::Outline]);
        if key.bold {
            let strength = (scale_px * 0.04).clamp(0.4, 2.0);
            render.embolden(strength);
        }
        if key.italic {
            render.transform(Some(Transform::skew(
                Angle::from_degrees(14.0),
                Angle::ZERO,
            )));
        }

        let Some(image) = render.render(&mut scaler, key.glyph_id) else {
            let empty = GlyphEntry::default();
            self.entries.insert(key, empty);
            return empty;
        };

        let gw = image.placement.width;
        let gh = image.placement.height;
        if gw == 0
            || gh == 0
            || image.content != Content::Mask
            || gw + GLYPH_PADDING * 2 > MAX_ATLAS_SIZE
            || gh + GLYPH_PADDING * 2 > MAX_ATLAS_SIZE
        {
            let empty = GlyphEntry::default();
            self.entries.insert(key, empty);
            return empty;
        }

        if self.pen_x + gw + GLYPH_PADDING > self.width {
            self.pen_x = GLYPH_PADDING;
            self.pen_y += self.row_height + GLYPH_PADDING;
            self.row_height = 0;
        }
        if self.pen_y + gh + GLYPH_PADDING > self.height {
            let next_size = if self.width < MAX_ATLAS_SIZE {
                (self.width * 2).min(MAX_ATLAS_SIZE)
            } else {
                MAX_ATLAS_SIZE
            };
            self.reset_atlas(next_size);
            if self.pen_x + gw + GLYPH_PADDING > self.width
                || self.pen_y + gh + GLYPH_PADDING > self.height
            {
                let empty = GlyphEntry::default();
                self.entries.insert(key, empty);
                return empty;
            }
        }

        let ax = self.pen_x;
        let ay = self.pen_y;
        for row in 0..gh {
            let src_start = (row * gw) as usize;
            let src_end = src_start + gw as usize;
            let dst_start = ((ay + row) * self.width + ax) as usize;
            self.pixels[dst_start..dst_start + gw as usize]
                .copy_from_slice(&image.data[src_start..src_end]);
        }

        self.pen_x += gw + GLYPH_PADDING;
        self.row_height = self.row_height.max(gh);
        let row_end = (ay + gh).min(self.height);
        if !self.dirty {
            self.dirty = true;
            self.dirty_y_min = ay;
            self.dirty_y_max = row_end;
        } else {
            self.dirty_y_min = self.dirty_y_min.min(ay);
            self.dirty_y_max = self.dirty_y_max.max(row_end);
        }

        let w_f = self.width as f32;
        let h_f = self.height as f32;
        let entry = GlyphEntry {
            u0: ax as f32 / w_f,
            v0: ay as f32 / h_f,
            u1: (ax + gw) as f32 / w_f,
            v1: (ay + gh) as f32 / h_f,
            left: image.placement.left,
            top: image.placement.top,
            width: gw,
            height: gh,
        };
        self.entries.insert(key, entry);
        entry
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn set_metrics_supports_sub_1x_dpr_down_to_quarter() {
        let mut atlas_1x = GlyphAtlas::new(14.0, 1.25, 1.0);
        let mut atlas_half = GlyphAtlas::new(14.0, 1.25, 0.5);
        let mut atlas_quarter = GlyphAtlas::new(14.0, 1.25, 0.25);
        let atlas_below_min = GlyphAtlas::new(14.0, 1.25, 0.1);
        let atlas_invalid = GlyphAtlas::new(14.0, 1.25, f32::NAN);

        assert!((atlas_1x.font_size_px - 14.0).abs() < 0.01);
        assert!((atlas_half.font_size_px - 7.0).abs() < 0.01);
        assert!((atlas_quarter.font_size_px - 4.0).abs() < 0.01);
        assert!((atlas_below_min.font_size_px - atlas_quarter.font_size_px).abs() < 0.01);
        assert!((atlas_invalid.font_size_px - atlas_1x.font_size_px).abs() < 0.01);

        assert!(atlas_half.cell_width > 0.0 && atlas_half.cell_width < atlas_1x.cell_width);
        assert!(atlas_half.cell_height > 0.0 && atlas_half.cell_height < atlas_1x.cell_height);
        assert!(atlas_quarter.cell_width > 0.0 && atlas_quarter.cell_width < atlas_half.cell_width);
        assert!(atlas_quarter.cell_height > 0.0 && atlas_quarter.cell_height < atlas_half.cell_height);
        assert!(atlas_quarter.nerd_font_size_px <= atlas_quarter.font_size_px + 0.01);

        let g_half = atlas_half.get_or_rasterize('M');
        assert!(g_half.width > 0 && g_half.height > 0);
        let g_quarter = atlas_quarter.get_or_rasterize('M');
        assert!(g_quarter.width > 0 && g_quarter.height > 0);

        // Rescaling an existing atlas from 1.0 down to 0.5 updates cell metrics and rasterizes cleanly
        atlas_1x.set_metrics(14.0, 1.25, 0.5);
        assert_eq!(atlas_1x.cell_width, atlas_half.cell_width);
        assert_eq!(atlas_1x.cell_height, atlas_half.cell_height);
    }

    #[test]
    fn cached_font_refs_resolve_primary_and_nerd_glyphs_consistently() {
        let atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        assert_eq!(atlas.resolve_font("   "), FONT_PRIMARY);
        assert_eq!(atlas.resolve_font("A"), FONT_PRIMARY);
        assert_eq!(atlas.resolve_font("\u{f121}"), FONT_NERD_SYMBOLS);
        assert_ne!(
            atlas.font_ref(FONT_PRIMARY).charmap().map('A'),
            0
        );
        assert_ne!(
            atlas.font_ref(FONT_NERD_SYMBOLS).charmap().map('\u{f121}'),
            0
        );
    }

    #[test]
    fn set_metrics_reports_whether_metrics_changed() {
        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        assert!(!atlas.set_metrics(14.0, 1.25, 1.0));
        assert!(atlas.set_metrics(16.0, 1.25, 1.0));
        assert!(!atlas.set_metrics(16.0, 1.25, 1.0));
        assert!(atlas.set_metrics(16.0, 1.5, 1.0));
        assert!(atlas.set_metrics(16.0, 1.5, 2.0));
        assert!(!atlas.set_metrics(16.0, 1.5, 2.0));
    }

    #[test]
    fn dirty_row_bounds_track_partial_rasterization_and_reset_on_growth() {
        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        assert!(atlas.dirty);
        assert!(atlas.needs_full_upload);
        assert_eq!(atlas.dirty_y_min(), 0);
        assert_eq!(atlas.dirty_y_max(), atlas.height);

        atlas.clear_dirty();
        assert!(!atlas.dirty);
        assert!(!atlas.needs_full_upload);
        assert_eq!(atlas.dirty_y_min(), 0);
        assert_eq!(atlas.dirty_y_max(), 0);

        // Rasterizing an already-cached ASCII glyph leaves atlas clean.
        let cached = atlas.get_or_rasterize('A');
        assert!(cached.width > 0);
        assert!(!atlas.dirty);

        // Rasterizing a newly seen non-ASCII glyph dirties only its row band without full upload.
        let g1 = atlas.get_or_rasterize('\u{00E9}');
        assert!(g1.width > 0 && g1.height > 0);
        assert!(atlas.dirty);
        assert!(!atlas.needs_full_upload);
        let y0_first = (g1.v0 * atlas.height as f32).round() as u32;
        let y1_first = (g1.v1 * atlas.height as f32).round() as u32;
        assert_eq!(atlas.dirty_y_min(), y0_first);
        assert_eq!(atlas.dirty_y_max(), y1_first);
        assert!(atlas.dirty_y_max() < atlas.height);

        // Rasterizing a second newly seen glyph expands the dirty band cleanly.
        let g2 = atlas.get_or_rasterize('\u{00F1}');
        assert!(g2.width > 0 && g2.height > 0);
        assert!(!atlas.needs_full_upload);
        let y0_second = (g2.v0 * atlas.height as f32).round() as u32;
        let y1_second = (g2.v1 * atlas.height as f32).round() as u32;
        assert_eq!(atlas.dirty_y_min(), y0_first.min(y0_second));
        assert_eq!(atlas.dirty_y_max(), y1_first.max(y1_second));

        // Force atlas growth from 1024 -> 2048 at 110px font size -> must trigger full upload.
        let mut big = GlyphAtlas::new(110.0, 1.25, 1.0);
        big.clear_dirty();
        assert_eq!(big.width, 1024);
        for ch in '\u{00C0}'..='\u{0140}' {
            big.get_or_rasterize(ch);
        }
        assert_eq!(big.width, 2048);
        assert!(big.dirty);
        assert!(big.needs_full_upload);
        assert_eq!(big.dirty_y_min(), 0);
        assert_eq!(big.dirty_y_max(), 2048);
    }
}
