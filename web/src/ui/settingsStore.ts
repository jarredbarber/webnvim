export const MIN_FONT_SIZE = 8;
export const MAX_FONT_SIZE = 72;
export const DEFAULT_FONT_SIZE = 14;
export const MIN_LINE_HEIGHT = 1.0;
export const MAX_LINE_HEIGHT = 2.5;
export const DEFAULT_LINE_HEIGHT = 1.25;

export interface DeviceSettings {
  clipboardSync: boolean;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  smoothScroll: boolean;
  cursorAnimation: boolean;
  backdropBlur: boolean;
}

export function createDefaultDeviceSettings(): DeviceSettings {
  return {
    clipboardSync: true,
    fontFamily: 'JetBrains Mono',
    fontSize: DEFAULT_FONT_SIZE,
    lineHeight: DEFAULT_LINE_HEIGHT,
    smoothScroll: true,
    cursorAnimation: false,
    backdropBlur: true,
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

function isNonEmptyString(value: string): boolean {
  return value.trim().length > 0;
}

function isValidFontSize(size: number): boolean {
  return Number.isFinite(size) && size >= MIN_FONT_SIZE && size <= MAX_FONT_SIZE;
}

function isValidLineHeight(lineHeight: number): boolean {
  return Number.isFinite(lineHeight) && lineHeight >= MIN_LINE_HEIGHT && lineHeight <= MAX_LINE_HEIGHT;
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
    lineHeight: Number(settings.lineHeight),
    smoothScroll: Boolean(settings.smoothScroll),
    cursorAnimation: Boolean(settings.cursorAnimation),
    backdropBlur: Boolean(settings.backdropBlur),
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

  if (!isValidLineHeight(settings.lineHeight)) {
    errors.push(`Line height must be between ${MIN_LINE_HEIGHT} and ${MAX_LINE_HEIGHT}.`);
  }

  return errors;
}

export function parseLuaSettingsNotification(params: unknown[]): DeviceSettings | null {
  const raw = params[0];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;
  const defaults = createDefaultDeviceSettings();

  const rawFontFamily = record.font_family ?? record.fontFamily;
  const fontFamily =
    typeof rawFontFamily === 'string' && isNonEmptyString(rawFontFamily)
      ? rawFontFamily.trim()
      : defaults.fontFamily;

  const rawFontSize = record.font_size ?? record.fontSize;
  const fontSize =
    typeof rawFontSize === 'number' && Number.isFinite(rawFontSize)
      ? clampFontSize(rawFontSize)
      : defaults.fontSize;

  const rawLineHeight = record.line_height ?? record.lineHeight;
  const lineHeight =
    typeof rawLineHeight === 'number' && Number.isFinite(rawLineHeight)
      ? clampLineHeight(rawLineHeight)
      : defaults.lineHeight;

  const rawSmoothScroll = record.smooth_scroll ?? record.smoothScroll;
  const smoothScroll =
    typeof rawSmoothScroll === 'boolean' ? rawSmoothScroll : defaults.smoothScroll;

  const rawCursorAnimation = record.cursor_animation ?? record.cursorAnimation;
  const cursorAnimation =
    typeof rawCursorAnimation === 'boolean' ? rawCursorAnimation : defaults.cursorAnimation;

  const rawClipboardSync = record.clipboard_sync ?? record.clipboardSync;
  const clipboardSync =
    typeof rawClipboardSync === 'boolean' ? rawClipboardSync : defaults.clipboardSync;

  const rawBackdropBlur = record.backdrop_blur ?? record.backdropBlur;
  const backdropBlur =
    typeof rawBackdropBlur === 'boolean' ? rawBackdropBlur : defaults.backdropBlur;

  return {
    clipboardSync,
    fontFamily,
    fontSize,
    lineHeight,
    smoothScroll,
    cursorAnimation,
    backdropBlur,
  };
}

let cachedDeviceSettings: DeviceSettings = createDefaultDeviceSettings();
const deviceListeners = new Set<(settings: DeviceSettings) => void>();

export function loadDeviceSettings(): DeviceSettings {
  cachedDeviceSettings = { ...cachedDeviceSettings };
  return { ...cachedDeviceSettings };
}

export function getDeviceSettings(): DeviceSettings {
  return { ...cachedDeviceSettings };
}

export function resetDeviceSettings(): DeviceSettings {
  cachedDeviceSettings = createDefaultDeviceSettings();
  const snapshot = { ...cachedDeviceSettings };
  for (const listener of deviceListeners) {
    listener(snapshot);
  }
  return snapshot;
}

export function saveDeviceSettings(next: DeviceSettings): DeviceSettings {
  const normalized = normalizeDeviceSettings(next);
  const errors = validateDeviceSettings(normalized);
  if (errors.length > 0) {
    throw new DeviceSettingsValidationError(errors);
  }

  cachedDeviceSettings = { ...normalized };
  const snapshot = { ...cachedDeviceSettings };
  for (const listener of deviceListeners) {
    listener(snapshot);
  }
  return snapshot;
}

export function subscribeDeviceSettings(
  listener: (settings: DeviceSettings) => void,
): () => void {
  deviceListeners.add(listener);
  return () => {
    deviceListeners.delete(listener);
  };
}
