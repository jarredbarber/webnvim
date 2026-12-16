import type { KeyboardController, StickyModifiers } from '../input';
import {
  getDeviceSettings,
  subscribeDeviceSettings,
  type AccessoryKeyConfig,
  type DeviceSettings,
} from './settingsStore';

export type AccessoryModeGroup = 'insert' | 'normal';

export const DEFAULT_ACCESSORY_BAR_HEIGHT_PX = 44;
export const DEFAULT_SOFT_KEYBOARD_THRESHOLD_PX = 100;

interface AccessoryButtonSpec {
  kind: 'key' | 'sticky';
  label: string;
  keys?: string;
  stickyMod?: 'ctrl' | 'alt';
  ariaLabel?: string;
}

const INSERT_COMPLETION_KEYS: readonly AccessoryKeyConfig[] = [
  { label: 'C-n', keys: '<C-n>' },
  { label: 'C-p', keys: '<C-p>' },
  { label: 'C-y', keys: '<C-y>' },
];

const INSERT_PUNCTUATION_KEYS: readonly string[] = [
  ':',
  '/',
  '-',
  '_',
  '{',
  '}',
  '(',
  ')',
  '[',
  ']',
  '=',
];

export function classifyNeovimMode(modeName: string): AccessoryModeGroup {
  if (
    modeName.startsWith('insert') ||
    modeName.startsWith('replace') ||
    modeName.startsWith('cmdline') ||
    modeName === 'terminal'
  ) {
    return 'insert';
  }
  return 'normal';
}

function isBuiltInCoreKey(entry: AccessoryKeyConfig): boolean {
  return (
    (entry.label === 'Esc' && entry.keys === '<Esc>') ||
    (entry.label === 'Tab' && entry.keys === '<Tab>')
  );
}

function buildAccessoryButtons(
  group: AccessoryModeGroup,
  leaderKeys: string,
  customKeys: readonly AccessoryKeyConfig[],
): AccessoryButtonSpec[] {
  const buttons: AccessoryButtonSpec[] = [
    { kind: 'key', label: 'Esc', keys: '<Esc>', ariaLabel: 'Escape' },
    { kind: 'key', label: 'Tab', keys: '<Tab>', ariaLabel: 'Tab' },
    { kind: 'sticky', label: 'Ctrl', stickyMod: 'ctrl', ariaLabel: 'Sticky Control modifier' },
    { kind: 'sticky', label: 'Alt', stickyMod: 'alt', ariaLabel: 'Sticky Alt modifier' },
  ];

  if (group === 'insert') {
    for (const item of INSERT_COMPLETION_KEYS) {
      buttons.push({ kind: 'key', label: item.label, keys: item.keys });
    }
    for (const ch of INSERT_PUNCTUATION_KEYS) {
      buttons.push({ kind: 'key', label: ch, keys: ch });
    }
  } else {
    buttons.push(
      { kind: 'key', label: ':', keys: ':' },
      { kind: 'key', label: '/', keys: '/' },
      { kind: 'key', label: 'Leader', keys: leaderKeys, ariaLabel: 'Leader key' },
      { kind: 'key', label: 'Undo', keys: 'u', ariaLabel: 'Undo' },
      { kind: 'key', label: 'Redo', keys: '<C-r>', ariaLabel: 'Redo' },
    );
  }

  for (const macro of customKeys) {
    if (isBuiltInCoreKey(macro)) {
      continue;
    }
    buttons.push({ kind: 'key', label: macro.label, keys: macro.keys });
  }

  return buttons;
}

export interface AccessoryBarOptions {
  shell: HTMLElement;
  keyboard: KeyboardController;
  initialMode?: string;
  initialSettings?: DeviceSettings;
  leaderKeys?: string;
  keyboardThresholdPx?: number;
  isSuppressed?: () => boolean;
  onOpenSheet?: () => void;
  onVisibilityChange?: (visible: boolean) => void;
  onViewportSync?: () => void;
}

/**
 * Compact `window.visualViewport`-docked, mode-aware bottom accessory bar that appears above
 * the soft keyboard, shrinks `.editor-shell` / `#editor-canvas` above itself, and auto-hides
 * when no soft keyboard is open.
 */
export class AccessoryBar {
  private readonly shell: HTMLElement;
  private readonly keyboard: KeyboardController;
  private readonly bar: HTMLDivElement;
  private readonly keyboardThresholdPx: number;
  private readonly isSuppressed?: () => boolean;
  private readonly onOpenSheet?: () => void;
  private readonly onVisibilityChange?: (visible: boolean) => void;
  private readonly onViewportSync?: () => void;

  private disposed = false;
  private lastVisible = false;
  private cachedBarHeight = DEFAULT_ACCESSORY_BAR_HEIGHT_PX;
  private resizeObserver: ResizeObserver | null = null;
  private modeName: string;
  private modeGroup: AccessoryModeGroup;
  private leaderKeys: string;
  private customKeys: AccessoryKeyConfig[];
  private stickyButtons: Partial<Record<'ctrl' | 'alt', HTMLButtonElement>> = {};

  private readonly unsubscribeSticky: () => void;
  private readonly unsubscribeSettings: () => void;
  private readonly boundVisualViewport: VisualViewport | null;

  constructor(options: AccessoryBarOptions) {
    this.shell = options.shell;
    this.keyboard = options.keyboard;
    this.modeName = options.initialMode ?? 'normal';
    this.modeGroup = classifyNeovimMode(this.modeName);
    this.leaderKeys = options.leaderKeys ?? '<Space>';
    this.customKeys = [...(options.initialSettings ?? getDeviceSettings()).accessoryKeys];
    this.keyboardThresholdPx =
      options.keyboardThresholdPx ?? DEFAULT_SOFT_KEYBOARD_THRESHOLD_PX;
    this.isSuppressed = options.isSuppressed;
    this.onOpenSheet = options.onOpenSheet;
    this.onVisibilityChange = options.onVisibilityChange;
    this.onViewportSync = options.onViewportSync;

    this.bar = document.createElement('div');
    this.bar.id = 'editor-accessory-bar';
    this.bar.className = 'accessory-bar';
    this.bar.setAttribute('role', 'toolbar');
    this.bar.setAttribute('aria-label', 'Editor accessory keys');
    this.bar.hidden = true;

    this.bar.addEventListener('pointerdown', this.preventFocusSteal);
    this.bar.addEventListener('mousedown', this.preventFocusSteal);

    this.shell.append(this.bar);
    this.renderButtons();

    if (
      typeof ResizeObserver === 'function' &&
      typeof Element !== 'undefined' &&
      this.bar instanceof Element
    ) {
      this.resizeObserver = new ResizeObserver((entries) => {
        if (this.disposed || this.bar.hidden) return;
        const entry = entries[0];
        const measured = entry?.borderBoxSize?.[0]?.blockSize ?? entry?.contentRect?.height ?? 0;
        if (measured > 0 && Math.abs(measured - this.cachedBarHeight) > 0.5) {
          this.cachedBarHeight = measured;
          this.syncViewport();
        }
      });
      this.resizeObserver.observe(this.bar);
    }

    this.unsubscribeSticky = this.keyboard.subscribeStickyModifiers(this.updateStickyStates);
    this.unsubscribeSettings = subscribeDeviceSettings((next) => {
      if (this.disposed) return;
      this.customKeys = [...next.accessoryKeys];
      this.renderButtons();
    });

    this.boundVisualViewport = typeof window !== 'undefined' ? window.visualViewport ?? null : null;
    this.boundVisualViewport?.addEventListener('resize', this.syncViewport);
    this.boundVisualViewport?.addEventListener('scroll', this.syncViewport);
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', this.syncViewport);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('focusin', this.syncViewport);
    }

    this.syncViewport();
  }

  private preventFocusSteal = (event: Event): void => {
    event.preventDefault();
  };

  setMode(modeName: string): void {
    if (this.disposed) return;
    this.modeName = modeName;
    const nextGroup = classifyNeovimMode(modeName);
    this.bar.dataset.mode = modeName;
    if (nextGroup !== this.modeGroup) {
      this.modeGroup = nextGroup;
      this.renderButtons();
      return;
    }
    this.bar.dataset.modeGroup = this.modeGroup;
  }

  setLeaderKeys(leaderKeys: string): void {
    if (this.disposed || !leaderKeys || this.leaderKeys === leaderKeys) return;
    this.leaderKeys = leaderKeys;
    if (this.modeGroup === 'normal') {
      this.renderButtons();
    }
  }

  isVisible(): boolean {
    return !this.bar.hidden;
  }

  getVisibleHeight(): number {
    if (this.disposed || this.bar.hidden) {
      return 0;
    }
    return this.cachedBarHeight > 0 ? this.cachedBarHeight : DEFAULT_ACCESSORY_BAR_HEIGHT_PX;
  }

  private renderButtons(): void {
    const prevScrollLeft = this.bar.scrollLeft;
    this.bar.dataset.mode = this.modeName;
    this.bar.dataset.modeGroup = this.modeGroup;

    const specs = buildAccessoryButtons(this.modeGroup, this.leaderKeys, this.customKeys);
    const sticky = this.keyboard.getStickyModifiers();
    this.stickyButtons = {};

    const fragment = document.createDocumentFragment();
    if (this.onOpenSheet) {
      const sheetBtn = document.createElement('button');
      sheetBtn.type = 'button';
      sheetBtn.id = 'accessory-sheet-btn';
      sheetBtn.tabIndex = -1;
      sheetBtn.className = 'accessory-key-btn accessory-sheet-btn';
      sheetBtn.textContent = 'Menu';
      sheetBtn.dataset.accessoryAction = 'sheet';
      sheetBtn.setAttribute('aria-label', 'Open workspace menu');
      sheetBtn.addEventListener('click', () => {
        this.onOpenSheet?.();
      });
      fragment.append(sheetBtn);
    }

    for (const spec of specs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.tabIndex = -1;
      btn.className = 'accessory-key-btn';
      btn.textContent = spec.label;
      btn.dataset.keyLabel = spec.label;
      if (spec.ariaLabel) {
        btn.setAttribute('aria-label', spec.ariaLabel);
      }

      if (spec.kind === 'sticky' && spec.stickyMod) {
        const mod = spec.stickyMod;
        btn.dataset.stickyMod = mod;
        const active = mod === 'ctrl' ? sticky.ctrl : sticky.alt;
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        btn.classList.toggle('accessory-key-active', active);
        this.stickyButtons[mod] = btn;
        btn.addEventListener('click', () => {
          this.keyboard.toggleStickyModifier(mod);
          this.ensureEditorFocused();
        });
      } else if (spec.keys !== undefined) {
        const keys = spec.keys;
        btn.dataset.keySeq = keys;
        btn.addEventListener('click', () => {
          this.keyboard.dispatchAccessoryKey(keys);
          this.ensureEditorFocused();
        });
      }

      fragment.append(btn);
    }

    this.bar.replaceChildren(fragment);
    this.bar.scrollLeft = prevScrollLeft;
  }

  private ensureEditorFocused(): void {
    const input = this.keyboard.getInputElement();
    if (input && document.activeElement !== input) {
      this.keyboard.focus();
    }
  }

  private updateStickyStates = (state: StickyModifiers): void => {
    const ctrlBtn = this.stickyButtons.ctrl;
    if (ctrlBtn) {
      ctrlBtn.setAttribute('aria-pressed', state.ctrl ? 'true' : 'false');
      ctrlBtn.classList.toggle('accessory-key-active', state.ctrl);
    }
    const altBtn = this.stickyButtons.alt;
    if (altBtn) {
      altBtn.setAttribute('aria-pressed', state.alt ? 'true' : 'false');
      altBtn.classList.toggle('accessory-key-active', state.alt);
    }
  };

  private hasNonEditorFocus(): boolean {
    if (typeof document === 'undefined') {
      return false;
    }
    const active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement) {
      return false;
    }
    const editorInput = this.keyboard.getInputElement();
    if (editorInput && (active === editorInput || editorInput.contains(active))) {
      return false;
    }
    if (active.id === 'editor-canvas' || active.closest('#editor-canvas') !== null) {
      return false;
    }
    return true;
  }

  syncViewport = (): void => {
    if (this.disposed || typeof window === 'undefined') {
      return;
    }

    if (this.isSuppressed?.() || this.hasNonEditorFocus()) {
      this.hideAndResetShell();
      return;
    }

    const vv = this.boundVisualViewport ?? window.visualViewport ?? null;
    if (!vv) {
      this.hideAndResetShell();
      return;
    }

    const scale = typeof vv.scale === 'number' && vv.scale > 0 ? vv.scale : 1;
    const keyboardOverlap = window.innerHeight - vv.height * scale;
    if (keyboardOverlap < this.keyboardThresholdPx) {
      this.hideAndResetShell();
      return;
    }

    const barHeight =
      this.cachedBarHeight > 0 ? this.cachedBarHeight : DEFAULT_ACCESSORY_BAR_HEIGHT_PX;
    const shellHeight = Math.max(0, vv.height - barHeight);

    this.bar.hidden = false;
    this.bar.style.left = `${vv.offsetLeft}px`;
    this.bar.style.width = `${vv.width}px`;
    this.bar.style.top = `${vv.offsetTop + shellHeight}px`;

    this.shell.style.position = 'fixed';
    this.shell.style.top = `${vv.offsetTop}px`;
    this.shell.style.left = `${vv.offsetLeft}px`;
    this.shell.style.width = `${vv.width}px`;
    this.shell.style.height = `${shellHeight}px`;
    this.shell.style.paddingBottom = '0px';
    this.onViewportSync?.();
    if (!this.lastVisible) {
      this.lastVisible = true;
      this.onVisibilityChange?.(true);
    }
  };

  private hideAndResetShell(): void {
    const wasActive = !this.bar.hidden || this.shell.style.position !== '';
    this.bar.hidden = true;
    this.bar.style.top = '';
    this.bar.style.left = '';
    this.bar.style.width = '';

    this.shell.style.position = '';
    this.shell.style.top = '';
    this.shell.style.left = '';
    this.shell.style.width = '';
    this.shell.style.height = '';
    this.shell.style.paddingBottom = '';
    if (wasActive) {
      this.onViewportSync?.();
    }
    if (this.lastVisible) {
      this.lastVisible = false;
      this.onVisibilityChange?.(false);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.unsubscribeSticky();
    this.unsubscribeSettings();
    this.boundVisualViewport?.removeEventListener('resize', this.syncViewport);
    this.boundVisualViewport?.removeEventListener('scroll', this.syncViewport);
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', this.syncViewport);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('focusin', this.syncViewport);
    }
    this.bar.removeEventListener('pointerdown', this.preventFocusSteal);
    this.bar.removeEventListener('mousedown', this.preventFocusSteal);
    this.hideAndResetShell();
    this.bar.remove();
  }
}
