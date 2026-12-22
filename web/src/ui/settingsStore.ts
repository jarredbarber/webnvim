export const DEVICE_SETTINGS_STORAGE_KEY = 'webnvim.device_settings.v1';
export const MIN_FONT_SIZE = 8;
export const MAX_FONT_SIZE = 72;
export const DEFAULT_FONT_SIZE = 14;
export const DEFAULT_LINE_HEIGHT = 1.25;

export interface DeviceSettings {
  clipboardSync: boolean;
  fontFamily: string;
  fontSize: number;
  smoothScroll: boolean;
  cursorAnimation: boolean;
}

export function createDefaultDeviceSettings(): DeviceSettings {
  return {
    clipboardSync: true,
    fontFamily: 'JetBrains Mono',
    fontSize: DEFAULT_FONT_SIZE,
    smoothScroll: true,
    cursorAnimation: false,
  };
}

export function clampFontSize(size: number): number {
  if (!Number.isFinite(size)) {
    return DEFAULT_FONT_SIZE;
  }
  return Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, size));
}

function isNonEmptyString(value: string): boolean {
  return value.trim().length > 0;
}

function isValidFontSize(size: number): boolean {
  return Number.isFinite(size) && size >= MIN_FONT_SIZE && size <= MAX_FONT_SIZE;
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
  };
}

export function validateDeviceSettings(settings: DeviceSettings): string[] {
  const errors: string[] = [];

  if (!isNonEmptyString(settings.fontFamily)) {
    errors.push('Font family must not be empty.');
  }

  if (!isValidFontSize(settings.fontSize)) {
    errors.push(`Font size must be between ${MIN_FONT_SIZE} and ${MAX_FONT_SIZE} px.`);
  }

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
    typeof record.fontFamily === 'string' && isNonEmptyString(record.fontFamily)
      ? record.fontFamily.trim()
      : defaults.fontFamily;

  const fontSize =
    typeof record.fontSize === 'number' && isValidFontSize(record.fontSize)
      ? record.fontSize
      : defaults.fontSize;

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
