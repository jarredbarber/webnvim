use std::collections::{HashMap, HashSet};
use swash::scale::{image::Content, Render, ScaleContext, Source};
use swash::zeno::{Angle, Transform};
use swash::FontRef;

const PRIMARY_FONT_BYTES: &[u8] = include_bytes!("../assets/JetBrainsMono-Regular.ttf");

#[cfg(test)]
pub(crate) const TEST_NERD_FONT_BYTES: &[u8] =
    include_bytes!("../assets/SymbolsNerdFontMono-Regular.ttf");

pub const FONT_PRIMARY: u8 = 0;
pub const FONT_NERD_SYMBOLS: u8 = 1;
pub const FONT_FALLBACK: u8 = 2;

const INITIAL_ATLAS_SIZE: u32 = 1024;
const MAX_ATLAS_SIZE: u32 = 2048;
const MAX_ATLAS_PAGES: usize = 8;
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

#[inline]
fn is_emoji_sequence_char(ch: char) -> bool {
    matches!(
        ch,
        '\u{200D}' // ZWJ
        | '\u{20E3}' // Combining enclosing keycap
        | '\u{FE0E}' // Text variation selector
        | '\u{FE0F}' // Emoji variation selector
        | '\u{1F1E6}'..='\u{1F1FF}' // Regional indicators
        | '\u{1F3FB}'..='\u{1F3FF}' // Fitzpatrick skin tone modifiers
        | '\u{E0020}'..='\u{E007F}' // Tag characters (subdivision flags)
    ) || (ch as u32) >= 0x1F000
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct GlyphKey {
    pub font_id: u8,
    pub glyph_id: u32,
    pub bold: bool,
    pub italic: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct GlyphEntry {
    pub u0: f32,
    pub v0: f32,
    pub u1: f32,
    pub v1: f32,
    pub page: u16,
    pub left: i32,
    pub top: i32,
    pub width: u32,
    pub height: u32,
    pub is_color: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct FallbackLookupKey {
    text: Box<str>,
    span_cols: u8,
}

#[derive(Debug, Clone)]
pub struct FallbackSpec {
    pub text: Box<str>,
    pub span_cols: u8,
}

#[derive(Debug, Clone)]
pub struct PendingFallback {
    pub glyph_id: u32,
    pub text: Box<str>,
    pub span_cols: u8,
    pub bold: bool,
    pub italic: bool,
}

pub struct AtlasPage {
    pub pixels: Vec<u8>,
    pub dirty: bool,
    pub needs_full_upload: bool,
    pub dirty_y_min: u32,
    pub dirty_y_max: u32,
    pen_x: u32,
    pen_y: u32,
    row_height: u32,
    last_used_tick: u64,
}

impl AtlasPage {
    fn new(size: u32, tick: u64) -> Self {
        Self {
            pixels: vec![0_u8; (size * size * 4) as usize],
            dirty: true,
            needs_full_upload: true,
            dirty_y_min: 0,
            dirty_y_max: size,
            pen_x: GLYPH_PADDING,
            pen_y: GLYPH_PADDING,
            row_height: 0,
            last_used_tick: tick,
        }
    }

    fn reset(&mut self, size: u32, tick: u64) {
        self.pixels.clear();
        self.pixels.resize((size * size * 4) as usize, 0);
        self.pen_x = GLYPH_PADDING;
        self.pen_y = GLYPH_PADDING;
        self.row_height = 0;
        self.dirty = true;
        self.needs_full_upload = true;
        self.dirty_y_min = 0;
        self.dirty_y_max = size;
        self.last_used_tick = tick;
    }

    fn clear_dirty(&mut self) {
        self.dirty = false;
        self.needs_full_upload = false;
        self.dirty_y_min = u32::MAX;
        self.dirty_y_max = 0;
    }

    fn try_alloc(&mut self, width: u32, height: u32, gw: u32, gh: u32) -> Option<(u32, u32)> {
        let mut px = self.pen_x;
        let mut py = self.pen_y;
        let mut row_h = self.row_height;

        if px + gw + GLYPH_PADDING > width {
            px = GLYPH_PADDING;
            py += row_h + GLYPH_PADDING;
            row_h = 0;
        }
        if py + gh + GLYPH_PADDING > height {
            return None;
        }

        self.pen_x = px + gw + GLYPH_PADDING;
        self.pen_y = py;
        self.row_height = row_h.max(gh);
        Some((px, py))
    }

    fn mark_dirty_rows(&mut self, height: u32, ay: u32, gh: u32) {
        let row_end = (ay + gh).min(height);
        if !self.dirty {
            self.dirty = true;
            self.dirty_y_min = ay;
            self.dirty_y_max = row_end;
        } else {
            self.dirty_y_min = self.dirty_y_min.min(ay);
            self.dirty_y_max = self.dirty_y_max.max(row_end);
        }
    }

    #[inline]
    fn populated_height(&self, height: u32) -> u32 {
        if self.pen_x == GLYPH_PADDING && self.pen_y == GLYPH_PADDING && self.row_height == 0 {
            0
        } else {
            self.pen_y.saturating_add(self.row_height).min(height)
        }
    }
}

pub struct GlyphAtlas {
    pub font_size_px: f32,
    pub nerd_font_size_px: f32,
    pub line_height: f32,
    pub dpr: f32,
    pub cell_width: f32,
    pub cell_height: f32,
    pub baseline: f32,
    pub width: u32,
    pub height: u32,
    pub pages: Vec<AtlasPage>,
    pub dirty: bool,
    pub generation: u64,
    access_tick: u64,
    entries: HashMap<GlyphKey, GlyphEntry>,
    fallback_lookup: HashMap<FallbackLookupKey, u32>,
    fallback_specs: Vec<FallbackSpec>,
    pending_fallbacks: Vec<PendingFallback>,
    pending_fallback_set: HashSet<GlyphKey>,
    scale_context: ScaleContext,
    primary_font: Option<FontRef<'static>>,
    primary_face: Option<rustybuzz::Face<'static>>,
    nerd_font_bytes: Option<Box<[u8]>>,
    pub ascii_glyph_ids: [u16; 128],
}

impl GlyphAtlas {
    pub fn new(font_size_css: f32, line_height: f32, dpr: f32) -> Self {
        Self::from_font_bytes(PRIMARY_FONT_BYTES, &[], font_size_css, line_height, dpr)
    }

    fn from_font_bytes(
        primary_bytes: &'static [u8],
        nerd_bytes: &[u8],
        font_size_css: f32,
        line_height: f32,
        dpr: f32,
    ) -> Self {
        let primary_font = FontRef::from_index(primary_bytes, 0);
        let primary_face = rustybuzz::Face::from_slice(primary_bytes, 0);
        let nerd_font_bytes = (!nerd_bytes.is_empty()
            && FontRef::from_index(nerd_bytes, 0).is_some()
            && rustybuzz::Face::from_slice(nerd_bytes, 0).is_some())
        .then(|| nerd_bytes.to_vec().into_boxed_slice());

        let mut ascii_glyph_ids = [0_u16; 128];
        if let Some(font) = primary_font {
            for b in 0x20_u8..=0x7E_u8 {
                ascii_glyph_ids[b as usize] = font.charmap().map(b as char);
            }
        }

        let mut atlas = Self {
            font_size_px: 14.0,
            nerd_font_size_px: 9.0,
            line_height: 1.25,
            dpr: 1.0,
            cell_width: 9.0,
            cell_height: 18.0,
            baseline: 14.0,
            width: INITIAL_ATLAS_SIZE,
            height: INITIAL_ATLAS_SIZE,
            pages: vec![AtlasPage::new(INITIAL_ATLAS_SIZE, 1)],
            dirty: true,
            generation: 0,
            access_tick: 1,
            entries: HashMap::new(),
            fallback_lookup: HashMap::new(),
            fallback_specs: Vec::new(),
            pending_fallbacks: Vec::new(),
            pending_fallback_set: HashSet::new(),
            scale_context: ScaleContext::new(),
            primary_font,
            primary_face,
            nerd_font_bytes,
            ascii_glyph_ids,
        };
        atlas.set_metrics(font_size_css, line_height, dpr);
        atlas
    }

    #[inline]
    fn nerd_font_ref(&self) -> Option<FontRef<'_>> {
        self.nerd_font_bytes
            .as_deref()
            .and_then(|bytes| FontRef::from_index(bytes, 0))
    }

    fn recompute_nerd_font_size_px(&mut self) {
        self.nerd_font_size_px = if let Some(nerd_font) = self.nerd_font_ref() {
            let nerd_gid = nerd_font.charmap().map('\u{f121}');
            let nerd_adv = nerd_font
                .glyph_metrics(&[])
                .scale(self.font_size_px)
                .advance_width(nerd_gid);
            if nerd_adv > self.cell_width && nerd_adv > 0.0 {
                (self.font_size_px * (self.cell_width / nerd_adv)).max(1.0)
            } else {
                self.font_size_px
            }
        } else {
            self.font_size_px
        };
    }

    /// Loads the Nerd Font Mono TTF bytes into the atlas after construction.
    /// Returns `true` if previously seen fallback glyphs now resolve to `FONT_NERD_SYMBOLS`.
    pub fn load_nerd_font(&mut self, bytes: &[u8]) -> bool {
        if self.nerd_font_bytes.is_some() || bytes.is_empty() {
            return false;
        }
        if FontRef::from_index(bytes, 0).is_none() || rustybuzz::Face::from_slice(bytes, 0).is_none()
        {
            return false;
        }
        self.nerd_font_bytes = Some(bytes.to_vec().into_boxed_slice());
        self.recompute_nerd_font_size_px();

        let Some(nerd_font) = FontRef::from_index(bytes, 0) else {
            return false;
        };
        let charmap = nerd_font.charmap();
        let resolves_to_nerd = |text: &str| {
            let mut chars = text.chars().filter(|c| *c != ' ' && *c != '\0');
            let Some(first) = chars.next() else {
                return false;
            };
            if chars.next().is_some() {
                return false;
            }
            charmap.map(first) != 0
        };

        let needs_rerender = self
            .fallback_specs
            .iter()
            .any(|spec| resolves_to_nerd(&spec.text));
        if needs_rerender {
            let removed_keys: Vec<GlyphKey> = self
                .pending_fallbacks
                .iter()
                .filter(|p| resolves_to_nerd(&p.text))
                .map(|p| GlyphKey {
                    font_id: FONT_FALLBACK,
                    glyph_id: p.glyph_id,
                    bold: p.bold,
                    italic: p.italic,
                })
                .collect();
            for key in removed_keys {
                self.pending_fallback_set.remove(&key);
            }
            self.pending_fallbacks
                .retain(|p| !resolves_to_nerd(&p.text));
            self.generation = self.generation.wrapping_add(1);
        }
        needs_rerender
    }

    pub fn has_nerd_font(&self) -> bool {
        self.nerd_font_bytes.is_some()
    }

    #[inline]
    pub fn font_ref(&self, font_id: u8) -> Option<FontRef<'_>> {
        match font_id {
            FONT_NERD_SYMBOLS => self.nerd_font_ref(),
            _ => self.primary_font,
        }
    }

    #[inline]
    pub fn face(&self, font_id: u8) -> Option<rustybuzz::Face<'_>> {
        match font_id {
            FONT_NERD_SYMBOLS => self
                .nerd_font_bytes
                .as_deref()
                .and_then(|bytes| rustybuzz::Face::from_slice(bytes, 0)),
            _ => self.primary_face.clone(),
        }
    }

    #[inline]
    pub fn font_scale_px(&self, font_id: u8) -> f32 {
        match font_id {
            FONT_NERD_SYMBOLS => self.nerd_font_size_px,
            _ => self.font_size_px,
        }
    }

    #[inline]
    pub fn page_count(&self) -> usize {
        self.pages.len()
    }

    #[inline]
    pub fn page_dirty(&self, page: usize) -> bool {
        self.pages.get(page).is_some_and(|p| p.dirty)
    }

    #[inline]
    pub fn page_needs_full_upload(&self, page: usize) -> bool {
        self.pages.get(page).is_some_and(|p| p.needs_full_upload)
    }

    #[inline]
    pub fn page_dirty_y_min(&self, page: usize) -> u32 {
        let Some(p) = self.pages.get(page) else {
            return 0;
        };
        if p.dirty {
            p.dirty_y_min.min(self.height)
        } else {
            0
        }
    }

    #[inline]
    pub fn page_dirty_y_max(&self, page: usize) -> u32 {
        let Some(p) = self.pages.get(page) else {
            return 0;
        };
        if p.dirty {
            p.dirty_y_max.min(self.height)
        } else {
            0
        }
    }

    #[inline]
    pub fn page_populated_height(&self, page: usize) -> u32 {
        self.pages
            .get(page)
            .map_or(0, |p| p.populated_height(self.height))
    }

    #[inline]
    pub fn page_ptr(&self, page: usize) -> *const u8 {
        self.pages
            .get(page)
            .map_or(std::ptr::null(), |p| p.pixels.as_ptr())
    }

    #[inline]
    pub fn page_len(&self, page: usize) -> usize {
        self.pages.get(page).map_or(0, |p| p.pixels.len())
    }

    /// Resolves which font slot should render `text`:
    /// - `FONT_PRIMARY` for bundled JetBrainsMono coverage
    /// - `FONT_NERD_SYMBOLS` for bundled SymbolsNerdFontMono coverage
    /// - `FONT_FALLBACK` for CJK, color emoji, combining clusters with missing/complex marks, and unmapped codepoints
    #[inline]
    pub fn resolve_font(&self, text: &str) -> u8 {
        let bytes = text.as_bytes();
        if bytes.len() == 1 {
            let b = bytes[0];
            if b < 128 {
                if b == b' ' || b == 0 || self.ascii_glyph_ids[b as usize] != 0 {
                    return FONT_PRIMARY;
                }
                return if self
                    .nerd_font_ref()
                    .is_some_and(|f| f.charmap().map(b as char) != 0)
                {
                    FONT_NERD_SYMBOLS
                } else {
                    FONT_FALLBACK
                };
            }
        }
        self.resolve_font_non_ascii(text)
    }

    #[inline(never)]
    fn resolve_font_non_ascii(&self, text: &str) -> u8 {
        let mut chars = text.chars().filter(|c| *c != ' ' && *c != '\0');
        let Some(first) = chars.next() else {
            return FONT_PRIMARY;
        };

        if let Some(second) = chars.next() {
            // Multi-codepoint cluster: check emoji triggers and verify every codepoint exists in primary font.
            if is_emoji_sequence_char(first) || is_emoji_sequence_char(second) {
                return FONT_FALLBACK;
            }
            if !self.primary_has_char(first) || !self.primary_has_char(second) {
                return FONT_FALLBACK;
            }
            for ch in chars {
                if is_emoji_sequence_char(ch) || !self.primary_has_char(ch) {
                    return FONT_FALLBACK;
                }
            }
            return FONT_PRIMARY;
        }

        if self.primary_has_char(first) {
            FONT_PRIMARY
        } else if self
            .nerd_font_ref()
            .is_some_and(|f| f.charmap().map(first) != 0)
        {
            FONT_NERD_SYMBOLS
        } else {
            FONT_FALLBACK
        }
    }

    #[inline]
    fn primary_has_char(&self, ch: char) -> bool {
        if (ch as u32) < 128 {
            self.ascii_glyph_ids[ch as usize] != 0
        } else {
            self.primary_font.is_some_and(|f| f.charmap().map(ch) != 0)
        }
    }

    /// Maps a single character to `(font_id, glyph_id)` using the bundled fallback chain.
    #[cfg(test)]
    pub fn resolve_char_glyph(&self, ch: char) -> (u8, u16) {
        let primary_gid = self.primary_font.map_or(0, |f| f.charmap().map(ch));
        if primary_gid != 0 {
            return (FONT_PRIMARY, primary_gid);
        }
        let nerd_gid = self.nerd_font_ref().map_or(0, |f| f.charmap().map(ch));
        if nerd_gid != 0 {
            return (FONT_NERD_SYMBOLS, nerd_gid);
        }
        (FONT_FALLBACK, 0)
    }

    /// Returns the unligatured glyph ID for a single character in its resolved font.
    #[cfg(test)]
    pub fn shape_char_glyph_id(&self, ch: char) -> u32 {
        self.resolve_char_glyph(ch).1 as u32
    }

    pub fn intern_fallback(&mut self, text: &str, span_cols: u8) -> u32 {
        let clamped_span = span_cols.clamp(1, 2);
        if let Some(&id) = self.fallback_lookup.get(&FallbackLookupKey {
            text: text.into(),
            span_cols: clamped_span,
        }) {
            return id;
        }
        let id = (self.fallback_specs.len() as u32).saturating_add(1);
        let boxed: Box<str> = text.into();
        self.fallback_specs.push(FallbackSpec {
            text: boxed.clone(),
            span_cols: clamped_span,
        });
        self.fallback_lookup.insert(
            FallbackLookupKey {
                text: boxed,
                span_cols: clamped_span,
            },
            id,
        );
        id
    }

    pub fn fallback_span_cols(&self, glyph_id: u32) -> Option<u8> {
        let idx = glyph_id.checked_sub(1)? as usize;
        self.fallback_specs.get(idx).map(|s| s.span_cols)
    }

    pub fn pending_fallback_count(&self) -> usize {
        self.pending_fallbacks.len()
    }

    pub fn pending_fallback(&self, idx: usize) -> Option<&PendingFallback> {
        self.pending_fallbacks.get(idx)
    }

    pub fn set_metrics(&mut self, font_size_css: f32, line_height: f32, dpr: f32) -> bool {
        let clamped_dpr = clamp_dpr(dpr);
        let px = (font_size_css.max(6.0) * clamped_dpr).round().max(2.0);
        let lh = line_height.clamp(0.8, 3.0);
        if (self.font_size_px - px).abs() < 0.01
            && (self.line_height - lh).abs() < 0.001
            && (self.dpr - clamped_dpr).abs() < 0.001
            && !self.entries.is_empty()
        {
            return false;
        }
        self.font_size_px = px;
        self.line_height = lh;
        self.dpr = clamped_dpr;

        let (raw_line_height, advance, ascent) = if let Some(font) = self.primary_font {
            let metrics = font.metrics(&[]).scale(px);
            let m_gid = font.charmap().map('M');
            let advance = font.glyph_metrics(&[]).scale(px).advance_width(m_gid);
            let raw_lh = (metrics.ascent + metrics.descent + metrics.leading).max(px);
            (raw_lh, advance, metrics.ascent)
        } else {
            (px, px * 0.6, px * 0.8)
        };

        self.cell_width = advance.max(px * 0.5).ceil();
        self.cell_height = (raw_line_height * lh).ceil();
        let extra = (self.cell_height - raw_line_height).max(0.0);
        self.baseline = (ascent + extra * 0.5).round();

        // Fit Nerd Font Mono fallback icons inside a single cell width so 1em icons do not
        // overflow into adjacent monospace cells.
        self.recompute_nerd_font_size_px();

        self.reset_atlas(INITIAL_ATLAS_SIZE);
        if let Some(font) = self.primary_font {
            for code in 33_u8..=126_u8 {
                let gid = font.charmap().map(code as char);
                if gid != 0 {
                    self.get_or_rasterize_glyph(GlyphKey {
                        font_id: FONT_PRIMARY,
                        glyph_id: gid as u32,
                        bold: false,
                        italic: false,
                    });
                }
            }
        }
        true
    }

    pub fn clear_dirty(&mut self) {
        self.dirty = false;
        for page in &mut self.pages {
            page.clear_dirty();
        }
    }

    fn reset_atlas(&mut self, size: u32) {
        self.width = size;
        self.height = size;
        self.pages.clear();
        self.access_tick = self.access_tick.wrapping_add(1);
        self.pages.push(AtlasPage::new(size, self.access_tick));
        self.entries.clear();
        self.pending_fallbacks.clear();
        self.pending_fallback_set.clear();
        self.dirty = true;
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
            glyph_id: glyph_id as u32,
            bold: false,
            italic: false,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn upload_fallback_glyph(
        &mut self,
        glyph_id: u32,
        bold: bool,
        italic: bool,
        width: u32,
        height: u32,
        left: i32,
        top: i32,
        is_color: bool,
        rgba: &[u8],
    ) -> GlyphEntry {
        let key = GlyphKey {
            font_id: FONT_FALLBACK,
            glyph_id,
            bold,
            italic,
        };
        if self.pending_fallback_set.remove(&key) {
            self.pending_fallbacks.retain(|p| {
                !(p.glyph_id == glyph_id && p.bold == bold && p.italic == italic)
            });
        }

        let has_nonzero_alpha = width > 0
            && height > 0
            && rgba.len() >= (width as usize).saturating_mul(height as usize).saturating_mul(4)
            && rgba
                .as_chunks::<4>()
                .0
                .iter()
                .take((width as usize) * (height as usize))
                .any(|px| px[3] > 0);

        if has_nonzero_alpha {
            self.pack_rgba_glyph(key, width, height, left, top, is_color, rgba)
        } else {
            let span_cols = self.fallback_span_cols(glyph_id).unwrap_or(1);
            let (tw, th, tleft, ttop, tofu_rgba) = self.build_tofu_box(span_cols);
            self.pack_rgba_glyph(key, tw, th, tleft, ttop, false, &tofu_rgba)
        }
    }

    fn build_tofu_box(&self, span_cols: u8) -> (u32, u32, i32, i32, Vec<u8>) {
        let avail_w = (self.cell_width * span_cols as f32).round();
        let w = (avail_w - 2.0).clamp(4.0, (MAX_ATLAS_SIZE - 4) as f32) as u32;
        let h = (self.baseline * 0.85).round().clamp(6.0, (MAX_ATLAS_SIZE - 4) as f32) as u32;
        let left = ((avail_w - w as f32) * 0.5).round() as i32;
        let top = h as i32;
        let thickness = (self.font_size_px / 12.0).round().clamp(1.0, 3.0) as u32;

        let mut buf = vec![0_u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let is_border = x < thickness
                    || x >= w.saturating_sub(thickness)
                    || y < thickness
                    || y >= h.saturating_sub(thickness);
                // Subtle inner X so the replacement box is clearly visible at any size
                let diag1 = x.abs_diff(y * w / h.max(1)) <= thickness.saturating_sub(1);
                let diag2 = (w.saturating_sub(1).saturating_sub(x)).abs_diff(y * w / h.max(1))
                    <= thickness.saturating_sub(1);
                let inside = x >= thickness * 2
                    && x < w.saturating_sub(thickness * 2)
                    && y >= thickness * 2
                    && y < h.saturating_sub(thickness * 2);
                let alpha = if is_border {
                    255
                } else if inside && (diag1 || diag2) {
                    180
                } else {
                    0
                };
                if alpha > 0 {
                    let idx = ((y * w + x) * 4) as usize;
                    buf[idx] = 255;
                    buf[idx + 1] = 255;
                    buf[idx + 2] = 255;
                    buf[idx + 3] = alpha;
                }
            }
        }
        (w, h, left, top, buf)
    }

    #[inline]
    pub fn get_or_rasterize_glyph(&mut self, key: GlyphKey) -> GlyphEntry {
        if let Some(&entry) = self.entries.get(&key) {
            if self.pages.len() >= MAX_ATLAS_PAGES {
                if let Some(page) = self.pages.get_mut(entry.page as usize) {
                    self.access_tick = self.access_tick.wrapping_add(1);
                    page.last_used_tick = self.access_tick;
                }
            }
            return entry;
        }
        self.get_or_rasterize_glyph_miss(key)
    }

    #[cold]
    #[inline(never)]
    fn get_or_rasterize_glyph_miss(&mut self, key: GlyphKey) -> GlyphEntry {

        if key.font_id == FONT_FALLBACK {
            if let Some(idx) = key.glyph_id.checked_sub(1) {
                if let Some(spec) = self.fallback_specs.get(idx as usize) {
                    if self.pending_fallback_set.insert(key) {
                        self.pending_fallbacks.push(PendingFallback {
                            glyph_id: key.glyph_id,
                            text: spec.text.clone(),
                            span_cols: spec.span_cols,
                            bold: key.bold,
                            italic: key.italic,
                        });
                    }
                }
            }
            return GlyphEntry::default();
        }

        if key.glyph_id == 0 {
            let empty = GlyphEntry::default();
            self.entries.insert(key, empty);
            return empty;
        }

        let font = match key.font_id {
            FONT_NERD_SYMBOLS => self
                .nerd_font_bytes
                .as_deref()
                .and_then(|bytes| FontRef::from_index(bytes, 0)),
            _ => self.primary_font,
        };
        let Some(font) = font else {
            let empty = GlyphEntry::default();
            self.entries.insert(key, empty);
            return empty;
        };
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

        let gid = u16::try_from(key.glyph_id).unwrap_or(0);
        let Some(image) = render.render(&mut scaler, gid) else {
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

        let mut rgba = vec![255_u8; (gw * gh * 4) as usize];
        for (dst, &alpha) in rgba.as_chunks_mut::<4>().0.iter_mut().zip(image.data.iter()) {
            dst[3] = alpha;
        }

        self.pack_rgba_glyph(
            key,
            gw,
            gh,
            image.placement.left,
            image.placement.top,
            false,
            &rgba,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn pack_rgba_glyph(
        &mut self,
        key: GlyphKey,
        gw: u32,
        gh: u32,
        left: i32,
        top: i32,
        is_color: bool,
        rgba: &[u8],
    ) -> GlyphEntry {
        let needed_bytes = (gw as usize)
            .saturating_mul(gh as usize)
            .saturating_mul(4);
        if gw == 0
            || gh == 0
            || gw + GLYPH_PADDING * 2 > MAX_ATLAS_SIZE
            || gh + GLYPH_PADDING * 2 > MAX_ATLAS_SIZE
            || rgba.len() < needed_bytes
        {
            let empty = GlyphEntry::default();
            self.entries.insert(key, empty);
            return empty;
        }

        self.access_tick = self.access_tick.wrapping_add(1);
        let tick = self.access_tick;

        // 1. Try existing pages (preferring active/last page first).
        let mut placement: Option<(usize, u32, u32)> = None;
        for page_idx in (0..self.pages.len()).rev() {
            if let Some((ax, ay)) = self.pages[page_idx].try_alloc(self.width, self.height, gw, gh)
            {
                placement = Some((page_idx, ax, ay));
                break;
            }
        }

        // 2. Grow single 1024 page to 2048 if possible, else append a new page, else evict LRU page.
        if placement.is_none() {
            if self.pages.len() == 1 && self.width < MAX_ATLAS_SIZE {
                let next_size = (self.width * 2).min(MAX_ATLAS_SIZE);
                self.reset_atlas(next_size);
                placement = self.pages[0]
                    .try_alloc(self.width, self.height, gw, gh)
                    .map(|(ax, ay)| (0, ax, ay));
            } else if self.pages.len() < MAX_ATLAS_PAGES {
                let mut new_page = AtlasPage::new(self.width, tick);
                let alloc = new_page.try_alloc(self.width, self.height, gw, gh);
                let new_idx = self.pages.len();
                self.pages.push(new_page);
                placement = alloc.map(|(ax, ay)| (new_idx, ax, ay));
            } else {
                // Evict least-recently-used page (keeping page 0 if possible when pages > 1)
                let victim = self
                    .pages
                    .iter()
                    .enumerate()
                    .skip(1)
                    .min_by_key(|(_, p)| p.last_used_tick)
                    .map_or(0, |(idx, _)| idx);
                self.pages[victim].reset(self.width, tick);
                self.entries.retain(|_, e| e.page as usize != victim);
                self.generation = self.generation.wrapping_add(1);
                placement = self.pages[victim]
                    .try_alloc(self.width, self.height, gw, gh)
                    .map(|(ax, ay)| (victim, ax, ay));
            }
        }

        let Some((page_idx, ax, ay)) = placement else {
            let empty = GlyphEntry::default();
            self.entries.insert(key, empty);
            return empty;
        };

        let atlas_w = self.width;
        let atlas_h = self.height;
        {
            let page = &mut self.pages[page_idx];
            page.last_used_tick = tick;
            let row_bytes = (gw * 4) as usize;
            let stride_bytes = (atlas_w * 4) as usize;
            for row in 0..gh {
                let src_start = (row as usize) * row_bytes;
                let src_end = src_start + row_bytes;
                let dst_start = ((ay + row) as usize) * stride_bytes + (ax as usize) * 4;
                let dst_slice = &mut page.pixels[dst_start..dst_start + row_bytes];
                let src_slice = &rgba[src_start..src_end];
                if is_color {
                    dst_slice.copy_from_slice(src_slice);
                } else {
                    for (dst_px, src_px) in dst_slice
                        .as_chunks_mut::<4>()
                        .0
                        .iter_mut()
                        .zip(src_slice.as_chunks::<4>().0.iter())
                    {
                        dst_px[0] = 255;
                        dst_px[1] = 255;
                        dst_px[2] = 255;
                        dst_px[3] = src_px[3];
                    }
                }
            }
            page.mark_dirty_rows(atlas_h, ay, gh);
        }
        self.dirty = true;

        let w_f = atlas_w as f32;
        let h_f = atlas_h as f32;
        let entry = GlyphEntry {
            u0: ax as f32 / w_f,
            v0: ay as f32 / h_f,
            u1: (ax + gw) as f32 / w_f,
            v1: (ay + gh) as f32 / h_f,
            page: page_idx as u16,
            left,
            top,
            width: gw,
            height: gh,
            is_color,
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
        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        assert_eq!(atlas.resolve_font("   "), FONT_PRIMARY);
        assert_eq!(atlas.resolve_font("A"), FONT_PRIMARY);
        assert_eq!(atlas.resolve_font("\u{f121}"), FONT_FALLBACK);
        assert!(!atlas.load_nerd_font(TEST_NERD_FONT_BYTES));
        assert_eq!(atlas.resolve_font("\u{f121}"), FONT_NERD_SYMBOLS);
        assert_ne!(
            atlas.font_ref(FONT_PRIMARY).unwrap().charmap().map('A'),
            0
        );
        assert_ne!(
            atlas
                .font_ref(FONT_NERD_SYMBOLS)
                .unwrap()
                .charmap()
                .map('\u{f121}'),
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
        assert!(atlas.page_needs_full_upload(0));
        assert_eq!(atlas.page_dirty_y_min(0), 0);
        assert_eq!(atlas.page_dirty_y_max(0), atlas.height);

        atlas.clear_dirty();
        assert!(!atlas.dirty);
        assert!(!atlas.page_needs_full_upload(0));
        assert_eq!(atlas.page_dirty_y_min(0), 0);
        assert_eq!(atlas.page_dirty_y_max(0), 0);

        // Rasterizing an already-cached ASCII glyph leaves atlas clean.
        let cached = atlas.get_or_rasterize('A');
        assert!(cached.width > 0);
        assert!(!atlas.dirty);

        // Rasterizing a newly seen non-ASCII glyph dirties only its row band without full upload.
        let g1 = atlas.get_or_rasterize('\u{00E9}');
        assert!(g1.width > 0 && g1.height > 0);
        assert!(atlas.dirty);
        assert!(!atlas.page_needs_full_upload(0));
        let y0_first = (g1.v0 * atlas.height as f32).round() as u32;
        let y1_first = (g1.v1 * atlas.height as f32).round() as u32;
        assert_eq!(atlas.page_dirty_y_min(0), y0_first);
        assert_eq!(atlas.page_dirty_y_max(0), y1_first);
        assert!(atlas.page_dirty_y_max(0) < atlas.height);

        // Rasterizing a second newly seen glyph expands the dirty band cleanly.
        let g2 = atlas.get_or_rasterize('\u{00F1}');
        assert!(g2.width > 0 && g2.height > 0);
        assert!(!atlas.page_needs_full_upload(0));
        let y0_second = (g2.v0 * atlas.height as f32).round() as u32;
        let y1_second = (g2.v1 * atlas.height as f32).round() as u32;
        assert_eq!(atlas.page_dirty_y_min(0), y0_first.min(y0_second));
        assert_eq!(atlas.page_dirty_y_max(0), y1_first.max(y1_second));

        // Force atlas growth from 1024 -> 2048 at 110px font size -> must trigger full upload.
        let mut big = GlyphAtlas::new(110.0, 1.25, 1.0);
        big.clear_dirty();
        assert_eq!(big.width, 1024);
        for ch in '\u{00C0}'..='\u{0140}' {
            big.get_or_rasterize(ch);
        }
        assert_eq!(big.width, 2048);
        assert!(big.dirty);
        assert!(big.page_needs_full_upload(0));
        assert_eq!(big.page_dirty_y_min(0), 0);
        assert_eq!(big.page_dirty_y_max(0), 2048);
    }

    #[test]
    fn resolve_font_routes_cjk_emoji_combining_and_unmapped_to_fallback() {
        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        assert!(!atlas.load_nerd_font(TEST_NERD_FONT_BYTES));
        assert_eq!(atlas.resolve_font("A"), FONT_PRIMARY);
        assert_eq!(atlas.resolve_font("\u{f121}"), FONT_NERD_SYMBOLS);

        // CJK ideographs, kana, hangul -> browser fallback
        assert_eq!(atlas.resolve_font("漢"), FONT_FALLBACK);
        assert_eq!(atlas.resolve_font("あ"), FONT_FALLBACK);
        assert_eq!(atlas.resolve_font("한"), FONT_FALLBACK);

        // Emoji & multi-codepoint sequences -> browser fallback
        assert_eq!(atlas.resolve_font("🚀"), FONT_FALLBACK);
        assert_eq!(atlas.resolve_font("👋🏽"), FONT_FALLBACK);
        assert_eq!(atlas.resolve_font("👨\u{200d}👩\u{200d}👧\u{200d}👦"), FONT_FALLBACK);
        assert_eq!(atlas.resolve_font("🏳\u{fe0f}\u{200d}🌈"), FONT_FALLBACK);
        assert_eq!(atlas.resolve_font("❤\u{fe0f}"), FONT_FALLBACK);

        // Combining cluster where base is in primary font but mark is missing -> browser fallback
        assert_eq!(atlas.resolve_font("x\u{20DD}"), FONT_FALLBACK);

        // Unassigned PUA / non-character outside bundled fonts -> browser fallback
        assert_eq!(atlas.resolve_font("\u{10FFFD}"), FONT_FALLBACK);
    }

    #[test]
    fn multi_page_atlas_expands_pages_and_evicts_lru_without_losing_active_glyphs() {
        // At 220px font size, inserting enough distinct 160x160 fallback glyphs must
        // allocate multiple pages (>1) without wiping page 0, and exceeding MAX_ATLAS_PAGES
        // must evict LRU safely.
        let mut atlas = GlyphAtlas::new(220.0, 1.25, 1.0);
        let rgba_block = vec![255_u8; 160 * 160 * 4];

        let mut entries = Vec::new();
        for i in 0_u32..300 {
            let ch = char::from_u32(0x4E00 + i).expect("valid CJK codepoint");
            let text = ch.to_string();
            let id = atlas.intern_fallback(&text, 2);
            let entry = atlas.upload_fallback_glyph(
                id,
                false,
                false,
                160,
                160,
                0,
                140,
                false,
                &rgba_block,
            );
            assert!(entry.width == 160 && entry.height == 160);
            entries.push((id, entry));
        }

        assert!(
            atlas.page_count() >= 2,
            "expected multi-page allocation, got {} pages",
            atlas.page_count()
        );
        // Page 0's first uploaded fallback glyph must still be valid (not reset)
        let first = atlas.get_or_rasterize_glyph(GlyphKey {
            font_id: FONT_FALLBACK,
            glyph_id: entries[0].0,
            bold: false,
            italic: false,
        });
        assert_eq!(first.page, 0);
        assert_eq!(first.width, 160);

        // Push past MAX_ATLAS_PAGES (8 * 144 = 1152 glyphs at 160x160) -> bounded pages + LRU eviction
        for i in 300_u32..1400 {
            let ch = char::from_u32(0x4E00 + i).expect("valid CJK codepoint");
            let text = ch.to_string();
            let id = atlas.intern_fallback(&text, 2);
            let entry = atlas.upload_fallback_glyph(
                id,
                false,
                false,
                160,
                160,
                0,
                140,
                false,
                &rgba_block,
            );
            assert_eq!(entry.width, 160);
        }
        assert!(atlas.page_count() <= MAX_ATLAS_PAGES);
        assert!(atlas.generation > 1);
    }

    #[test]
    fn upload_fallback_glyph_handles_color_monochrome_and_empty_tofu() {
        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);

        // 1. Color emoji keeps full RGBA and is_color = true
        let color_id = atlas.intern_fallback("🚀", 2);
        let color_rgba = [
            255, 64, 32, 255, 32, 200, 128, 255, 16, 64, 255, 255, 255, 220, 0, 200,
        ];
        let color_entry =
            atlas.upload_fallback_glyph(color_id, false, false, 2, 2, 1, 12, true, &color_rgba);
        assert!(color_entry.is_color);
        assert_eq!(color_entry.width, 2);
        assert_eq!(color_entry.height, 2);

        // 2. Monochrome fallback normalizes RGB to white and is_color = false
        let mono_id = atlas.intern_fallback("漢", 2);
        let mono_rgba = [128, 128, 128, 200, 200, 200, 200, 255];
        let mono_entry =
            atlas.upload_fallback_glyph(mono_id, false, false, 2, 1, 0, 12, false, &mono_rgba);
        assert!(!mono_entry.is_color);
        assert_eq!(mono_entry.width, 2);

        // 3. Empty 0x0 upload (unsupported codepoint) generates a visible non-empty tofu box
        let tofu_id = atlas.intern_fallback("\u{10FFFD}", 1);
        let tofu_entry =
            atlas.upload_fallback_glyph(tofu_id, false, false, 0, 0, 0, 0, false, &[]);
        assert!(!tofu_entry.is_color);
        assert!(tofu_entry.width > 0 && tofu_entry.height > 0);
    }

    #[test]
    fn load_nerd_font_ignores_invalid_bytes_and_signals_rerender_for_seen_nerd_glyphs() {
        let mut atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        assert!(!atlas.load_nerd_font(b""));
        assert!(!atlas.load_nerd_font(b"not-a-font"));
        assert!(!atlas.has_nerd_font());

        let id = atlas.intern_fallback("\u{f121}", 1);
        atlas.pending_fallbacks.push(PendingFallback {
            glyph_id: id,
            text: "\u{f121}".into(),
            span_cols: 1,
            bold: false,
            italic: false,
        });
        assert_eq!(atlas.pending_fallback_count(), 1);
        assert!(atlas.load_nerd_font(TEST_NERD_FONT_BYTES));
        assert!(atlas.has_nerd_font());
        assert_eq!(atlas.pending_fallback_count(), 0);
        assert_eq!(atlas.resolve_font("\u{f121}"), FONT_NERD_SYMBOLS);
        assert!(!atlas.load_nerd_font(TEST_NERD_FONT_BYTES));
    }

    #[test]
    fn unparseable_font_bytes_degrade_gracefully_without_panicking() {
        let mut atlas = GlyphAtlas::from_font_bytes(b"not-a-font", b"", 14.0, 1.25, 1.0);
        assert!(atlas.font_ref(FONT_PRIMARY).is_none());
        assert!(atlas.font_ref(FONT_NERD_SYMBOLS).is_none());
        assert!(atlas.face(FONT_PRIMARY).is_none());
        assert!(atlas.face(FONT_NERD_SYMBOLS).is_none());
        assert!(atlas.cell_width > 0.0);
        assert!(atlas.cell_height > 0.0);
        assert_eq!(atlas.resolve_font("A"), FONT_FALLBACK);
        assert_eq!(atlas.resolve_font("\u{f121}"), FONT_FALLBACK);
        let entry = atlas.get_or_rasterize_glyph(GlyphKey {
            font_id: FONT_PRIMARY,
            glyph_id: 42,
            bold: false,
            italic: false,
        });
        assert_eq!(entry.width, 0);
        assert_eq!(entry.height, 0);
    }

    fn ink(atlas: &mut GlyphAtlas, ch: char, bold: bool, italic: bool) -> u32 {
        let (font_id, glyph_id) = atlas.resolve_char_glyph(ch);
        let e = atlas.get_or_rasterize_glyph(GlyphKey {
            font_id,
            glyph_id: glyph_id as u32,
            bold,
            italic,
        });
        let x0 = (e.u0 * atlas.width as f32).round() as u32;
        let y0 = (e.v0 * atlas.height as f32).round() as u32;
        let (width, pixels) = (atlas.width, &atlas.pages[e.page as usize].pixels);
        (y0..y0 + e.height)
            .flat_map(|y| (x0..x0 + e.width).map(move |x| (y * width + x) * 4 + 3))
            .map(|i| pixels[i as usize] as u32)
            .sum()
    }

    // swash 0.1 shrank the contours of glyphs such as `i` when it made them bold (#327).
    #[test]
    fn test_bold_glyphs_keep_all_their_ink() {
        for dpr in [1.0, 1.5, 2.0] {
            let mut atlas = GlyphAtlas::new(14.0, 1.25, dpr);
            for ch in ['i', 'l', 'j', '!', ':'] {
                let regular = ink(&mut atlas, ch, false, false);
                for italic in [false, true] {
                    let bold = ink(&mut atlas, ch, true, italic);
                    assert!(bold >= regular, "dpr {dpr} {ch:?} italic={italic}: {bold} < {regular}");
                }
            }
            for ch in '!'..='~' {
                for italic in [false, true] {
                    let plain = ink(&mut atlas, ch, false, italic);
                    let bold = ink(&mut atlas, ch, true, italic);
                    assert!(bold > plain, "dpr {dpr} {ch:?} italic={italic}: {bold} <= {plain}");
                }
            }
        }
    }

    #[test]
    fn page_populated_height_tracks_placed_rows_and_empty_pages() {
        let mut page = AtlasPage::new(128, 1);
        assert_eq!(page.populated_height(128), 0);

        let (_ax, ay) = page.try_alloc(128, 128, 20, 16).expect("first glyph");
        assert_eq!(page.populated_height(128), ay + 16);

        // Same row, shorter glyph keeps max row height.
        page.try_alloc(128, 128, 20, 10).expect("second glyph");
        assert_eq!(page.populated_height(128), ay + 16);

        // Wrap to next row advances populated height.
        let (_bx, by) = page.try_alloc(128, 128, 110, 12).expect("wrapped glyph");
        assert!(by > ay);
        assert_eq!(page.populated_height(128), by + 12);

        // Reset clears populated height back to 0.
        page.reset(128, 2);
        assert_eq!(page.populated_height(128), 0);

        let atlas = GlyphAtlas::new(14.0, 1.25, 1.0);
        let populated = atlas.page_populated_height(0);
        assert!(populated > 0 && populated < atlas.height);
        assert_eq!(atlas.page_populated_height(99), 0);

        let empty_atlas = GlyphAtlas::from_font_bytes(b"not-a-font", b"", 14.0, 1.25, 1.0);
        assert_eq!(empty_atlas.page_populated_height(0), 0);
    }
}
