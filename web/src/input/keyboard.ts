import { encodeKeyboardEvent } from './keyEncode';

export interface KeyboardLockApi {
  lock?: (keyCodes?: string[]) => Promise<void>;
  unlock?: () => void;
}

export const LOCKED_SHORTCUT_KEY_CODES: readonly string[] = ['KeyW', 'KeyT', 'KeyN'];

function getNavigatorKeyboard(): KeyboardLockApi | null {
  if (typeof navigator === 'undefined') {
    return null;
  }
  const nav = navigator as Navigator & { keyboard?: KeyboardLockApi };
  if (!nav.keyboard || typeof nav.keyboard.lock !== 'function') {
    return null;
  }
  return nav.keyboard;
}

export function isStandaloneOrFullscreenDisplay(): boolean {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    if (
      window.matchMedia('(display-mode: standalone)')?.matches ||
      window.matchMedia('(display-mode: fullscreen)')?.matches
    ) {
      return true;
    }
  }
  if (typeof document !== 'undefined' && Boolean(document.fullscreenElement)) {
    return true;
  }
  if (typeof navigator !== 'undefined') {
    const iosNav = navigator as Navigator & { standalone?: boolean };
    if (iosNav.standalone === true) {
      return true;
    }
  }
  return false;
}

/**
 * Manages Chromium Keyboard Lock (`navigator.keyboard.lock`) in standalone/fullscreen
 * PWA mode so browser shortcuts (`Ctrl+W`, `Ctrl+T`, `Ctrl+N`) reach Neovim.
 */
export class KeyboardLockController {
  private readonly keyCodes: string[];
  private disposed = false;
  private lockActive = false;
  private lockGeneration = 0;
  private standaloneQuery: MediaQueryList | null = null;
  private fullscreenQuery: MediaQueryList | null = null;

  constructor(keyCodes: readonly string[] = LOCKED_SHORTCUT_KEY_CODES) {
    this.keyCodes = [...keyCodes];

    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this.standaloneQuery = window.matchMedia('(display-mode: standalone)') ?? null;
      this.fullscreenQuery = window.matchMedia('(display-mode: fullscreen)') ?? null;
      this.standaloneQuery?.addEventListener?.('change', this.sync);
      this.fullscreenQuery?.addEventListener?.('change', this.sync);
      window.addEventListener('focus', this.sync);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('fullscreenchange', this.sync);
      document.addEventListener('visibilitychange', this.sync);
    }

    this.sync();
  }

  private shouldLock(): boolean {
    const isVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
    return isStandaloneOrFullscreenDisplay() && isVisible;
  }

  private sync = (): void => {
    if (this.disposed) {
      return;
    }
    const kbd = getNavigatorKeyboard();
    if (!kbd) {
      this.lockGeneration += 1;
      this.lockActive = false;
      return;
    }
    if (this.shouldLock()) {
      this.acquireLock(kbd);
    } else {
      this.releaseLock(kbd);
    }
  };

  private acquireLock(kbd: KeyboardLockApi): void {
    if (typeof kbd.lock !== 'function') {
      return;
    }
    const gen = ++this.lockGeneration;
    try {
      const promise = kbd.lock([...this.keyCodes]);
      void Promise.resolve(promise)
        .then(() => {
          const isVisible =
            typeof document === 'undefined' || document.visibilityState !== 'hidden';
          if (!this.disposed && this.lockGeneration === gen && this.shouldLock() && isVisible) {
            this.lockActive = true;
            return;
          }
          if (this.lockGeneration === gen) {
            this.lockActive = false;
          }
          if (this.disposed || !this.shouldLock() || !isVisible) {
            this.unlockSafely(kbd);
          }
        })
        .catch(() => {
          if (this.lockGeneration === gen) {
            this.lockActive = false;
          }
        });
    } catch {
      if (this.lockGeneration === gen) {
        this.lockActive = false;
      }
    }
  }

  private unlockSafely(kbd: KeyboardLockApi | null): void {
    try {
      kbd?.unlock?.();
    } catch {
      // Ignore unlock errors on unsupported or transitioning environments
    }
  }

  private releaseLock(kbd: KeyboardLockApi | null = getNavigatorKeyboard()): void {
    this.lockGeneration += 1;
    if (!this.lockActive) {
      return;
    }
    this.lockActive = false;
    this.unlockSafely(kbd);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.standaloneQuery?.removeEventListener?.('change', this.sync);
    this.fullscreenQuery?.removeEventListener?.('change', this.sync);
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', this.sync);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('fullscreenchange', this.sync);
      document.removeEventListener('visibilitychange', this.sync);
    }
    this.releaseLock();
  }
}

export interface KeyboardControllerOptions {
  target: HTMLElement | Window;
  onInput: (keys: string) => void;
  keyboardLock?: boolean;
}

const INTERACTIVE_CONTROL_SELECTOR =
  'a, button, input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="button"]';

function resolveTargetElement(target: EventTarget | null): Element | null {
  if (typeof Element !== 'undefined' && target instanceof Element) {
    return target;
  }
  if (typeof Node !== 'undefined' && target instanceof Node) {
    return target.parentElement;
  }
  return null;
}

function isInteractiveControlOutsideCanvas(target: EventTarget | null): boolean {
  const el = resolveTargetElement(target);
  if (!el) {
    return false;
  }
  if (el.closest('#editor-canvas')) {
    return false;
  }
  if ((el as HTMLElement).isContentEditable) {
    return true;
  }
  return el.closest(INTERACTIVE_CONTROL_SELECTOR) !== null;
}

export class KeyboardController {
  private readonly target: HTMLElement | Window;
  private readonly onInput: (keys: string) => void;
  private readonly keyboardLock: KeyboardLockController | null;

  constructor(options: KeyboardControllerOptions) {
    this.target = options.target;
    this.onInput = options.onInput;
    this.keyboardLock = options.keyboardLock === false ? null : new KeyboardLockController();
    this.target.addEventListener('keydown', this.handleKeyDown as EventListener);
  }

  private handleKeyDown = (event: KeyboardEvent): void => {
    if (isInteractiveControlOutsideCanvas(event.target)) {
      return;
    }
    const encoded = encodeKeyboardEvent(event);
    if (encoded === null) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.onInput(encoded);
  };

  dispose(): void {
    this.target.removeEventListener('keydown', this.handleKeyDown as EventListener);
    this.keyboardLock?.dispose();
  }
}
