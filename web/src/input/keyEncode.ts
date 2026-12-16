export interface KeyEventLike {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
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
]);

/**
 * Encodes a browser keyboard event into Neovim `nvim_input` key notation.
 * Returns `null` for modifier-only presses, IME composing, or OS-level Meta chords.
 */
export function encodeKeyboardEvent(e: KeyEventLike): string | null {
  if (e.isComposing || e.metaKey || MODIFIER_ONLY_KEYS.has(e.key)) {
    return null;
  }

  const special = SPECIAL_KEYS[e.key];
  if (special) {
    const mods: string[] = [];
    if (e.ctrlKey) mods.push('C');
    if (e.altKey) mods.push('M');
    if (e.shiftKey) mods.push('S');
    return mods.length > 0 ? `<${mods.join('-')}-${special}>` : `<${special}>`;
  }

  if (e.key.length === 1) {
    if (e.ctrlKey || e.altKey) {
      const mods: string[] = [];
      if (e.ctrlKey) mods.push('C');
      if (e.altKey) mods.push('M');
      const base =
        e.key === '<' ? 'lt' : e.key === ' ' ? 'Space' : e.ctrlKey ? e.key.toLowerCase() : e.key;
      return `<${mods.join('-')}-${base}>`;
    }
    return e.key === '<' ? '<lt>' : e.key;
  }

  return null;
}
