import {
  TouchController,
  type GridHitCoords,
  type KeyboardController,
  type TouchControllerOptions,
} from '../input';
import type { WhenBlocked } from '../net';

/** A phone in portrait, or a phone in landscape. */
export const PHONE_MEDIA_QUERY =
  '(max-width: 639px), (max-height: 499px) and (any-pointer: coarse)';

/** A visual viewport that is this much shorter than the layout has a keyboard over it. */
const KEYBOARD_MIN_HEIGHT_PX = 100;
const MENU_GAP_PX = 16;

type BarAction = 'insert' | 'normal' | 'command';
type MenuAction = 'copy' | 'cut' | 'paste';
type LuaFunction =
  | BarAction
  | Exclude<MenuAction, 'paste'>
  | 'prepare_paste'
  | 'finish_paste'
  | 'visual'
  | 'mouse_in_selection'
  | 'set_enabled';

export interface PhoneModeOptions
  extends Pick<
    TouchControllerOptions,
    'canvas' | 'metricsCache' | 'hitTest' | 'hitTestGrid' | 'lineHeightPx' | 'isPaused'
  > {
  shell: HTMLElement;
  keyboard: KeyboardController;
  sendMouse: TouchControllerOptions['onMouseInput'];
  paste: (text: string) => void;
  /** Must keep the order with typed input and `sendMouse`. */
  callLua: (code: string, args: unknown[], whenBlocked: WhenBlocked) => Promise<unknown>;
}

function createButtons<T extends string>(
  parent: HTMLElement,
  labels: Record<T, string>,
  onPress: (action: T) => void,
): Map<T, HTMLButtonElement> {
  // The editor input keeps the focus, so that the keyboard stays open.
  const keepFocus = (e: Event): void => e.preventDefault();
  parent.addEventListener('pointerdown', keepFocus);
  parent.addEventListener('mousedown', keepFocus);
  const buttons = new Map<T, HTMLButtonElement>();
  for (const [action, label] of Object.entries(labels) as Array<[T, string]>) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', () => onPress(action));
    parent.append(button);
    buttons.set(action, button);
  }
  return buttons;
}

/**
 * The top bar, the selection menu, the touch gestures and the layout around the on-screen
 * keyboard. It is active only while the window has the size of a phone. The rules for the modes
 * of Neovim are in `webnvim/phone.lua`.
 */
export class PhoneMode {
  private readonly query = window.matchMedia(PHONE_MEDIA_QUERY);
  private readonly bar = document.createElement('div');
  private readonly modeLabel = document.createElement('span');
  private readonly barButtons: Map<BarAction, HTMLButtonElement>;
  private readonly menu = document.createElement('div');
  private touch: TouchController | null = null;
  private isConnected = false;
  private nvimMode = 'normal';
  /** Where the menu belongs. It shows only while Neovim is in Visual mode. */
  private menuAt: { x: number; y: number } | null = null;
  /** Resolves to whether the current long-press made a new selection. */
  private selecting: Promise<boolean> = Promise.resolve(false);
  /** Advances for each touch, so that a late answer cannot open an old menu. */
  private touchCount = 0;

  constructor(private readonly options: PhoneModeOptions) {
    this.bar.className = 'phone-bar';
    this.bar.setAttribute('role', 'toolbar');
    this.bar.setAttribute('aria-label', 'Editor mode');
    this.modeLabel.className = 'phone-bar-mode';
    this.bar.append(this.modeLabel);
    this.barButtons = createButtons<BarAction>(
      this.bar,
      { insert: 'Insert', normal: 'Normal', command: 'Command' },
      (action) => void this.call(action, 'interrupt'),
    );
    this.menu.className = 'phone-menu';
    this.menu.setAttribute('role', 'toolbar');
    this.menu.setAttribute('aria-label', 'Selection');
    this.menu.hidden = true;
    const menuLabels = { copy: 'Copy', cut: 'Cut', paste: 'Paste' };
    createButtons<MenuAction>(this.menu, menuLabels, (action) => {
      this.closeMenu();
      if (action === 'paste') void this.paste();
      else this.copy(action);
    });
    this.query.addEventListener('change', this.sync);
    this.sync();
  }

  isActive(): boolean {
    return this.touch !== null;
  }

  connected(): void {
    this.isConnected = true;
    if (this.isActive()) void this.call('set_enabled', 'wait', true);
  }

  setNvimMode(mode: string): void {
    this.nvimMode = mode;
    this.modeLabel.textContent = mode;
    this.barButtons.get('insert')?.setAttribute('aria-pressed', String(mode === 'insert'));
    this.barButtons.get('normal')?.setAttribute('aria-pressed', String(mode === 'normal'));
    this.barButtons
      .get('command')
      ?.setAttribute('aria-pressed', String(mode.startsWith('cmdline')));
    if (mode.startsWith('visual')) {
      this.placeMenu();
    } else if (!this.menu.hidden) {
      this.closeMenu();
    }
  }

  private call(
    name: LuaFunction,
    whenBlocked: WhenBlocked,
    ...args: unknown[]
  ): Promise<unknown> {
    return this.options.callLua(
      `local name = ...; return require('webnvim.phone')[name](select(2, ...))`,
      [name, ...args],
      whenBlocked,
    );
  }

  /** Starts the clipboard write in the tap itself. Safari refuses one that starts later. */
  private copy(action: 'copy' | 'cut'): void {
    const text = this.call(action, 'skip').then((value) => {
      if (typeof value !== 'string') throw new Error('Neovim returned no text');
      return new Blob([value], { type: 'text/plain' });
    });
    navigator.clipboard.write([new ClipboardItem({ 'text/plain': text })]).catch((err) => {
      console.warn('[webnvim] clipboard write failed:', err);
    });
  }

  /** Reads the clipboard in the tap itself. Safari refuses a read that Neovim asks for later. */
  private async paste(): Promise<void> {
    let text: string;
    try {
      text = await navigator.clipboard.readText();
    } catch (err) {
      console.warn('[webnvim] clipboard read failed:', err);
      return;
    }
    if (text.length === 0 || this.options.isPaused()) return;
    void this.call('prepare_paste', 'skip');
    this.options.paste(text);
    void this.call('finish_paste', 'skip');
  }

  private sync = (): void => {
    if (this.query.matches === this.isActive()) return;
    if (this.query.matches) this.activate();
    else this.deactivate();
    if (this.isConnected) void this.call('set_enabled', 'wait', this.isActive());
  };

  private activate(): void {
    const { shell, canvas, metricsCache, hitTest, hitTestGrid, lineHeightPx, isPaused, sendMouse } =
      this.options;
    this.touch = new TouchController({
      canvas,
      metricsCache,
      hitTest,
      hitTestGrid,
      lineHeightPx,
      isPaused,
      onMouseInput: sendMouse,
      onTap: () => {
        this.closeMenu();
        this.openKeyboard();
      },
      onScrollStart: () => this.closeMenu(),
      onLongPress: this.handleLongPress,
      onLongPressMove: (hit) => {
        void this.selecting.then((isNew) => {
          if (isNew) sendMouse('left', 'drag', '', hit.gridId, hit.row, hit.col);
        });
      },
      onLongPressEnd: this.handleLongPressEnd,
    });
    this.setNvimMode(this.nvimMode);
    shell.classList.add('phone');
    shell.append(this.bar, this.menu);
    window.visualViewport?.addEventListener('resize', this.fitViewport);
    window.visualViewport?.addEventListener('scroll', this.fitViewport);
    this.fitViewport();
  }

  private deactivate(): void {
    const { shell } = this.options;
    this.touch?.dispose();
    this.touch = null;
    this.closeMenu();
    window.visualViewport?.removeEventListener('resize', this.fitViewport);
    window.visualViewport?.removeEventListener('scroll', this.fitViewport);
    this.bar.remove();
    this.menu.remove();
    shell.classList.remove('phone');
    shell.style.height = '';
    shell.style.top = '';
  }

  /** Keeps the editor and the bar in the part of the page that the keyboard does not cover. */
  private fitViewport = (): void => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    this.options.shell.style.height = `${viewport.height}px`;
    this.options.shell.style.top = `${viewport.offsetTop}px`;
  };

  private openKeyboard(): void {
    const { keyboard } = this.options;
    const visibleHeight = window.visualViewport?.height ?? window.innerHeight;
    if (window.innerHeight - visibleHeight < KEYBOARD_MIN_HEIGHT_PX) {
      // The user can close the keyboard and leave the input focused. `focus` then does nothing.
      keyboard.blur();
    }
    keyboard.focus();
  }

  private handleLongPress = ({ gridId, row, col }: GridHitCoords): void => {
    this.closeMenu();
    const { sendMouse } = this.options;
    this.selecting = (async () => {
      if (this.nvimMode.startsWith('visual')) {
        // Tells Neovim the position for `mouse_in_selection`, without a click.
        sendMouse('move', 'press', '', gridId, row, col);
        if ((await this.call('mouse_in_selection', 'skip')) === true) return false;
      }
      sendMouse('left', 'press', '', gridId, row, col);
      return (await this.call('visual', 'skip')) === true;
    })();
  };

  private handleLongPressEnd = (hit: GridHitCoords, x: number, y: number): void => {
    const touchCount = this.touchCount;
    void this.selecting.then((isNew) => {
      if (isNew) this.options.sendMouse('left', 'release', '', hit.gridId, hit.row, hit.col);
      const isVisual = this.nvimMode.startsWith('visual');
      if (touchCount !== this.touchCount || (!isNew && !isVisual)) return;
      this.menuAt = { x, y };
      if (isVisual) this.placeMenu();
    });
  };

  private placeMenu(): void {
    if (!this.menuAt || !this.isActive()) return;
    this.menu.hidden = false;
    const shell = this.options.shell.getBoundingClientRect();
    const { width, height } = this.menu.getBoundingClientRect();
    const top = this.bar.offsetTop + this.bar.offsetHeight;
    const x = this.menuAt.x - shell.left - width / 2;
    let y = this.menuAt.y - shell.top - height - MENU_GAP_PX;
    if (y < top) y = this.menuAt.y - shell.top + MENU_GAP_PX;
    this.menu.style.left = `${Math.max(0, Math.min(shell.width - width, x))}px`;
    this.menu.style.top = `${Math.max(top, Math.min(shell.height - height, y))}px`;
  }

  private closeMenu(): void {
    this.touchCount += 1;
    this.menuAt = null;
    this.menu.hidden = true;
  }

  dispose(): void {
    this.query.removeEventListener('change', this.sync);
    this.deactivate();
  }
}
