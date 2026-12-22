import type { SessionStatus } from './sessionLifecycle';

export type ExitOverlayKind = 'exited' | 'error';

export interface ExitOverlayState {
  kind: ExitOverlayKind;
  title: string;
  message: string;
}

export interface SessionEndInfo {
  status: SessionStatus;
  exitCode: number | null;
  lastError: string | null;
}

/**
 * Maps terminal `SessionLifecycle` state into user-facing exit or crash overlay copy.
 */
export function describeSessionEnd(info: SessionEndInfo): ExitOverlayState {
  if (info.status === 'error') {
    return {
      kind: 'error',
      title: 'Neovim crashed',
      message: info.lastError || 'An unexpected session error occurred.',
    };
  }
  if (info.status === 'exited') {
    if (info.exitCode !== null && info.exitCode !== 0) {
      const codeStr = String(info.exitCode);
      const detail =
        info.lastError && info.lastError.includes(codeStr)
          ? info.lastError
          : info.lastError
            ? `Neovim exited with code ${codeStr}: ${info.lastError}`
            : `Neovim exited with code ${codeStr}.`;
      return {
        kind: 'error',
        title: 'Neovim exited unexpectedly',
        message: detail,
      };
    }
    return {
      kind: 'exited',
      title: 'Neovim exited',
      message: 'Session ended cleanly (exit code 0).',
    };
  }
  return {
    kind: 'error',
    title: 'Neovim disconnected',
    message: info.lastError || 'The Neovim session closed unexpectedly.',
  };
}

export interface ExitOverlayOptions {
  onRestart: () => void;
}

/**
 * Accessible exit and crash overlay mounted inside `.editor-shell` with an auto-focused
 * Restart button that supports both mouse click and keyboard (`Enter` / `Space`).
 */
export class ExitOverlay {
  readonly element: HTMLDivElement;
  private readonly titleEl: HTMLHeadingElement;
  private readonly messageEl: HTMLParagraphElement;
  private readonly restartButton: HTMLButtonElement;
  private readonly onRestart: () => void;
  private disposed = false;

  constructor(options: ExitOverlayOptions) {
    this.onRestart = options.onRestart;

    this.element = document.createElement('div');
    this.element.className = 'editor-exit-overlay';
    this.element.hidden = true;
    this.element.setAttribute('aria-modal', 'true');

    const card = document.createElement('div');
    card.className = 'editor-exit-card';

    this.titleEl = document.createElement('h2');
    this.titleEl.className = 'editor-exit-title';
    this.titleEl.id = 'editor-exit-title';

    this.messageEl = document.createElement('p');
    this.messageEl.className = 'editor-exit-message';
    this.messageEl.id = 'editor-exit-message';

    this.restartButton = document.createElement('button');
    this.restartButton.type = 'button';
    this.restartButton.className = 'editor-restart-btn';
    this.restartButton.textContent = 'Restart Neovim';
    this.restartButton.addEventListener('click', this.handleRestartClick);

    this.element.setAttribute('aria-labelledby', this.titleEl.id);
    this.element.setAttribute('aria-describedby', this.messageEl.id);
    card.append(this.titleEl, this.messageEl, this.restartButton);
    this.element.append(card);
  }

  private handleRestartClick = (): void => {
    if (this.disposed || this.element.hidden) {
      return;
    }
    this.restartButton.disabled = true;
    this.onRestart();
  };

  show(state: ExitOverlayState): void {
    if (this.disposed) {
      return;
    }
    this.element.dataset.exitKind = state.kind;
    this.element.setAttribute('role', state.kind === 'error' ? 'alertdialog' : 'dialog');
    this.element.classList.toggle('editor-exit-overlay--error', state.kind === 'error');
    this.element.classList.toggle('editor-exit-overlay--exited', state.kind === 'exited');
    this.titleEl.textContent = state.title;
    this.messageEl.textContent = state.message;
    this.restartButton.disabled = false;
    this.element.hidden = false;
    this.restartButton.focus({ preventScroll: true });
  }

  hide(): void {
    if (this.disposed) {
      return;
    }
    this.element.hidden = true;
    this.restartButton.disabled = false;
  }

  isVisible(): boolean {
    return !this.disposed && !this.element.hidden;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.restartButton.removeEventListener('click', this.handleRestartClick);
    this.element.remove();
  }
}
