import { encodeKeyboardEvent, encodeTextForNvim } from './keyEncode';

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
  onInput: (keys: string, eventTimeMs?: number) => void;
  onPaste?: (text: string, eventTimeMs?: number) => void;
  keyboardLock?: boolean;
  isPaused?: () => boolean;
  /** Whether an on-screen keyboard types into `inputElement`. */
  isTouchKeyboard?: () => boolean;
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

/**
 * Lets `Ctrl+Shift+V` (Linux/Windows browser paste) pass through to trigger a native `paste`
 * event while leaving `<C-v>` free for Neovim Visual Block mode (`Cmd+V` already passes via `metaKey`).
 */
function isBrowserPasteShortcut(event: KeyboardEvent): boolean {
  return (
    event.ctrlKey &&
    event.shiftKey &&
    !event.altKey &&
    !event.metaKey &&
    event.key.toLowerCase() === 'v'
  );
}

const SUPPRESSION_WINDOW_MS = 50;

/** iOS repeats a held delete key only while the input has text to delete. */
const TOUCH_INPUT_FILLER = ' ';
/**
 * After about 20 characters, iOS repeats a held delete key every 350 ms instead of every 100 ms,
 * because each repeat then stands for a word.
 */
const WORD_REPEAT_MIN_GAP_MS = 250;
const WORD_REPEAT_CHARS = 6;

function readNowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export function resolveEventTimestamp(event?: { timeStamp?: number }): number {
  const ts = event?.timeStamp;
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
    return ts;
  }
  return readNowMs();
}

export class KeyboardController {
  private readonly target: HTMLElement | Window;
  private readonly inputElement: HTMLTextAreaElement | null;
  private readonly onInput: (keys: string, eventTimeMs?: number) => void;
  private readonly onPaste?: (text: string, eventTimeMs?: number) => void;
  private readonly isPaused?: () => boolean;
  private readonly isTouchKeyboard?: () => boolean;
  private lastRepeatAt: number | null = null;
  private readonly keyboardLock: KeyboardLockController | null;
  private disposed = false;

  private isComposing = false;

  private keydownSuppression: string | null = null;
  private keydownSuppressionExpiresAt = 0;
  private compositionSuppression: string | null = null;
  private compositionSuppressionExpiresAt = 0;
  private handledTurnExpiresAt = 0;
  private pasteSuppressionExpiresAt = 0;
  private readonly handledPasteEvents = new WeakSet<object>();

  constructor(options: KeyboardControllerOptions) {
    this.target = options.target;
    this.inputElement = options.inputElement ?? null;
    this.onInput = options.onInput;
    this.onPaste = options.onPaste;
    this.isPaused = options.isPaused;
    this.isTouchKeyboard = options.isTouchKeyboard;
    this.keyboardLock = options.keyboardLock === false ? null : new KeyboardLockController();

    this.target.addEventListener('keydown', this.handleKeyDown as EventListener);
    this.target.addEventListener('keyup', this.handleKeyUp as EventListener);
    this.target.addEventListener('paste', this.handlePaste as EventListener);

    if (this.inputElement) {
      if ((this.inputElement as unknown) !== this.target) {
        this.inputElement.addEventListener('paste', this.handlePaste as EventListener);
      }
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
      if (!this.isComposing) this.clearInputValue();
      this.inputElement.focus({ preventScroll: true });
      return;
    }
    if (typeof HTMLElement !== 'undefined' && this.target instanceof HTMLElement) {
      this.target.focus({ preventScroll: true });
    }
  }

  blur(): void {
    this.resetTransientInputState();
    if (typeof document === 'undefined') {
      return;
    }
    if (this.inputElement && document.activeElement === this.inputElement) {
      this.inputElement.blur();
      return;
    }
    if (
      typeof HTMLElement !== 'undefined' &&
      this.target instanceof HTMLElement &&
      document.activeElement === this.target
    ) {
      this.target.blur();
    }
  }

  private resetTransientInputState(): void {
    this.isComposing = false;
    this.clearKeydownSuppression();
    this.clearCompositionSuppression();
    this.clearHandledInCurrentTurn();
    this.clearPasteSuppression();
    this.clearInputValue();
  }

  private clearInputValue(): void {
    const empty = this.isTouchKeyboard?.() ? TOUCH_INPUT_FILLER : '';
    if (this.inputElement && this.inputElement.value !== empty) {
      this.inputElement.value = empty;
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

  private markPasteSuppression(): void {
    this.pasteSuppressionExpiresAt = readNowMs() + SUPPRESSION_WINDOW_MS;
  }

  private clearPasteSuppression(): void {
    this.pasteSuppressionExpiresAt = 0;
  }

  private consumePasteSuppression(): boolean {
    if (this.pasteSuppressionExpiresAt === 0) {
      return false;
    }
    const active = readNowMs() <= this.pasteSuppressionExpiresAt;
    this.pasteSuppressionExpiresAt = 0;
    return active;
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

  private dispatchText(text: string, eventTimeMs: number): void {
    const encoded = encodeTextForNvim(text);
    if (encoded.length === 0) {
      return;
    }
    this.onInput(encoded, eventTimeMs);
  }

  private dispatchPaste(text: string, eventTimeMs: number): void {
    if (text.length === 0) {
      return;
    }
    if (this.onPaste) {
      this.onPaste(text, eventTimeMs);
      return;
    }
    this.dispatchText(text, eventTimeMs);
  }

  private dispatchSpecialKey(key: 'Enter' | 'Backspace' | 'Delete', eventTimeMs: number): void {
    const encoded = encodeKeyboardEvent({
      key,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    });
    if (encoded === null) {
      return;
    }
    this.onInput(encoded, eventTimeMs);
  }

  private handleKeyDown = (event: KeyboardEvent): void => {
    if (this.disposed) {
      return;
    }
    if (this.isPaused?.()) {
      this.resetTransientInputState();
      return;
    }
    if (isInteractiveControlOutsideCanvas(event.target, this.inputElement ?? undefined)) {
      return;
    }
    if (this.isComposing || event.isComposing) {
      return;
    }
    if (isBrowserPasteShortcut(event)) {
      return;
    }

    const encoded = encodeKeyboardEvent(event);
    if (encoded === null) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    this.setKeydownSuppression(event.key);
    this.markHandledInCurrentTurn();
    this.clearInputValue();
    this.onInput(encoded.repeat(this.countRepeat(event)), resolveEventTimestamp(event));
  };

  /** How many times a key event counts, for a delete key that is held on a touch keyboard. */
  private countRepeat(event: KeyboardEvent): number {
    if (event.key !== 'Backspace' || !event.repeat || !this.isTouchKeyboard?.()) {
      this.lastRepeatAt = null;
      return 1;
    }
    const now = readNowMs();
    // The time before the first repeat is also long, so compare only two repeats.
    const isWord =
      this.lastRepeatAt !== null && now - this.lastRepeatAt >= WORD_REPEAT_MIN_GAP_MS;
    this.lastRepeatAt = now;
    return isWord ? WORD_REPEAT_CHARS : 1;
  }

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
      this.dispatchText(data, resolveEventTimestamp(event));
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
      this.dispatchSpecialKey(key, resolveEventTimestamp(event));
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
        this.dispatchText(data, resolveEventTimestamp(event));
      }
      return;
    }

    const specialKey = BEFORE_INPUT_SPECIAL_KEYS.get(inputType);
    if (specialKey) {
      this.handleBeforeInputSpecialKey(event, specialKey);
      return;
    }

    if (inputType === 'insertReplacementText') {
      const data = event.data ?? '';
      if (data.length > 0) {
        this.consumeBeforeInputEvent(event);
        this.dispatchText(data, resolveEventTimestamp(event));
      }
      return;
    }

    if (inputType === 'insertFromPaste') {
      if (this.consumePasteSuppression()) {
        this.consumeBeforeInputEvent(event);
        return;
      }
      const data = event.data ?? event.dataTransfer?.getData('text/plain') ?? '';
      if (data.length > 0) {
        this.consumeBeforeInputEvent(event);
        this.dispatchPaste(data, resolveEventTimestamp(event));
      }
    }
  };

  private handlePaste = (event: ClipboardEvent): void => {
    if (this.disposed || this.isPaused?.()) {
      return;
    }
    if (isInteractiveControlOutsideCanvas(event.target, this.inputElement ?? undefined)) {
      return;
    }
    if (this.handledPasteEvents.has(event)) {
      return;
    }
    this.handledPasteEvents.add(event);

    event.preventDefault();
    event.stopPropagation?.();
    this.clearInputValue();
    this.markHandledInCurrentTurn();
    this.markPasteSuppression();

    const text = event.clipboardData?.getData('text/plain') ?? '';
    this.dispatchPaste(text, resolveEventTimestamp(event));
  };

  private handleInput = (event: Event): void => {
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
    let leftover = this.inputElement.value;
    if (this.isTouchKeyboard?.() && leftover.startsWith(TOUCH_INPUT_FILLER)) {
      leftover = leftover.slice(TOUCH_INPUT_FILLER.length);
    }
    this.clearInputValue();
    if (this.isHandledInCurrentTurn()) {
      this.clearHandledInCurrentTurn();
      return;
    }
    if (leftover.length > 0) {
      this.dispatchText(leftover, resolveEventTimestamp(event));
    }
  };

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.target.removeEventListener('keydown', this.handleKeyDown as EventListener);
    this.target.removeEventListener('keyup', this.handleKeyUp as EventListener);
    this.target.removeEventListener('paste', this.handlePaste as EventListener);
    if (this.inputElement) {
      if ((this.inputElement as unknown) !== this.target) {
        this.inputElement.removeEventListener('paste', this.handlePaste as EventListener);
      }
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
    this.keyboardLock?.dispose();
  }
}
