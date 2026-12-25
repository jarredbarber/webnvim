/**
 * Settings view controller for `/mobile/`.
 * Applies every change immediately without a Save button.
 */
import { normalizeAbsolutePath } from './browserStore';
import {
  clampFontSize,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  type MobileSettings,
  type MobileTheme,
  type StartFolderMode,
} from './settingsStore';

export interface MobileSettingsViewCallbacks {
  getSettings: () => MobileSettings;
  getShowHidden: () => boolean;
  getCurrentDir: () => string;
  onUpdateSettings: (patch: Partial<MobileSettings>) => void;
  onSetShowHidden: (show: boolean) => void;
  onClose: () => void;
}

function requireEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

function setSwitchState(btn: HTMLButtonElement, on: boolean): void {
  btn.setAttribute('aria-checked', on ? 'true' : 'false');
  btn.textContent = on ? 'On' : 'Off';
}

export class MobileSettingsView {
  private readonly root = requireEl<HTMLElement>('mobile-settings');
  private readonly backBtn = requireEl<HTMLButtonElement>('ms-back-btn');

  private readonly themeBtns: Record<MobileTheme, HTMLButtonElement> = {
    system: requireEl<HTMLButtonElement>('ms-theme-system'),
    light: requireEl<HTMLButtonElement>('ms-theme-light'),
    dark: requireEl<HTMLButtonElement>('ms-theme-dark'),
  };

  private readonly fontDecBtn = requireEl<HTMLButtonElement>('ms-font-size-dec');
  private readonly fontIncBtn = requireEl<HTMLButtonElement>('ms-font-size-inc');
  private readonly fontInput = requireEl<HTMLInputElement>('ms-font-size-input');

  private readonly lineWrapBtn = requireEl<HTMLButtonElement>('ms-line-wrap');
  private readonly autocorrectBtn = requireEl<HTMLButtonElement>('ms-autocorrect');
  private readonly hiddenBtn = requireEl<HTMLButtonElement>('ms-hidden');

  private readonly startLastBtn = requireEl<HTMLButtonElement>('ms-start-last');
  private readonly startFixedBtn = requireEl<HTMLButtonElement>('ms-start-fixed');
  private readonly startFolderField = requireEl<HTMLDivElement>('ms-start-folder-field');
  private readonly startFolderInput = requireEl<HTMLInputElement>('ms-start-folder-path');
  private readonly useCurrentDirBtn = requireEl<HTMLButtonElement>('ms-use-current-dir-btn');
  private readonly startFolderError = requireEl<HTMLDivElement>('ms-start-folder-error');

  private visible = false;

  constructor(private readonly callbacks: MobileSettingsViewCallbacks) {
    this.fontInput.min = String(MIN_FONT_SIZE);
    this.fontInput.max = String(MAX_FONT_SIZE);
    this.bindEvents();
    this.render();
  }

  isVisible(): boolean {
    return this.visible;
  }

  show(): void {
    this.visible = true;
    this.clearStartFolderError();
    this.render();
    this.root.hidden = false;
  }

  hide(): void {
    this.visible = false;
    this.root.hidden = true;
  }

  syncShowHidden(show: boolean): void {
    setSwitchState(this.hiddenBtn, show);
  }

  private render(): void {
    const settings = this.callbacks.getSettings();
    for (const mode of ['system', 'light', 'dark'] as const) {
      this.themeBtns[mode].setAttribute('aria-pressed', settings.theme === mode ? 'true' : 'false');
    }

    this.fontInput.value = String(settings.fontSize);
    this.fontDecBtn.disabled = settings.fontSize <= MIN_FONT_SIZE;
    this.fontIncBtn.disabled = settings.fontSize >= MAX_FONT_SIZE;

    setSwitchState(this.lineWrapBtn, settings.lineWrap);
    setSwitchState(this.autocorrectBtn, settings.autocorrect);
    setSwitchState(this.hiddenBtn, this.callbacks.getShowHidden());

    this.renderStartFolder(settings.startFolderMode, settings.startFolderPath);
  }

  private renderStartFolder(mode: StartFolderMode, folderPath: string): void {
    this.startLastBtn.setAttribute('aria-pressed', mode === 'last' ? 'true' : 'false');
    this.startFixedBtn.setAttribute('aria-pressed', mode === 'fixed' ? 'true' : 'false');
    this.startFolderField.hidden = mode !== 'fixed';
    if (document.activeElement !== this.startFolderInput) {
      this.startFolderInput.value = folderPath;
    }
  }

  private showStartFolderError(message: string): void {
    this.startFolderError.textContent = message;
    this.startFolderError.hidden = false;
  }

  private clearStartFolderError(): void {
    this.startFolderError.textContent = '';
    this.startFolderError.hidden = true;
  }

  private commitFontSize(raw: number): void {
    const next = clampFontSize(raw);
    this.callbacks.onUpdateSettings({ fontSize: next });
    this.fontInput.value = String(next);
    this.fontDecBtn.disabled = next <= MIN_FONT_SIZE;
    this.fontIncBtn.disabled = next >= MAX_FONT_SIZE;
  }

  private commitStartFolderPath(raw: string, normalizeInput: boolean): void {
    const trimmed = raw.trim();
    if (!trimmed) {
      this.clearStartFolderError();
      this.callbacks.onUpdateSettings({ startFolderPath: '' });
      return;
    }
    if (!trimmed.startsWith('/')) {
      this.showStartFolderError('Start folder must be an absolute path starting with "/".');
      return;
    }
    if (trimmed.includes('\0')) {
      this.showStartFolderError('Start folder cannot contain null characters.');
      return;
    }
    const normalized = normalizeAbsolutePath(trimmed);
    this.clearStartFolderError();
    this.callbacks.onUpdateSettings({ startFolderPath: normalized });
    if (normalizeInput) {
      this.startFolderInput.value = normalized;
    }
  }

  private bindEvents(): void {
    this.backBtn.addEventListener('click', () => this.callbacks.onClose());

    for (const mode of ['system', 'light', 'dark'] as const) {
      this.themeBtns[mode].addEventListener('click', () => {
        this.callbacks.onUpdateSettings({ theme: mode });
        this.render();
      });
    }

    this.fontDecBtn.addEventListener('click', () => {
      this.commitFontSize(this.callbacks.getSettings().fontSize - 1);
    });
    this.fontIncBtn.addEventListener('click', () => {
      this.commitFontSize(this.callbacks.getSettings().fontSize + 1);
    });
    this.fontInput.addEventListener('input', () => {
      const parsed = Number(this.fontInput.value);
      if (Number.isFinite(parsed) && parsed >= MIN_FONT_SIZE && parsed <= MAX_FONT_SIZE) {
        this.callbacks.onUpdateSettings({ fontSize: Math.round(parsed) });
        const next = Math.round(parsed);
        this.fontDecBtn.disabled = next <= MIN_FONT_SIZE;
        this.fontIncBtn.disabled = next >= MAX_FONT_SIZE;
      }
    });
    this.fontInput.addEventListener('change', () => {
      const trimmed = this.fontInput.value.trim();
      if (!trimmed) {
        this.commitFontSize(this.callbacks.getSettings().fontSize);
        return;
      }
      const parsed = Number(trimmed);
      this.commitFontSize(Number.isFinite(parsed) ? parsed : this.callbacks.getSettings().fontSize);
    });

    this.lineWrapBtn.addEventListener('click', () => {
      const next = !this.callbacks.getSettings().lineWrap;
      this.callbacks.onUpdateSettings({ lineWrap: next });
      setSwitchState(this.lineWrapBtn, next);
    });

    this.autocorrectBtn.addEventListener('click', () => {
      const next = !this.callbacks.getSettings().autocorrect;
      this.callbacks.onUpdateSettings({ autocorrect: next });
      setSwitchState(this.autocorrectBtn, next);
    });

    this.hiddenBtn.addEventListener('click', () => {
      const next = !this.callbacks.getShowHidden();
      this.callbacks.onSetShowHidden(next);
      setSwitchState(this.hiddenBtn, next);
    });

    this.startLastBtn.addEventListener('click', () => {
      this.clearStartFolderError();
      this.callbacks.onUpdateSettings({ startFolderMode: 'last' });
      this.renderStartFolder('last', this.callbacks.getSettings().startFolderPath);
    });

    this.startFixedBtn.addEventListener('click', () => {
      const current = this.callbacks.getSettings();
      const folderPath =
        current.startFolderPath && current.startFolderPath.startsWith('/')
          ? current.startFolderPath
          : this.callbacks.getCurrentDir();
      this.clearStartFolderError();
      this.callbacks.onUpdateSettings({ startFolderMode: 'fixed', startFolderPath: folderPath });
      this.renderStartFolder('fixed', folderPath);
    });

    this.startFolderInput.addEventListener('input', () => {
      this.commitStartFolderPath(this.startFolderInput.value, false);
    });
    this.startFolderInput.addEventListener('change', () => {
      this.commitStartFolderPath(this.startFolderInput.value, true);
    });

    this.useCurrentDirBtn.addEventListener('click', () => {
      const currentDir = this.callbacks.getCurrentDir();
      this.clearStartFolderError();
      this.callbacks.onUpdateSettings({ startFolderMode: 'fixed', startFolderPath: currentDir });
      this.startFolderInput.value = currentDir;
    });

    window.addEventListener('keydown', (e) => {
      if (this.visible && e.key === 'Escape') {
        e.preventDefault();
        this.callbacks.onClose();
      }
    });
  }
}
