import { encodeKeyboardEvent } from './keyEncode';

export interface KeyboardControllerOptions {
  target: HTMLElement | Window;
  onInput: (keys: string) => void;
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
