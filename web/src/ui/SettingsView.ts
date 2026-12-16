import { ApiError, type ServerSettings } from '../net';
import { createAlertBanner, createLabeledInputRow, createToggleRow } from './formControls';
import { type ViewHandle } from './router';
import {
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  loadDeviceSettings,
  normalizeDeviceSettings,
  normalizeServerSettings,
  refreshServerSettings,
  saveDeviceSettings,
  updateServerSettings,
  validateDeviceSettings,
  validateServerSettings,
  type AccessoryKeyConfig,
  type DeviceSettings,
} from './settingsStore';

export interface SettingsFormOptions {
  onSaved?: (result: { device: DeviceSettings; server: ServerSettings | null }) => void;
}

export interface SettingsFormHandle extends ViewHandle {
  reload: () => void;
}

export interface SettingsViewOptions {
  sessionId?: string;
}

export function mountSettingsForm(
  container: HTMLElement,
  options?: SettingsFormOptions,
): SettingsFormHandle {
  let disposed = false;
  let serverLoaded = false;
  let isLoadingServer = false;
  let isSaving = false;

  const errorBanner = createAlertBanner({ id: 'settings-error' });
  const statusBanner = createAlertBanner({ id: 'settings-status', variant: 'status' });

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

  const renderAccessoryRows = (entries: readonly AccessoryKeyConfig[]): void => {
    keysList.replaceChildren();
    for (const entry of entries) {
      appendAccessoryRow(entry);
    }
  };

  renderAccessoryRows(initialDevice.accessoryKeys);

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
  container.replaceChildren(errorBanner.element, statusBanner.element, form);

  const showError = (messages: string[]): void => {
    statusBanner.clear();
    errorBanner.show(messages.join(' '));
  };

  const showStatus = (message: string): void => {
    errorBanner.clear();
    statusBanner.show(message);
  };

  const clearBanners = (): void => {
    errorBanner.clear();
    statusBanner.clear();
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
      errorBanner.clear();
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
    let nextServer: ServerSettings | null = null;

    if (serverLoaded) {
      const ttlRaw = ttlField.input.value.trim();
      nextServer = normalizeServerSettings({
        default_base_dir: baseDirField.input.value,
        ephemeral_ttl_secs: ttlRaw.length === 0 ? Number.NaN : Number(ttlRaw),
      });
      errors.push(...validateServerSettings(nextServer));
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
      if (nextServer) {
        savedServer = await updateServerSettings(nextServer);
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
      options?.onSaved?.({ device: savedDevice, server: savedServer });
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
    reload: () => {
      if (disposed || isSaving) return;
      clearBanners();
      const latestDevice = loadDeviceSettings();
      clipboardToggle.input.checked = latestDevice.clipboardSync;
      fontFamilyField.input.value = latestDevice.fontFamily;
      fontSizeField.input.value = String(latestDevice.fontSize);
      smoothScrollToggle.input.checked = latestDevice.smoothScroll;
      cursorAnimToggle.input.checked = latestDevice.cursorAnimation;
      renderAccessoryRows(latestDevice.accessoryKeys);
      void loadServerSettings(true);
    },
    dispose: () => {
      disposed = true;
    },
  };
}

export function mountSettingsView(
  root: HTMLElement,
  options?: SettingsViewOptions,
): ViewHandle {
  const container = document.createElement('div');
  container.className = 'settings-view';

  const shell = document.createElement('main');
  shell.className = 'settings-shell';

  const header = document.createElement('header');
  header.className = 'settings-header';

  const heading = document.createElement('h1');
  heading.textContent = 'webnvim Settings';

  const nav = document.createElement('nav');
  nav.className = 'landing-nav';
  nav.setAttribute('aria-label', 'Settings navigation');

  const sessionId = options?.sessionId?.trim();
  if (sessionId) {
    const backEditorLink = document.createElement('a');
    backEditorLink.id = 'nav-back-editor-link';
    backEditorLink.href = `/s/${encodeURIComponent(sessionId)}`;
    backEditorLink.dataset.link = 'true';
    backEditorLink.className = 'btn-secondary nav-btn';
    backEditorLink.textContent = 'Back to Editor';
    nav.append(backEditorLink);
  }

  const backLink = document.createElement('a');
  backLink.href = '/';
  backLink.dataset.link = 'true';
  backLink.id = 'nav-editor-link';
  backLink.className = 'btn-secondary nav-btn';
  backLink.textContent = 'Back to Sessions';

  nav.append(backLink);
  header.append(heading, nav);

  const formHost = document.createElement('div');
  formHost.className = 'settings-form-host';
  const formHandle = mountSettingsForm(formHost);

  shell.append(header, formHost);
  container.append(shell);
  root.replaceChildren(container);

  return {
    dispose: () => {
      formHandle.dispose();
    },
  };
}
