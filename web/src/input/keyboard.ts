import {
  encodeAccessoryKey,
  encodeKeyboardEvent,
  encodeTextForNvim,
  type StickyModifiers,
} from './keyEncode';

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
          if (!this.disposed && this.lockGeneration === gen && this.shouldLock()) {
            this.lockActive = true;
            return;
          }
          if (this.lockGeneration === gen) {
            this.lockActive = false;
          }
          if (this.disposed || !this.shouldLock()) {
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

/**
 * Creates the hidden `<textarea>` owned by the editor input layer with OS IME assistance disabled.
 */
export function createEditorInputElement(): HTMLTextAreaElement {
  const textarea = document.createElement('textarea');
  textarea.id = 'editor-input';
  textarea.className = 'editor-hidden-input';
  textarea.rows = 1;
  textarea.tabIndex = 0;
  textarea.setAttribute('aria-label', 'Neovim input');
  textarea.setAttribute('autocorrect', 'off');
  textarea.setAttribute('autocapitalize', 'off');
  textarea.setAttribute('autocomplete', 'off');
  textarea.setAttribute('spellcheck', 'false');
  textarea.spellcheck = false;
  return textarea;
}

export interface KeyboardControllerOptions {
  target: HTMLElement | Window;
  inputElement?: HTMLTextAreaElement;
  onInput: (keys: string) => void;
  keyboardLock?: boolean;
  isPaused?: () => boolean;
}

const BEFORE_INPUT_SPECIAL_KEYS: ReadonlyMap<string, 'Enter' | 'Backspace' | 'Delete'> = new Map([
  ['insertLineBreak', 'Enter'],
  ['insertParagraph', 'Enter'],
  ['deleteContentBackward', 'Backspace'],
  ['deleteContentForward', 'Delete'],
]);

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

function isInteractiveControlOutsideCanvas(
  target: EventTarget | null,
  editorInputElement?: HTMLTextAreaElement,
): boolean {
  const el = resolveTargetElement(target);
  if (!el) {
    return false;
  }
  if (editorInputElement && (el === editorInputElement || editorInputElement.contains(el))) {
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

const SUPPRESSION_WINDOW_MS = 50;

function readNowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export class KeyboardController {
  private readonly target: HTMLElement | Window;
  private readonly inputElement: HTMLTextAreaElement | null;
  private readonly onInput: (keys: string) => void;
  private readonly isPaused?: () => boolean;
  private readonly keyboardLock: KeyboardLockController | null;
  private disposed = false;

  private isComposing = false;
  private stickyCtrl = false;
  private stickyAlt = false;
  private readonly stickyListeners = new Set<(state: StickyModifiers) => void>();

  private keydownSuppression: string | null = null;
  private keydownSuppressionExpiresAt = 0;
  private compositionSuppression: string | null = null;
  private compositionSuppressionExpiresAt = 0;
  private handledTurnExpiresAt = 0;

  constructor(options: KeyboardControllerOptions) {
    this.target = options.target;
    this.inputElement = options.inputElement ?? null;
    this.onInput = options.onInput;
    this.isPaused = options.isPaused;
    this.keyboardLock = options.keyboardLock === false ? null : new KeyboardLockController();

    this.target.addEventListener('keydown', this.handleKeyDown as EventListener);
    this.target.addEventListener('keyup', this.handleKeyUp as EventListener);

    if (this.inputElement) {
      this.inputElement.addEventListener('beforeinput', this.handleBeforeInput as EventListener);
      this.inputElement.addEventListener(
        'compositionstart',
        this.handleCompositionStart as EventListener,
      );
      this.inputElement.addEventListener(
        'compositionend',
        this.handleCompositionEnd as EventListener,
      );
      this.inputElement.addEventListener('input', this.handleInput as EventListener);
    }
  }

  getInputElement(): HTMLTextAreaElement | null {
    return this.inputElement;
  }

  focus(): void {
    if (this.disposed || this.isPaused?.()) {
      return;
    }
    if (this.inputElement) {
      this.inputElement.focus({ preventScroll: true });
      return;
    }
    if (typeof HTMLElement !== 'undefined' && this.target instanceof HTMLElement) {
      this.target.focus({ preventScroll: true });
    }
  }

  getStickyModifiers(): StickyModifiers {
    return { ctrl: this.stickyCtrl, alt: this.stickyAlt };
  }

  toggleStickyModifier(mod: 'ctrl' | 'alt'): StickyModifiers {
    if (mod === 'ctrl') {
      this.stickyCtrl = !this.stickyCtrl;
    } else {
      this.stickyAlt = !this.stickyAlt;
    }
    this.emitStickyModifiers();
    return this.getStickyModifiers();
  }

  clearStickyModifiers(): void {
    if (!this.stickyCtrl && !this.stickyAlt) return;
    this.stickyCtrl = false;
    this.stickyAlt = false;
    this.emitStickyModifiers();
  }

  subscribeStickyModifiers(listener: (state: StickyModifiers) => void): () => void {
    this.stickyListeners.add(listener);
    return () => {
      this.stickyListeners.delete(listener);
    };
  }

  dispatchAccessoryKey(keys: string): void {
    const { encoded, consumedSticky } = encodeAccessoryKey(keys, this.getStickyModifiers());
    if (consumedSticky) {
      this.clearStickyModifiers();
    }
    this.onInput(encoded);
  }

  private emitStickyModifiers(): void {
    const snapshot = this.getStickyModifiers();
    for (const listener of this.stickyListeners) {
      listener(snapshot);
    }
  }

  private resetTransientInputState(): void {
    this.isComposing = false;
    this.clearKeydownSuppression();
    this.clearCompositionSuppression();
    this.clearHandledInCurrentTurn();
    this.clearInputValue();
  }

  private clearInputValue(): void {
    if (this.inputElement && this.inputElement.value !== '') {
      this.inputElement.value = '';
    }
  }

  private markHandledInCurrentTurn(): void {
    this.handledTurnExpiresAt = readNowMs() + SUPPRESSION_WINDOW_MS;
  }

  private clearHandledInCurrentTurn(): void {
    this.handledTurnExpiresAt = 0;
  }

  private isHandledInCurrentTurn(): boolean {
    if (this.handledTurnExpiresAt === 0) {
      return false;
    }
    if (readNowMs() > this.handledTurnExpiresAt) {
      this.handledTurnExpiresAt = 0;
      return false;
    }
    return true;
  }

  private clearKeydownSuppression(): void {
    this.keydownSuppression = null;
    this.keydownSuppressionExpiresAt = 0;
  }

  private setKeydownSuppression(key: string): void {
    this.keydownSuppression = key;
    this.keydownSuppressionExpiresAt = readNowMs() + SUPPRESSION_WINDOW_MS;
  }

  private clearCompositionSuppression(): void {
    this.compositionSuppression = null;
    this.compositionSuppressionExpiresAt = 0;
  }

  private setCompositionSuppression(data: string): void {
    this.compositionSuppression = data;
    this.compositionSuppressionExpiresAt = readNowMs() + SUPPRESSION_WINDOW_MS;
  }

  private matchesCompositionSuppression(data: string): boolean {
    if (this.compositionSuppression === null) {
      return false;
    }
    if (readNowMs() > this.compositionSuppressionExpiresAt) {
      this.clearCompositionSuppression();
      return false;
    }
    if (this.compositionSuppression === data) {
      this.clearCompositionSuppression();
      return true;
    }
    return false;
  }

  private matchesKeydownSuppression(event: InputEvent): boolean {
    const key = this.keydownSuppression;
    if (key === null) {
      return false;
    }
    if (readNowMs() > this.keydownSuppressionExpiresAt) {
      this.clearKeydownSuppression();
      return false;
    }
    const matched =
      (event.inputType === 'insertText' && key.length === 1 && event.data === key) ||
      ((event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph') &&
        key === 'Enter') ||
      (event.inputType === 'deleteContentBackward' && key === 'Backspace') ||
      (event.inputType === 'deleteContentForward' && key === 'Delete');

    if (matched) {
      this.clearKeydownSuppression();
    }
    return matched;
  }

  private dispatchText(text: string): void {
    const { encoded, consumedSticky } = encodeTextForNvim(text, this.getStickyModifiers());
    if (encoded.length === 0) {
      return;
    }
    if (consumedSticky) {
      this.clearStickyModifiers();
    }
    this.onInput(encoded);
  }

  private dispatchSpecialKey(key: 'Enter' | 'Backspace' | 'Delete'): void {
    const sticky = this.getStickyModifiers();
    const encoded = encodeKeyboardEvent(
      {
        key,
        ctrlKey: sticky.ctrl,
        altKey: sticky.alt,
        shiftKey: false,
        metaKey: false,
      },
      sticky,
    );
    if (encoded === null) {
      return;
    }
    if (sticky.ctrl || sticky.alt) {
      this.clearStickyModifiers();
    }
    this.onInput(encoded);
  }

  private handleKeyDown = (event: KeyboardEvent): void => {
    if (this.disposed || this.isPaused?.()) {
      return;
    }
    if (isInteractiveControlOutsideCanvas(event.target, this.inputElement ?? undefined)) {
      return;
    }
    if (this.isComposing || event.isComposing) {
      return;
    }

    const sticky = this.getStickyModifiers();
    const encoded = encodeKeyboardEvent(event, sticky);
    if (encoded === null) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    if (sticky.ctrl || sticky.alt) {
      this.clearStickyModifiers();
    }
    this.setKeydownSuppression(event.key);
    this.markHandledInCurrentTurn();
    this.clearInputValue();
    this.onInput(encoded);
  };

  private handleKeyUp = (): void => {
    if (this.disposed) {
      return;
    }
    if (this.isPaused?.()) {
      this.resetTransientInputState();
      return;
    }
    this.clearKeydownSuppression();
    this.clearHandledInCurrentTurn();
  };

  private handleCompositionStart = (): void => {
    if (this.disposed) {
      return;
    }
    if (this.isPaused?.()) {
      this.resetTransientInputState();
      return;
    }
    this.isComposing = true;
    this.clearCompositionSuppression();
    this.clearKeydownSuppression();
  };

  private handleCompositionEnd = (event: CompositionEvent): void => {
    if (this.disposed) {
      return;
    }
    if (this.isPaused?.()) {
      this.resetTransientInputState();
      return;
    }
    this.isComposing = false;
    const data = event.data ?? '';
    this.clearInputValue();
    if (data.length > 0) {
      this.setCompositionSuppression(data);
      this.markHandledInCurrentTurn();
      this.dispatchText(data);
    }
  };

  private consumeBeforeInputEvent(event: InputEvent): void {
    event.preventDefault();
    this.clearInputValue();
    this.markHandledInCurrentTurn();
  }

  private handleBeforeInputSpecialKey(
    event: InputEvent,
    key: 'Enter' | 'Backspace' | 'Delete',
  ): void {
    const suppressed = this.matchesKeydownSuppression(event);
    this.consumeBeforeInputEvent(event);
    if (!suppressed) {
      this.dispatchSpecialKey(key);
    }
  }

  private handleBeforeInput = (event: InputEvent): void => {
    if (this.disposed) {
      return;
    }
    if (event.target !== this.inputElement) {
      return;
    }
    if (this.isPaused?.()) {
      this.resetTransientInputState();
      return;
    }

    const { inputType } = event;
    if (inputType === 'insertCompositionText' || inputType === 'deleteCompositionText') {
      return;
    }
    if (this.isComposing) {
      return;
    }

    if (inputType === 'insertFromComposition' || inputType === 'insertText') {
      const data = event.data ?? '';
      if (this.matchesCompositionSuppression(data)) {
        this.consumeBeforeInputEvent(event);
        return;
      }
      if (this.matchesKeydownSuppression(event)) {
        this.consumeBeforeInputEvent(event);
        return;
      }
      if (data.length > 0) {
        this.consumeBeforeInputEvent(event);
        this.dispatchText(data);
      }
      return;
    }

    const specialKey = BEFORE_INPUT_SPECIAL_KEYS.get(inputType);
    if (specialKey) {
      this.handleBeforeInputSpecialKey(event, specialKey);
      return;
    }

    if (inputType === 'insertReplacementText' || inputType === 'insertFromPaste') {
      const data = event.data ?? '';
      if (data.length > 0) {
        this.consumeBeforeInputEvent(event);
        this.dispatchText(data);
      }
    }
  };

  private handleInput = (): void => {
    if (this.disposed) {
      return;
    }
    if (this.isPaused?.()) {
      this.resetTransientInputState();
      return;
    }
    if (this.isComposing || !this.inputElement) {
      return;
    }
    const leftover = this.inputElement.value;
    this.clearInputValue();
    if (this.isHandledInCurrentTurn()) {
      this.clearHandledInCurrentTurn();
      return;
    }
    if (leftover.length > 0) {
      this.dispatchText(leftover);
    }
  };

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.target.removeEventListener('keydown', this.handleKeyDown as EventListener);
    this.target.removeEventListener('keyup', this.handleKeyUp as EventListener);
    if (this.inputElement) {
      this.inputElement.removeEventListener('beforeinput', this.handleBeforeInput as EventListener);
      this.inputElement.removeEventListener(
        'compositionstart',
        this.handleCompositionStart as EventListener,
      );
      this.inputElement.removeEventListener(
        'compositionend',
        this.handleCompositionEnd as EventListener,
      );
      this.inputElement.removeEventListener('input', this.handleInput as EventListener);
    }
    this.resetTransientInputState();
    this.stickyListeners.clear();
    this.keyboardLock?.dispose();
  }
}
