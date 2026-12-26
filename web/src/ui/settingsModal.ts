import {
  MAX_FONT_SIZE,
  MAX_LINE_HEIGHT,
  MIN_FONT_SIZE,
  MIN_LINE_HEIGHT,
  clampFontSize,
  clampLineHeight,
  getDeviceSettings,
  resetDeviceSettings,
  subscribeDeviceSettings,
  updateDeviceSettings,
  type DeviceSettings,
} from './settingsStore';

export interface SettingsModalOptions {
  shell: HTMLElement;
  onClose?: () => void;
}

type BooleanSettingKey =
  | 'smoothScroll'
  | 'cursorAnimation'
  | 'clipboardSync'
  | 'markdownImages'
  | 'focusCheck';

type BlurChoice = 'system' | 'on' | 'off';

const LINE_HEIGHT_STEP = 0.05;

const GEAR_SVG =
  '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<circle cx="12" cy="12" r="3"/>' +
  '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/>' +
  '</svg>';

function blurChoiceFromSetting(value: boolean | undefined): BlurChoice {
  if (value === true) return 'on';
  if (value === false) return 'off';
  return 'system';
}

function blurSettingFromChoice(choice: BlurChoice): boolean | undefined {
  if (choice === 'on') return true;
  if (choice === 'off') return false;
  return undefined;
}

function roundLineHeight(value: number): number {
  return Math.round(value * 100) / 100;
}

function setSwitchState(btn: HTMLButtonElement, checked: boolean): void {
  btn.setAttribute('aria-checked', checked ? 'true' : 'false');
  btn.textContent = checked ? 'On' : 'Off';
}

export class SettingsModal {
  private readonly triggerBtn: HTMLButtonElement;
  private readonly backdrop: HTMLDivElement;
  private readonly dialog: HTMLDivElement;
  private readonly closeBtn: HTMLButtonElement;
  private readonly fontDecBtn: HTMLButtonElement;
  private readonly fontIncBtn: HTMLButtonElement;
  private readonly fontInput: HTMLInputElement;
  private readonly lineDecBtn: HTMLButtonElement;
  private readonly lineIncBtn: HTMLButtonElement;
  private readonly lineInput: HTMLInputElement;
  private readonly switches: Record<BooleanSettingKey, HTMLButtonElement>;
  private readonly blurBtns: Record<BlurChoice, HTMLButtonElement>;
  private readonly resetBtn: HTMLButtonElement;
  private readonly unsubscribe: () => void;
  private readonly onWindowKeyDown: (e: KeyboardEvent) => void;

  private openState = false;
  private disposed = false;

  constructor(private readonly options: SettingsModalOptions) {
    this.triggerBtn = document.createElement('button');
    this.triggerBtn.type = 'button';
    this.triggerBtn.className = 'editor-settings-btn';
    this.triggerBtn.setAttribute('aria-label', 'Settings');
    this.triggerBtn.setAttribute('aria-haspopup', 'dialog');
    this.triggerBtn.setAttribute('aria-expanded', 'false');
    this.triggerBtn.title = 'Settings';
    this.triggerBtn.innerHTML = GEAR_SVG;
    this.triggerBtn.addEventListener('click', () => {
      if (this.openState) {
        this.close();
      } else {
        this.open();
      }
    });

    this.backdrop = document.createElement('div');
    this.backdrop.className = 'editor-settings-backdrop';
    this.backdrop.hidden = true;
    this.backdrop.addEventListener('click', (e) => {
      if (e.target === this.backdrop) {
        this.close();
      }
    });

    this.dialog = document.createElement('div');
    this.dialog.className = 'editor-settings-modal';
    this.dialog.setAttribute('role', 'dialog');
    this.dialog.setAttribute('aria-modal', 'true');
    this.dialog.setAttribute('aria-label', 'Settings');

    const header = document.createElement('div');
    header.className = 'editor-settings-header';
    const title = document.createElement('h2');
    title.className = 'editor-settings-title';
    title.textContent = 'Settings';
    this.closeBtn = document.createElement('button');
    this.closeBtn.type = 'button';
    this.closeBtn.className = 'editor-settings-close';
    this.closeBtn.setAttribute('aria-label', 'Close settings');
    this.closeBtn.textContent = '×';
    this.closeBtn.addEventListener('click', () => this.close());
    header.append(title, this.closeBtn);

    const body = document.createElement('div');
    body.className = 'editor-settings-body';

    const fontControl = this.createNumberRow(
      'Font size',
      'CSS pixels (8–72)',
      MIN_FONT_SIZE,
      MAX_FONT_SIZE,
      1,
      () => this.commitFontSize(getDeviceSettings().fontSize - 1),
      () => this.commitFontSize(getDeviceSettings().fontSize + 1),
      (val) => {
        if (Number.isFinite(val) && val >= MIN_FONT_SIZE && val <= MAX_FONT_SIZE) {
          updateDeviceSettings({ fontSize: val });
        }
      },
      (raw) => {
        const trimmed = raw.trim();
        const parsed = trimmed ? Number(trimmed) : Number.NaN;
        this.commitFontSize(Number.isFinite(parsed) ? parsed : getDeviceSettings().fontSize);
      },
    );
    this.fontDecBtn = fontControl.decBtn;
    this.fontIncBtn = fontControl.incBtn;
    this.fontInput = fontControl.input;
    body.append(fontControl.row);

    const lineControl = this.createNumberRow(
      'Line height',
      'Multiplier (1.0–2.5)',
      MIN_LINE_HEIGHT,
      MAX_LINE_HEIGHT,
      LINE_HEIGHT_STEP,
      () => this.commitLineHeight(roundLineHeight(getDeviceSettings().lineHeight - LINE_HEIGHT_STEP)),
      () => this.commitLineHeight(roundLineHeight(getDeviceSettings().lineHeight + LINE_HEIGHT_STEP)),
      (val) => {
        if (Number.isFinite(val) && val >= MIN_LINE_HEIGHT && val <= MAX_LINE_HEIGHT) {
          updateDeviceSettings({ lineHeight: roundLineHeight(val) });
        }
      },
      (raw) => {
        const trimmed = raw.trim();
        const parsed = trimmed ? Number(trimmed) : Number.NaN;
        this.commitLineHeight(
          Number.isFinite(parsed) ? roundLineHeight(parsed) : getDeviceSettings().lineHeight,
        );
      },
    );
    this.lineDecBtn = lineControl.decBtn;
    this.lineIncBtn = lineControl.incBtn;
    this.lineInput = lineControl.input;
    body.append(lineControl.row);

    this.switches = {
      smoothScroll: this.createSwitchRow(body, 'smoothScroll', 'Smooth scroll', 'Animate window scrolling'),
      cursorAnimation: this.createSwitchRow(
        body,
        'cursorAnimation',
        'Cursor animation',
        'Animate cursor movement',
      ),
      clipboardSync: this.createSwitchRow(
        body,
        'clipboardSync',
        'Clipboard sync',
        'Sync + and * registers with browser clipboard',
      ),
      markdownImages: this.createSwitchRow(
        body,
        'markdownImages',
        'Markdown images',
        'Show inline images below Markdown links',
      ),
      focusCheck: this.createSwitchRow(
        body,
        'focusCheck',
        'Check files on focus',
        'Check host files for external changes when tab regains focus',
      ),
    };

    const blurRow = this.createBlurRow();
    this.blurBtns = blurRow.buttons;
    body.append(blurRow.row);

    const footer = document.createElement('div');
    footer.className = 'editor-settings-footer';
    this.resetBtn = document.createElement('button');
    this.resetBtn.type = 'button';
    this.resetBtn.className = 'editor-settings-reset';
    this.resetBtn.textContent = 'Reset to Defaults';
    this.resetBtn.addEventListener('click', () => {
      resetDeviceSettings();
    });
    footer.append(this.resetBtn);

    this.dialog.append(header, body, footer);
    this.backdrop.append(this.dialog);
    this.options.shell.append(this.triggerBtn, this.backdrop);

    this.render(getDeviceSettings());
    this.unsubscribe = subscribeDeviceSettings((next) => {
      if (!this.disposed) {
        this.render(next);
      }
    });

    this.onWindowKeyDown = (e: KeyboardEvent): void => {
      if (this.openState && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.close();
      }
    };
    window.addEventListener('keydown', this.onWindowKeyDown, true);
  }

  isOpen(): boolean {
    return this.openState;
  }

  open(): void {
    if (this.disposed || this.openState) return;
    this.openState = true;
    this.render(getDeviceSettings());
    this.backdrop.hidden = false;
    this.triggerBtn.setAttribute('aria-expanded', 'true');
    this.closeBtn.focus();
  }

  close(): void {
    if (!this.openState) return;
    this.openState = false;
    this.backdrop.hidden = true;
    this.triggerBtn.setAttribute('aria-expanded', 'false');
    if (!this.disposed) {
      this.options.onClose?.();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.openState = false;
    window.removeEventListener('keydown', this.onWindowKeyDown, true);
    this.unsubscribe();
    this.triggerBtn.remove();
    this.backdrop.remove();
  }

  private commitFontSize(raw: number): void {
    const next = clampFontSize(raw);
    updateDeviceSettings({ fontSize: next });
    this.fontInput.value = String(next);
  }

  private commitLineHeight(raw: number): void {
    const next = clampLineHeight(raw);
    updateDeviceSettings({ lineHeight: next });
    this.lineInput.value = String(next);
  }

  private render(settings: DeviceSettings): void {
    if (document.activeElement !== this.fontInput) {
      this.fontInput.value = String(settings.fontSize);
    }
    this.fontDecBtn.disabled = settings.fontSize <= MIN_FONT_SIZE;
    this.fontIncBtn.disabled = settings.fontSize >= MAX_FONT_SIZE;

    if (document.activeElement !== this.lineInput) {
      this.lineInput.value = String(settings.lineHeight);
    }
    this.lineDecBtn.disabled = settings.lineHeight <= MIN_LINE_HEIGHT;
    this.lineIncBtn.disabled = settings.lineHeight >= MAX_LINE_HEIGHT;

    for (const key of Object.keys(this.switches) as BooleanSettingKey[]) {
      setSwitchState(this.switches[key], settings[key]);
    }

    const blurChoice = blurChoiceFromSetting(settings.backdropBlur);
    for (const choice of ['system', 'on', 'off'] as const) {
      this.blurBtns[choice].setAttribute('aria-pressed', blurChoice === choice ? 'true' : 'false');
    }
  }

  private createRowLabel(title: string, hint: string): HTMLDivElement {
    const col = document.createElement('div');
    col.className = 'editor-settings-label';
    const name = document.createElement('span');
    name.className = 'editor-settings-name';
    name.textContent = title;
    const desc = document.createElement('span');
    desc.className = 'editor-settings-hint';
    desc.textContent = hint;
    col.append(name, desc);
    return col;
  }

  private createNumberRow(
    label: string,
    hint: string,
    min: number,
    max: number,
    step: number,
    onDec: () => void,
    onInc: () => void,
    onInputValue: (val: number) => void,
    onCommitRaw: (raw: string) => void,
  ): {
    row: HTMLDivElement;
    decBtn: HTMLButtonElement;
    incBtn: HTMLButtonElement;
    input: HTMLInputElement;
  } {
    const row = document.createElement('div');
    row.className = 'editor-settings-row';
    row.append(this.createRowLabel(label, hint));

    const stepper = document.createElement('div');
    stepper.className = 'editor-settings-stepper';

    const decBtn = document.createElement('button');
    decBtn.type = 'button';
    decBtn.className = 'editor-settings-step-btn';
    decBtn.setAttribute('aria-label', `Decrease ${label.toLowerCase()}`);
    decBtn.textContent = '−';
    decBtn.addEventListener('click', onDec);

    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'editor-settings-number';
    input.setAttribute('aria-label', label);
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.addEventListener('input', () => {
      onInputValue(Number(input.value));
    });
    input.addEventListener('change', () => {
      onCommitRaw(input.value);
    });

    const incBtn = document.createElement('button');
    incBtn.type = 'button';
    incBtn.className = 'editor-settings-step-btn';
    incBtn.setAttribute('aria-label', `Increase ${label.toLowerCase()}`);
    incBtn.textContent = '+';
    incBtn.addEventListener('click', onInc);

    stepper.append(decBtn, input, incBtn);
    row.append(stepper);
    return { row, decBtn, incBtn, input };
  }

  private createSwitchRow(
    parent: HTMLElement,
    key: BooleanSettingKey,
    label: string,
    hint: string,
  ): HTMLButtonElement {
    const row = document.createElement('div');
    row.className = 'editor-settings-row';
    row.append(this.createRowLabel(label, hint));

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'editor-settings-switch';
    btn.setAttribute('role', 'switch');
    btn.setAttribute('aria-label', label);
    btn.addEventListener('click', () => {
      const next = !getDeviceSettings()[key];
      updateDeviceSettings({ [key]: next });
    });

    row.append(btn);
    parent.append(row);
    return btn;
  }

  private createBlurRow(): {
    row: HTMLDivElement;
    buttons: Record<BlurChoice, HTMLButtonElement>;
  } {
    const row = document.createElement('div');
    row.className = 'editor-settings-row';
    row.append(this.createRowLabel('Backdrop blur', 'Blur behind translucent floats'));

    const group = document.createElement('div');
    group.className = 'editor-settings-segment';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', 'Backdrop blur');

    const labels: Record<BlurChoice, string> = {
      system: 'System',
      on: 'On',
      off: 'Off',
    };
    const buttons = {} as Record<BlurChoice, HTMLButtonElement>;
    for (const choice of ['system', 'on', 'off'] as const) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'editor-settings-seg-btn';
      btn.textContent = labels[choice];
      btn.addEventListener('click', () => {
        updateDeviceSettings({ backdropBlur: blurSettingFromChoice(choice) });
      });
      group.append(btn);
      buttons[choice] = btn;
    }

    row.append(group);
    return { row, buttons };
  }
}
