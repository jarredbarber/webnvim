export const DEVICE_SETTINGS_STORAGE_KEY = 'webnvim.settings.v1';

export const MIN_FONT_SIZE = 8;
export const MAX_FONT_SIZE = 72;
export const DEFAULT_FONT_SIZE = 14;
export const MIN_LINE_HEIGHT = 1.0;
export const MAX_LINE_HEIGHT = 2.5;
export const DEFAULT_LINE_HEIGHT = 1.25;

export interface DeviceSettings {
  clipboardSync: boolean;
  fontSize: number;
  lineHeight: number;
  smoothScroll: boolean;
  cursorAnimation: boolean;
  /** Undefined when the user did not set it: the renderer then follows the system preference. */
  backdropBlur?: boolean;
  markdownImages: boolean;
  focusCheck: boolean;
}

export function createDefaultDeviceSettings(): DeviceSettings {
  return {
    clipboardSync: true,
    fontSize: DEFAULT_FONT_SIZE,
    lineHeight: DEFAULT_LINE_HEIGHT,
    smoothScroll: true,
    cursorAnimation: false,
    backdropBlur: undefined,
    markdownImages: true,
    focusCheck: true,
  };
}

export function clampFontSize(size: number): number {
  if (!Number.isFinite(size)) {
    return DEFAULT_FONT_SIZE;
  }
  return Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, size));
}

export function clampLineHeight(lineHeight: number): number {
  if (!Number.isFinite(lineHeight)) {
    return DEFAULT_LINE_HEIGHT;
  }
  return Math.max(MIN_LINE_HEIGHT, Math.min(MAX_LINE_HEIGHT, lineHeight));
}

export function sanitizeDeviceSettings(raw: unknown): DeviceSettings {
  const defaults = createDefaultDeviceSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults;
  }

  const record = raw as Record<string, unknown>;

  const fontSize =
    typeof record.fontSize === 'number' && Number.isFinite(record.fontSize)
      ? clampFontSize(record.fontSize)
      : defaults.fontSize;

  const lineHeight =
    typeof record.lineHeight === 'number' && Number.isFinite(record.lineHeight)
      ? clampLineHeight(record.lineHeight)
      : defaults.lineHeight;

  const smoothScroll =
    typeof record.smoothScroll === 'boolean' ? record.smoothScroll : defaults.smoothScroll;

  const cursorAnimation =
    typeof record.cursorAnimation === 'boolean'
      ? record.cursorAnimation
      : defaults.cursorAnimation;

  const clipboardSync =
    typeof record.clipboardSync === 'boolean' ? record.clipboardSync : defaults.clipboardSync;

  const backdropBlur =
    typeof record.backdropBlur === 'boolean' ? record.backdropBlur : undefined;

  const markdownImages =
    typeof record.markdownImages === 'boolean'
      ? record.markdownImages
      : defaults.markdownImages;

  const focusCheck =
    typeof record.focusCheck === 'boolean' ? record.focusCheck : defaults.focusCheck;

  return {
    clipboardSync,
    fontSize,
    lineHeight,
    smoothScroll,
    cursorAnimation,
    backdropBlur,
    markdownImages,
    focusCheck,
  };
}

function readStorage(): DeviceSettings {
  try {
    const storage = typeof window !== 'undefined' ? window.localStorage : undefined;
    const raw = storage?.getItem(DEVICE_SETTINGS_STORAGE_KEY);
    if (!raw) {
      return createDefaultDeviceSettings();
    }
    return sanitizeDeviceSettings(JSON.parse(raw));
  } catch {
    return createDefaultDeviceSettings();
  }
}

function writeStorage(settings: DeviceSettings): void {
  try {
    const storage = typeof window !== 'undefined' ? window.localStorage : undefined;
    storage?.setItem(DEVICE_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore quota or privacy-mode storage errors.
  }
}

function removeStorage(): void {
  try {
    const storage = typeof window !== 'undefined' ? window.localStorage : undefined;
    storage?.removeItem(DEVICE_SETTINGS_STORAGE_KEY);
  } catch {
    // Ignore privacy-mode storage errors.
  }
}

let cachedDeviceSettings: DeviceSettings = readStorage();
const deviceListeners = new Set<(settings: DeviceSettings) => void>();

function notifyListeners(): DeviceSettings {
  const snapshot = { ...cachedDeviceSettings };
  for (const listener of deviceListeners) {
    listener(snapshot);
  }
  return snapshot;
}

export function loadDeviceSettings(): DeviceSettings {
  cachedDeviceSettings = readStorage();
  return { ...cachedDeviceSettings };
}

export function getDeviceSettings(): DeviceSettings {
  return { ...cachedDeviceSettings };
}

export function saveDeviceSettings(next: DeviceSettings): DeviceSettings {
  cachedDeviceSettings = sanitizeDeviceSettings(next);
  writeStorage(cachedDeviceSettings);
  return notifyListeners();
}

export function updateDeviceSettings(patch: Partial<DeviceSettings>): DeviceSettings {
  return saveDeviceSettings({ ...cachedDeviceSettings, ...patch });
}

export function resetDeviceSettings(): DeviceSettings {
  cachedDeviceSettings = createDefaultDeviceSettings();
  removeStorage();
  return notifyListeners();
}

export function subscribeDeviceSettings(
  listener: (settings: DeviceSettings) => void,
): () => void {
  deviceListeners.add(listener);
  return () => {
    deviceListeners.delete(listener);
  };
}
