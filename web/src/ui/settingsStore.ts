import {
  fetchServerSettings,
  saveServerSettings,
  type ServerSettings,
} from '../net';

export const DEVICE_SETTINGS_STORAGE_KEY = 'webnvim.device_settings.v1';
export const MIN_FONT_SIZE = 8;
export const MAX_FONT_SIZE = 72;
export const DEFAULT_FONT_SIZE = 14;
export const DEFAULT_LINE_HEIGHT = 1.25;

export interface AccessoryKeyConfig {
  label: string;
  keys: string;
}

export interface DeviceSettings {
  clipboardSync: boolean;
  fontFamily: string;
  fontSize: number;
  smoothScroll: boolean;
  cursorAnimation: boolean;
  accessoryKeys: AccessoryKeyConfig[];
}

export const DEFAULT_ACCESSORY_KEYS: AccessoryKeyConfig[] = [
  { label: 'Esc', keys: '<Esc>' },
  { label: 'Tab', keys: '<Tab>' },
  { label: 'Save', keys: ':w<CR>' },
  { label: 'Split', keys: '<C-w>v' },
];

export function createDefaultDeviceSettings(): DeviceSettings {
  return {
    clipboardSync: true,
    fontFamily: 'JetBrains Mono',
    fontSize: DEFAULT_FONT_SIZE,
    smoothScroll: true,
    cursorAnimation: true,
    accessoryKeys: DEFAULT_ACCESSORY_KEYS.map((entry) => ({ ...entry })),
  };
}

export class DeviceSettingsValidationError extends Error {
  readonly errors: string[];

  constructor(errors: string[]) {
    super(errors.join(' '));
    this.name = 'DeviceSettingsValidationError';
    this.errors = errors;
  }
}

export function normalizeDeviceSettings(settings: DeviceSettings): DeviceSettings {
  return {
    clipboardSync: Boolean(settings.clipboardSync),
    fontFamily: settings.fontFamily.trim(),
    fontSize: Number(settings.fontSize),
    smoothScroll: Boolean(settings.smoothScroll),
    cursorAnimation: Boolean(settings.cursorAnimation),
    accessoryKeys: settings.accessoryKeys.map((entry) => ({
      label: entry.label.trim(),
      keys: entry.keys,
    })),
  };
}

export function validateDeviceSettings(settings: DeviceSettings): string[] {
  const errors: string[] = [];

  if (settings.fontFamily.trim().length === 0) {
    errors.push('Font family must not be empty.');
  }

  if (
    !Number.isFinite(settings.fontSize) ||
    settings.fontSize < MIN_FONT_SIZE ||
    settings.fontSize > MAX_FONT_SIZE
  ) {
    errors.push(`Font size must be between ${MIN_FONT_SIZE} and ${MAX_FONT_SIZE} px.`);
  }

  settings.accessoryKeys.forEach((entry, idx) => {
    if (entry.label.trim().length === 0 || entry.keys.length === 0) {
      errors.push(`Accessory key #${idx + 1} requires both a label and a key sequence.`);
    }
  });

  return errors;
}

function getStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function coerceStoredDeviceSettings(raw: unknown): DeviceSettings {
  const defaults = createDefaultDeviceSettings();
  if (!raw || typeof raw !== 'object') {
    return defaults;
  }

  const record = raw as Record<string, unknown>;
  const fontFamily =
    typeof record.fontFamily === 'string' && record.fontFamily.trim().length > 0
      ? record.fontFamily.trim()
      : defaults.fontFamily;

  const fontSize =
    typeof record.fontSize === 'number' &&
    Number.isFinite(record.fontSize) &&
    record.fontSize >= MIN_FONT_SIZE &&
    record.fontSize <= MAX_FONT_SIZE
      ? record.fontSize
      : defaults.fontSize;

  let accessoryKeys = defaults.accessoryKeys;
  if (Array.isArray(record.accessoryKeys)) {
    const validEntries: AccessoryKeyConfig[] = [];
    let allValid = true;
    for (const item of record.accessoryKeys) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as { label?: unknown }).label === 'string' &&
        typeof (item as { keys?: unknown }).keys === 'string'
      ) {
        const label = (item as { label: string }).label.trim();
        const keys = (item as { keys: string }).keys;
        if (label.length > 0 && keys.length > 0) {
          validEntries.push({ label, keys });
          continue;
        }
      }
      allValid = false;
      break;
    }
    if (allValid) {
      accessoryKeys = validEntries;
    }
  }

  return {
    clipboardSync:
      typeof record.clipboardSync === 'boolean' ? record.clipboardSync : defaults.clipboardSync,
    fontFamily,
    fontSize,
    smoothScroll:
      typeof record.smoothScroll === 'boolean' ? record.smoothScroll : defaults.smoothScroll,
    cursorAnimation:
      typeof record.cursorAnimation === 'boolean'
        ? record.cursorAnimation
        : defaults.cursorAnimation,
    accessoryKeys,
  };
}

let cachedDeviceSettings: DeviceSettings | null = null;
const deviceListeners = new Set<(settings: DeviceSettings) => void>();

export function loadDeviceSettings(): DeviceSettings {
  const storage = getStorage();
  if (!storage) {
    cachedDeviceSettings = createDefaultDeviceSettings();
    return cachedDeviceSettings;
  }

  try {
    const raw = storage.getItem(DEVICE_SETTINGS_STORAGE_KEY);
    if (!raw) {
      cachedDeviceSettings = createDefaultDeviceSettings();
      return cachedDeviceSettings;
    }
    cachedDeviceSettings = coerceStoredDeviceSettings(JSON.parse(raw));
    return cachedDeviceSettings;
  } catch {
    cachedDeviceSettings = createDefaultDeviceSettings();
    return cachedDeviceSettings;
  }
}

export function getDeviceSettings(): DeviceSettings {
  return cachedDeviceSettings ?? loadDeviceSettings();
}

export function saveDeviceSettings(next: DeviceSettings): DeviceSettings {
  const normalized = normalizeDeviceSettings(next);
  const errors = validateDeviceSettings(normalized);
  if (errors.length > 0) {
    throw new DeviceSettingsValidationError(errors);
  }

  const storage = getStorage();
  if (storage) {
    storage.setItem(DEVICE_SETTINGS_STORAGE_KEY, JSON.stringify(normalized));
  }
  cachedDeviceSettings = normalized;
  for (const listener of deviceListeners) {
    listener(normalized);
  }
  return normalized;
}

export function subscribeDeviceSettings(
  listener: (settings: DeviceSettings) => void,
): () => void {
  deviceListeners.add(listener);
  return () => {
    deviceListeners.delete(listener);
  };
}

let cachedServerSettings: ServerSettings | null = null;
const serverListeners = new Set<(settings: ServerSettings) => void>();

export function getCachedServerSettings(): ServerSettings | null {
  return cachedServerSettings;
}

export async function refreshServerSettings(): Promise<ServerSettings> {
  const settings = await fetchServerSettings();
  cachedServerSettings = settings;
  for (const listener of serverListeners) {
    listener(settings);
  }
  return settings;
}

export async function updateServerSettings(next: ServerSettings): Promise<ServerSettings> {
  const saved = await saveServerSettings(next);
  cachedServerSettings = saved;
  for (const listener of serverListeners) {
    listener(saved);
  }
  return saved;
}

export function subscribeServerSettings(
  listener: (settings: ServerSettings) => void,
): () => void {
  serverListeners.add(listener);
  return () => {
    serverListeners.delete(listener);
  };
}
