export interface LabeledInputOptions {
  min?: string;
  max?: string;
  step?: string;
  placeholder?: string;
}

export function createLabeledInputRow(
  id: string,
  labelText: string,
  type: 'text' | 'number' = 'text',
  options?: LabeledInputOptions,
): { row: HTMLDivElement; input: HTMLInputElement } {
  const row = document.createElement('div');
  row.className = 'settings-field';

  const label = document.createElement('label');
  label.htmlFor = id;
  label.textContent = labelText;

  const input = document.createElement('input');
  input.id = id;
  input.name = id;
  input.type = type;
  if (options?.min) input.min = options.min;
  if (options?.max) input.max = options.max;
  if (options?.step) input.step = options.step;
  if (options?.placeholder) input.placeholder = options.placeholder;

  row.append(label, input);
  return { row, input };
}

export function createToggleRow(
  id: string,
  labelText: string,
  description: string,
): { row: HTMLLabelElement; input: HTMLInputElement } {
  const row = document.createElement('label');
  row.className = 'settings-toggle';
  row.htmlFor = id;

  const textWrap = document.createElement('span');
  textWrap.className = 'settings-toggle-text';

  const title = document.createElement('span');
  title.className = 'settings-toggle-title';
  title.textContent = labelText;

  const hint = document.createElement('span');
  hint.className = 'settings-toggle-hint';
  hint.textContent = description;

  textWrap.append(title, hint);

  const input = document.createElement('input');
  input.id = id;
  input.name = id;
  input.type = 'checkbox';

  row.append(textWrap, input);
  return { row, input };
}

export type AlertBannerVariant = 'error' | 'status';

export interface AlertBannerOptions {
  id?: string;
  extraClass?: string;
  variant?: AlertBannerVariant;
}

export interface AlertBannerHandle {
  element: HTMLDivElement;
  show: (message: string) => void;
  clear: () => void;
}

export function createAlertBanner(options: AlertBannerOptions = {}): AlertBannerHandle {
  const variant = options.variant ?? 'error';
  const baseClass =
    variant === 'status'
      ? 'settings-banner settings-banner-status'
      : 'settings-banner settings-banner-error';

  const element = document.createElement('div');
  element.className = options.extraClass ? `${baseClass} ${options.extraClass}` : baseClass;
  if (options.id) {
    element.id = options.id;
  }
  element.setAttribute('role', variant === 'status' ? 'status' : 'alert');
  element.hidden = true;

  return {
    element,
    show: (message: string) => {
      element.textContent = message;
      element.hidden = false;
    },
    clear: () => {
      element.hidden = true;
      element.textContent = '';
    },
  };
}
