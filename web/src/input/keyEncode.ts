export interface KeyEventLike {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
}

export interface StickyModifiers {
  ctrl: boolean;
  alt: boolean;
}

const SPECIAL_KEYS: Record<string, string> = {
  Enter: 'CR',
  Escape: 'Esc',
  Backspace: 'BS',
  Tab: 'Tab',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Delete: 'Del',
  Insert: 'Insert',
  F1: 'F1',
  F2: 'F2',
  F3: 'F3',
  F4: 'F4',
  F5: 'F5',
  F6: 'F6',
  F7: 'F7',
  F8: 'F8',
  F9: 'F9',
  F10: 'F10',
  F11: 'F11',
  F12: 'F12',
};

const MODIFIER_ONLY_KEYS = new Set([
  'Shift',
  'Control',
  'Alt',
  'Meta',
  'CapsLock',
  'NumLock',
  'ScrollLock',
  'AltGraph',
  'Dead',
  'Process',
  'Unidentified',
]);

const ACCESSORY_SPECIAL_KEY_MAP: Record<string, string> = {
  '<Esc>': 'Escape',
  '<Tab>': 'Tab',
  '<Space>': ' ',
  '<CR>': 'Enter',
  '<BS>': 'Backspace',
  '<Del>': 'Delete',
};

function hasStickyModifier(sticky?: StickyModifiers): boolean {
  return Boolean(sticky && (sticky.ctrl || sticky.alt));
}

function escapeLiteralChar(ch: string): string {
  if (ch === '<') return '<lt>';
  if (ch === '\n') return '<CR>';
  return ch;
}

/**
 * Encodes a browser keyboard event into Neovim `nvim_input` key notation.
 * Returns `null` for modifier-only presses, IME composing, or OS-level Meta chords.
 */
export function encodeKeyboardEvent(e: KeyEventLike, sticky?: StickyModifiers): string | null {
  if (e.isComposing || e.metaKey || MODIFIER_ONLY_KEYS.has(e.key)) {
    return null;
  }

  const ctrlKey = e.ctrlKey || Boolean(sticky?.ctrl);
  const altKey = e.altKey || Boolean(sticky?.alt);

  const special = SPECIAL_KEYS[e.key];
  if (special) {
    const mods: string[] = [];
    if (ctrlKey) mods.push('C');
    if (altKey) mods.push('M');
    if (e.shiftKey) mods.push('S');
    return mods.length > 0 ? `<${mods.join('-')}-${special}>` : `<${special}>`;
  }

  if (e.key.length === 1) {
    if (ctrlKey || altKey) {
      const mods: string[] = [];
      if (ctrlKey) mods.push('C');
      if (altKey) mods.push('M');
      const base =
        e.key === '<' ? 'lt' : e.key === ' ' ? 'Space' : ctrlKey ? e.key.toLowerCase() : e.key;
      return `<${mods.join('-')}-${base}>`;
    }
    return e.key === '<' ? '<lt>' : e.key;
  }

  return null;
}

/**
 * Encodes committed IME or `beforeinput` text into `nvim_input` notation, escaping `<` and newlines
 * and applying any active one-shot sticky `Ctrl`/`Alt` modifiers to the first character.
 */
export function encodeTextForNvim(
  text: string,
  sticky?: StickyModifiers,
): { encoded: string; consumedSticky: boolean } {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (normalized.length === 0) {
    return { encoded: '', consumedSticky: false };
  }

  const chars = Array.from(normalized);
  let consumedSticky = false;
  let encoded = '';

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (i === 0 && hasStickyModifier(sticky)) {
      const key = ch === '\n' ? 'Enter' : ch;
      const modified = encodeKeyboardEvent(
        {
          key,
          ctrlKey: Boolean(sticky?.ctrl),
          altKey: Boolean(sticky?.alt),
          shiftKey: false,
          metaKey: false,
        },
        sticky,
      );
      if (modified !== null) {
        encoded += modified;
        consumedSticky = true;
        continue;
      }
    }
    encoded += escapeLiteralChar(ch);
  }

  return { encoded, consumedSticky };
}

/**
 * Applies active one-shot sticky modifiers to single-key accessory buttons while leaving
 * multi-key macros (e.g. `:w<CR>`) intact.
 */
export function encodeAccessoryKey(
  keys: string,
  sticky?: StickyModifiers,
): { encoded: string; consumedSticky: boolean } {
  if (!hasStickyModifier(sticky)) {
    return { encoded: keys, consumedSticky: false };
  }

  const mappedSpecial = ACCESSORY_SPECIAL_KEY_MAP[keys];
  if (mappedSpecial !== undefined) {
    const encoded = encodeKeyboardEvent({
      key: mappedSpecial,
      ctrlKey: Boolean(sticky?.ctrl),
      altKey: Boolean(sticky?.alt),
      shiftKey: false,
      metaKey: false,
    });
    if (encoded !== null) {
      return { encoded, consumedSticky: true };
    }
  }

  if (Array.from(keys).length === 1) {
    return encodeTextForNvim(keys, sticky);
  }

  return { encoded: keys, consumedSticky: false };
}
