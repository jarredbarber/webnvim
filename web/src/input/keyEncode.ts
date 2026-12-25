export interface KeyEventLike {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
  getModifierState?: (keyArg: string) => boolean;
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

function escapeLiteralChar(ch: string): string {
  if (ch === '<') return '<lt>';
  if (ch === '\n') return '<CR>';
  return ch;
}

/** `Cmd+C`, `Cmd+V` and `Cmd+X` stay with the browser, which sends the clipboard events. */
function isBrowserClipboardChord(e: KeyEventLike): boolean {
  // CapsLock makes the key uppercase.
  const key = e.key.toLowerCase();
  return (
    e.metaKey &&
    !e.ctrlKey &&
    !e.altKey &&
    !e.shiftKey &&
    (key === 'c' || key === 'v' || key === 'x')
  );
}

/**
 * Encodes a browser keyboard event into Neovim `nvim_input` key notation.
 * Returns `null` for modifier-only presses, IME composing, or the clipboard chords of `Cmd`.
 */
export function encodeKeyboardEvent(e: KeyEventLike): string | null {
  if (e.isComposing || MODIFIER_ONLY_KEYS.has(e.key) || isBrowserClipboardChord(e)) {
    return null;
  }

  const isAltGraph = e.getModifierState?.('AltGraph') === true;
  const ctrlKey = !isAltGraph && e.ctrlKey;
  const altKey = !isAltGraph && e.altKey;

  const special = SPECIAL_KEYS[e.key];
  if (special) {
    const mods: string[] = [];
    if (ctrlKey) mods.push('C');
    if (altKey) mods.push('M');
    if (e.shiftKey) mods.push('S');
    if (e.metaKey) mods.push('D');
    return mods.length > 0 ? `<${mods.join('-')}-${special}>` : `<${special}>`;
  }

  if (e.key.length === 1) {
    if (ctrlKey || altKey || e.metaKey) {
      const mods: string[] = [];
      if (ctrlKey) mods.push('C');
      if (altKey) mods.push('M');
      if (e.metaKey) mods.push('D');
      // Neovim ignores the case of `<C-x>`, so a letter needs an explicit Shift. A symbol such as `?` does not.
      if (ctrlKey && !altKey && e.shiftKey && /^[a-z]$/i.test(e.key)) mods.push('S');
      const base =
        e.key === '<' ? 'lt' : e.key === ' ' ? 'Space' : ctrlKey ? e.key.toLowerCase() : e.key;
      return `<${mods.join('-')}-${base}>`;
    }
    return e.key === '<' ? '<lt>' : e.key;
  }

  return null;
}

/**
 * Encodes committed IME or `beforeinput` text into `nvim_input` notation, escaping `<` and newlines.
 */
export function encodeTextForNvim(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (normalized.length === 0) {
    return '';
  }

  let encoded = '';
  for (const ch of normalized) {
    encoded += escapeLiteralChar(ch);
  }
  return encoded;
}
