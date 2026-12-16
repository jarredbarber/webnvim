import { encodeKeyboardEvent } from './keyEncode';

export interface KeyboardControllerOptions {
  target: HTMLElement | Window;
  onInput: (keys: string) => void;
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

  constructor(options: KeyboardControllerOptions) {
    this.target = options.target;
    this.onInput = options.onInput;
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
  }
}
