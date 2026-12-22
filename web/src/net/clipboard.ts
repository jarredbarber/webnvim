import {
  EMPTY_CLIPBOARD_RESULT,
  NOTIFY_CLIPBOARD_SET,
  REQUEST_CLIPBOARD_GET,
  clipboardLinesToText,
  normalizeClipboardText,
  parseClipboardSetPayload,
  textToClipboardPasteResult,
  type ClipboardGetResult,
} from './protocol';

export interface ClipboardApiLike {
  writeText?: (text: string) => Promise<void>;
  readText?: () => Promise<string>;
}

export interface ClipboardBridgeOptions {
  isClipboardSyncEnabled: () => boolean;
  getClipboard?: () => ClipboardApiLike | null | undefined;
}

interface CachedClipboardWrite {
  normalizedText: string;
  regtype: string;
}

function defaultGetClipboard(): ClipboardApiLike | null | undefined {
  return typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
}

/**
 * Handles browser-side OS clipboard synchronization for Neovim `+` and `*` registers,
 * strictly gated by `DeviceSettings.clipboardSync`.
 */
export class ClipboardBridge {
  private readonly isClipboardSyncEnabled: () => boolean;
  private readonly getClipboard: () => ClipboardApiLike | null | undefined;
  private lastWritten: CachedClipboardWrite | null = null;
  private writeGeneration = 0;

  constructor(options: ClipboardBridgeOptions) {
    this.isClipboardSyncEnabled = options.isClipboardSyncEnabled;
    this.getClipboard = options.getClipboard ?? defaultGetClipboard;
  }

  private clearCache(): void {
    this.writeGeneration += 1;
    this.lastWritten = null;
  }

  async handleNotification(method: string, params: unknown[]): Promise<boolean> {
    if (method !== NOTIFY_CLIPBOARD_SET) {
      return false;
    }
    if (!this.isClipboardSyncEnabled()) {
      this.clearCache();
      return true;
    }
    const payload = parseClipboardSetPayload(params);
    if (!payload) {
      this.clearCache();
      return true;
    }
    const clipboard = this.getClipboard();
    if (!clipboard || typeof clipboard.writeText !== 'function') {
      this.clearCache();
      return true;
    }
    const text = clipboardLinesToText(payload.lines);
    const normalizedText = normalizeClipboardText(text);
    this.clearCache();
    const gen = this.writeGeneration;
    try {
      await clipboard.writeText(text);
      if (this.isClipboardSyncEnabled() && gen === this.writeGeneration) {
        this.lastWritten = { normalizedText, regtype: payload.regtype };
      }
    } catch {
      // Ignore permission denial or transient focus errors without disrupting editing
      if (gen === this.writeGeneration || !this.isClipboardSyncEnabled()) {
        this.clearCache();
      }
    }
    return true;
  }

  async handleRequest(method: string, _params?: unknown[]): Promise<ClipboardGetResult | null> {
    if (method !== REQUEST_CLIPBOARD_GET) {
      return null;
    }
    if (!this.isClipboardSyncEnabled()) {
      this.clearCache();
      return EMPTY_CLIPBOARD_RESULT;
    }
    const clipboard = this.getClipboard();
    if (!clipboard || typeof clipboard.readText !== 'function') {
      this.clearCache();
      return EMPTY_CLIPBOARD_RESULT;
    }
    const readGen = this.writeGeneration;
    try {
      const text = await clipboard.readText();
      if (!this.isClipboardSyncEnabled()) {
        this.clearCache();
        return EMPTY_CLIPBOARD_RESULT;
      }
      const normalized = normalizeClipboardText(text);
      if (this.lastWritten !== null && this.lastWritten.normalizedText === normalized) {
        const lines = normalized.length === 0 ? [] : normalized.split('\n');
        return [lines, this.lastWritten.regtype];
      }
      if (this.writeGeneration === readGen) {
        this.clearCache();
      }
      return textToClipboardPasteResult(text);
    } catch {
      if (!this.isClipboardSyncEnabled() || this.writeGeneration === readGen) {
        this.clearCache();
      }
      return EMPTY_CLIPBOARD_RESULT;
    }
  }
}
