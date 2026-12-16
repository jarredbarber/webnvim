import { ApiError } from '../net';
import { type ViewHandle } from './router';
import {
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  loadDeviceSettings,
  normalizeDeviceSettings,
  refreshServerSettings,
  saveDeviceSettings,
  updateServerSettings,
  validateDeviceSettings,
  type AccessoryKeyConfig,
  type DeviceSettings,
} from './settingsStore';

function createLabeledInputRow(
  id: string,
  labelText: string,
  type: 'text' | 'number',
  options?: { min?: string; max?: string; step?: string; placeholder?: string },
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

function createToggleRow(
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

export function mountSettingsView(root: HTMLElement): ViewHandle {
  let disposed = false;
  let serverLoaded = false;
  let isLoadingServer = false;
  let isSaving = false;

  const container = document.createElement('div');
  container.className = 'settings-view';

  const shell = document.createElement('main');
  shell.className = 'settings-shell';

  const header = document.createElement('header');
  header.className = 'settings-header';

  const heading = document.createElement('h1');
  heading.textContent = 'webnvim Settings';

  const backLink = document.createElement('a');
  backLink.href = '/';
  backLink.dataset.link = 'true';
  backLink.id = 'nav-editor-link';
  backLink.className = 'btn-secondary nav-btn';
  backLink.textContent = 'Back to Sessions';

  header.append(heading, backLink);

  const errorBanner = document.createElement('div');
  errorBanner.id = 'settings-error';
  errorBanner.className = 'settings-banner settings-banner-error';
  errorBanner.setAttribute('role', 'alert');
  errorBanner.hidden = true;

  const statusBanner = document.createElement('div');
  statusBanner.id = 'settings-status';
  statusBanner.className = 'settings-banner settings-banner-status';
  statusBanner.setAttribute('role', 'status');
  statusBanner.hidden = true;

  const form = document.createElement('form');
  form.id = 'settings-form';
  form.noValidate = true;

  // Server settings section
  const serverSection = document.createElement('section');
  serverSection.className = 'settings-card';
  const serverHeader = document.createElement('div');
  serverHeader.className = 'settings-card-header';
  const serverTitle = document.createElement('h2');
  serverTitle.textContent = 'Server Settings';

  const retryServerBtn = document.createElement('button');
  retryServerBtn.type = 'button';
  retryServerBtn.id = 'retry-server-settings-btn';
  retryServerBtn.className = 'btn-secondary';
  retryServerBtn.textContent = 'Retry';
  retryServerBtn.hidden = true;

  serverHeader.append(serverTitle, retryServerBtn);

  const baseDirField = createLabeledInputRow(
    'setting-default-base-dir',
    'Default Base Directory',
    'text',
    { placeholder: '/path/to/workspace' },
  );
  baseDirField.input.disabled = true;

  const ttlField = createLabeledInputRow(
    'setting-ephemeral-ttl',
    'Ephemeral Session TTL (seconds)',
    'number',
    { min: '1', step: '1', placeholder: '1800' },
  );
  ttlField.input.disabled = true;

  serverSection.append(serverHeader, baseDirField.row, ttlField.row);

  // Device settings section
  const deviceSection = document.createElement('section');
  deviceSection.className = 'settings-card';
  const deviceTitle = document.createElement('h2');
  deviceTitle.textContent = 'Device Settings';

  const initialDevice = loadDeviceSettings();

  const clipboardToggle = createToggleRow(
    'setting-clipboard-sync',
    'OS Clipboard Sync',
    'Sync Neovim yank/paste registers with the browser clipboard.',
  );
  clipboardToggle.input.checked = initialDevice.clipboardSync;

  const fontFamilyField = createLabeledInputRow(
    'setting-font-family',
    'Font Family',
    'text',
    { placeholder: 'JetBrains Mono' },
  );
  fontFamilyField.input.value = initialDevice.fontFamily;

  const fontSizeField = createLabeledInputRow(
    'setting-font-size',
    `Font Size (${MIN_FONT_SIZE}–${MAX_FONT_SIZE} px)`,
    'number',
    { min: String(MIN_FONT_SIZE), max: String(MAX_FONT_SIZE), step: '1' },
  );
  fontSizeField.input.value = String(initialDevice.fontSize);

  const smoothScrollToggle = createToggleRow(
    'setting-smooth-scroll',
    'Smooth Scrolling',
    'Animate per-window viewport scroll transitions.',
  );
  smoothScrollToggle.input.checked = initialDevice.smoothScroll;

  const cursorAnimToggle = createToggleRow(
    'setting-cursor-animation',
    'Cursor Animation',
    'Animate cursor movement across the grid.',
  );
  cursorAnimToggle.input.checked = initialDevice.cursorAnimation;

  deviceSection.append(
    deviceTitle,
    clipboardToggle.row,
    fontFamilyField.row,
    fontSizeField.row,
    smoothScrollToggle.row,
    cursorAnimToggle.row,
  );

  // Accessory bar keys section
  const keysSection = document.createElement('section');
  keysSection.className = 'settings-card';
  const keysHeader = document.createElement('div');
  keysHeader.className = 'settings-card-header';
  const keysTitle = document.createElement('h2');
  keysTitle.textContent = 'Mobile Accessory Bar Keys';

  const addKeyBtn = document.createElement('button');
  addKeyBtn.type = 'button';
  addKeyBtn.id = 'add-accessory-key-btn';
  addKeyBtn.className = 'btn-secondary';
  addKeyBtn.textContent = 'Add Key';

  keysHeader.append(keysTitle, addKeyBtn);

  const keysList = document.createElement('div');
  keysList.id = 'accessory-keys-list';
  keysList.className = 'accessory-keys-list';

  const appendAccessoryRow = (entry: AccessoryKeyConfig): void => {
    const row = document.createElement('div');
    row.className = 'accessory-key-row';

    const labelInput = document.createElement('input');
    labelInput.type = 'text';
    labelInput.className = 'accessory-label-input';
    labelInput.placeholder = 'Label';
    labelInput.setAttribute('aria-label', 'Accessory key label');
    labelInput.value = entry.label;

    const keysInput = document.createElement('input');
    keysInput.type = 'text';
    keysInput.className = 'accessory-keys-input';
    keysInput.placeholder = 'Keys (e.g. <Esc>)';
    keysInput.setAttribute('aria-label', 'Accessory key sequence');
    keysInput.value = entry.keys;

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'btn-danger accessory-remove-btn';
    removeBtn.textContent = 'Remove';
    removeBtn.addEventListener('click', () => {
      row.remove();
    });

    row.append(labelInput, keysInput, removeBtn);
    keysList.append(row);
  };

  for (const entry of initialDevice.accessoryKeys) {
    appendAccessoryRow(entry);
  }

  addKeyBtn.addEventListener('click', () => {
    appendAccessoryRow({ label: '', keys: '' });
  });

  keysSection.append(keysHeader, keysList);

  const actions = document.createElement('div');
  actions.className = 'settings-actions';

  const saveBtn = document.createElement('button');
  saveBtn.type = 'submit';
  saveBtn.id = 'save-settings-btn';
  saveBtn.className = 'btn-primary';
  saveBtn.textContent = 'Save Settings';
  saveBtn.disabled = true;

  actions.append(saveBtn);
  form.append(serverSection, deviceSection, keysSection, actions);
  shell.append(header, errorBanner, statusBanner, form);
  container.append(shell);
  root.replaceChildren(container);

  const showError = (messages: string[]): void => {
    statusBanner.hidden = true;
    statusBanner.textContent = '';
    errorBanner.textContent = messages.join(' ');
    errorBanner.hidden = false;
  };

  const showStatus = (message: string): void => {
    errorBanner.hidden = true;
    errorBanner.textContent = '';
    statusBanner.textContent = message;
    statusBanner.hidden = false;
  };

  const clearBanners = (): void => {
    errorBanner.hidden = true;
    errorBanner.textContent = '';
    statusBanner.hidden = true;
    statusBanner.textContent = '';
  };

  const loadServerSettings = async (clearExistingBanners: boolean): Promise<void> => {
    if (disposed || isLoadingServer || isSaving) return;
    isLoadingServer = true;
    retryServerBtn.disabled = true;
    if (clearExistingBanners) {
      clearBanners();
    }
    try {
      const serverSettings = await refreshServerSettings();
      if (disposed) return;
      serverLoaded = true;
      baseDirField.input.value = serverSettings.default_base_dir;
      ttlField.input.value = String(serverSettings.ephemeral_ttl_secs);
      baseDirField.input.disabled = false;
      ttlField.input.disabled = false;
      retryServerBtn.hidden = true;
      retryServerBtn.disabled = false;
      errorBanner.hidden = true;
      errorBanner.textContent = '';
    } catch (err: unknown) {
      if (disposed) return;
      serverLoaded = false;
      baseDirField.input.disabled = true;
      ttlField.input.disabled = true;
      retryServerBtn.hidden = false;
      retryServerBtn.disabled = false;
      const msg = err instanceof Error ? err.message : 'Failed to load server settings.';
      showError([msg]);
    } finally {
      isLoadingServer = false;
      if (!disposed && !isSaving) {
        saveBtn.disabled = false;
      }
    }
  };

  retryServerBtn.addEventListener('click', () => {
    void loadServerSettings(true);
  });

  void loadServerSettings(false);

  const readAccessoryRows = (): AccessoryKeyConfig[] => {
    const rows = keysList.querySelectorAll('.accessory-key-row');
    const entries: AccessoryKeyConfig[] = [];
    rows.forEach((row) => {
      const labelEl = row.querySelector<HTMLInputElement>('.accessory-label-input');
      const keysEl = row.querySelector<HTMLInputElement>('.accessory-keys-input');
      entries.push({
        label: labelEl?.value ?? '',
        keys: keysEl?.value ?? '',
      });
    });
    return entries;
  };

  const onSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    if (disposed || isSaving) {
      return;
    }
    clearBanners();

    const errors: string[] = [];
    let defaultBaseDir = '';
    let ttlValue = 0;

    if (serverLoaded) {
      defaultBaseDir = baseDirField.input.value.trim();
      const ttlRaw = ttlField.input.value.trim();
      ttlValue = Number(ttlRaw);

      if (defaultBaseDir.length === 0) {
        errors.push('Default base directory must not be empty.');
      }
      if (ttlRaw.length === 0 || !Number.isInteger(ttlValue) || ttlValue <= 0) {
        errors.push('Ephemeral session TTL must be a positive whole number of seconds.');
      }
    }

    const fontSizeRaw = fontSizeField.input.value.trim();
    const nextDevice: DeviceSettings = {
      clipboardSync: clipboardToggle.input.checked,
      fontFamily: fontFamilyField.input.value,
      fontSize: fontSizeRaw.length === 0 ? Number.NaN : Number(fontSizeRaw),
      smoothScroll: smoothScrollToggle.input.checked,
      cursorAnimation: cursorAnimToggle.input.checked,
      accessoryKeys: readAccessoryRows(),
    };

    errors.push(...validateDeviceSettings(nextDevice));

    if (errors.length > 0) {
      showError(errors);
      return;
    }

    isSaving = true;
    saveBtn.disabled = true;
    try {
      let savedServer: Awaited<ReturnType<typeof updateServerSettings>> | null = null;
      if (serverLoaded) {
        savedServer = await updateServerSettings({
          default_base_dir: defaultBaseDir,
          ephemeral_ttl_secs: ttlValue,
        });
      }
      const savedDevice = saveDeviceSettings(normalizeDeviceSettings(nextDevice));
      if (disposed) return;

      if (savedServer) {
        baseDirField.input.value = savedServer.default_base_dir;
        ttlField.input.value = String(savedServer.ephemeral_ttl_secs);
        showStatus('Settings saved.');
      } else {
        showStatus('Device settings saved (server settings unavailable).');
      }
      fontFamilyField.input.value = savedDevice.fontFamily;
      fontSizeField.input.value = String(savedDevice.fontSize);
    } catch (err: unknown) {
      if (disposed) return;
      const msg =
        err instanceof ApiError || err instanceof Error
          ? err.message
          : 'Failed to save settings.';
      showError([msg]);
    } finally {
      isSaving = false;
      if (!disposed) {
        saveBtn.disabled = false;
      }
    }
  };

  form.addEventListener('submit', (event) => {
    void onSubmit(event);
  });

  return {
    dispose: () => {
      disposed = true;
    },
  };
}
