/**
 * Lightweight non-interactive loading overlay mounted inside `.editor-shell` while Neovim
 * starts or restarts. Hidden immediately on the first redraw flush or on early exit/error.
 */
export class LoadingOverlay {
  readonly element: HTMLDivElement;
  private readonly textEl: HTMLParagraphElement;
  private disposed = false;

  constructor(message = 'Loading Neovim...') {
    this.element = document.createElement('div');
    this.element.className = 'editor-loading-overlay';
    this.element.hidden = false;
    this.element.setAttribute('role', 'status');
    this.element.setAttribute('aria-live', 'polite');
    this.element.setAttribute('aria-busy', 'true');

    const card = document.createElement('div');
    card.className = 'editor-loading-card';

    const spinner = document.createElement('div');
    spinner.className = 'editor-loading-spinner';
    spinner.setAttribute('aria-hidden', 'true');

    this.textEl = document.createElement('p');
    this.textEl.className = 'editor-loading-text';
    this.textEl.textContent = message;

    card.append(spinner, this.textEl);
    this.element.append(card);
  }

  show(message?: string): void {
    if (this.disposed) {
      return;
    }
    if (message !== undefined) {
      this.textEl.textContent = message;
    }
    this.element.setAttribute('aria-busy', 'true');
    this.element.hidden = false;
  }

  hide(): void {
    if (this.disposed) {
      return;
    }
    this.element.hidden = true;
    this.element.setAttribute('aria-busy', 'false');
  }

  isVisible(): boolean {
    return !this.disposed && !this.element.hidden;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.element.remove();
  }
}
