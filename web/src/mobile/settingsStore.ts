/**
 * Local-only preferences store for `/mobile/` (`localStorage`, never stored on host).
 * `showHidden` and `lastDir` stay in `browserStore.ts` as the single source of truth.
 */
import { normalizeAbsolutePath } from './browserStore';

export type MobileTheme = 'system' | 'light' | 'dark';
export type ResolvedMobileTheme = 'light' | 'dark';
export type StartFolderMode = 'last' | 'fixed';

export interface MobileSettings {
  theme: MobileTheme;
  fontSize: number;
  lineWrap: boolean;
  autocorrect: boolean;
  startFolderMode: StartFolderMode;
  startFolderPath: string;
}

export const MOBILE_SETTINGS_KEY = 'webnvim.mobile.settings.v1';
export const MIN_FONT_SIZE = 12;
export const MAX_FONT_SIZE = 32;
export const DEFAULT_FONT_SIZE = 16;

export const DEFAULT_MOBILE_SETTINGS: MobileSettings = {
  theme: 'system',
  fontSize: DEFAULT_FONT_SIZE,
  lineWrap: true,
  autocorrect: true,
  startFolderMode: 'last',
  startFolderPath: '',
};

export function clampFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_FONT_SIZE;
  return Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, Math.round(value)));
}

export function resolveMobileTheme(
  mode: MobileTheme,
  prefersLight: boolean,
): ResolvedMobileTheme {
  if (mode === 'light' || mode === 'dark') return mode;
  return prefersLight ? 'light' : 'dark';
}

export function sanitizeMobileSettings(raw: unknown): MobileSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_MOBILE_SETTINGS };
  }
  const obj = raw as Record<string, unknown>;

  const theme: MobileTheme =
    obj.theme === 'system' || obj.theme === 'light' || obj.theme === 'dark'
      ? obj.theme
      : DEFAULT_MOBILE_SETTINGS.theme;

  const fontSize =
    typeof obj.fontSize === 'number' && Number.isFinite(obj.fontSize)
      ? clampFontSize(obj.fontSize)
      : DEFAULT_MOBILE_SETTINGS.fontSize;

  const lineWrap =
    typeof obj.lineWrap === 'boolean' ? obj.lineWrap : DEFAULT_MOBILE_SETTINGS.lineWrap;

  const autocorrect =
    typeof obj.autocorrect === 'boolean'
      ? obj.autocorrect
      : DEFAULT_MOBILE_SETTINGS.autocorrect;

  const startFolderMode: StartFolderMode =
    obj.startFolderMode === 'last' || obj.startFolderMode === 'fixed'
      ? obj.startFolderMode
      : DEFAULT_MOBILE_SETTINGS.startFolderMode;

  const rawPath = typeof obj.startFolderPath === 'string' ? obj.startFolderPath.trim() : '';
  const startFolderPath = rawPath.startsWith('/') ? normalizeAbsolutePath(rawPath) : '';

  return {
    theme,
    fontSize,
    lineWrap,
    autocorrect,
    startFolderMode,
    startFolderPath,
  };
}

export function loadMobileSettings(): MobileSettings {
  try {
    const raw = window.localStorage.getItem(MOBILE_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_MOBILE_SETTINGS };
    const parsed: unknown = JSON.parse(raw);
    return sanitizeMobileSettings(parsed);
  } catch {
    return { ...DEFAULT_MOBILE_SETTINGS };
  }
}

export function saveMobileSettings(settings: MobileSettings): MobileSettings {
  const clean = sanitizeMobileSettings(settings);
  try {
    window.localStorage.setItem(MOBILE_SETTINGS_KEY, JSON.stringify(clean));
  } catch {
    // Ignore quota / privacy mode errors.
  }
  return clean;
}
