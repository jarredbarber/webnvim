import {
  EMPTY_CLIPBOARD_RESULT,
  NOTIFY_CLIPBOARD_SET,
  REQUEST_CLIPBOARD_GET,
  clipboardLinesToText,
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

  constructor(options: ClipboardBridgeOptions) {
    this.isClipboardSyncEnabled = options.isClipboardSyncEnabled;
    this.getClipboard = options.getClipboard ?? defaultGetClipboard;
  }

  async handleNotification(method: string, params: unknown[]): Promise<boolean> {
    if (method !== NOTIFY_CLIPBOARD_SET) {
      return false;
    }
    if (!this.isClipboardSyncEnabled()) {
      return true;
    }
    const payload = parseClipboardSetPayload(params);
    if (!payload) {
      return true;
    }
    const clipboard = this.getClipboard();
    if (!clipboard || typeof clipboard.writeText !== 'function') {
      return true;
    }
    try {
      await clipboard.writeText(clipboardLinesToText(payload.lines));
    } catch {
      // Ignore permission denial or transient focus errors without disrupting editing
    }
    return true;
  }

  async handleRequest(method: string): Promise<ClipboardGetResult | null> {
    if (method !== REQUEST_CLIPBOARD_GET) {
      return null;
    }
    if (!this.isClipboardSyncEnabled()) {
      return EMPTY_CLIPBOARD_RESULT;
    }
    const clipboard = this.getClipboard();
    if (!clipboard || typeof clipboard.readText !== 'function') {
      return EMPTY_CLIPBOARD_RESULT;
    }
    try {
      const text = await clipboard.readText();
      return textToClipboardPasteResult(text);
    } catch {
      return EMPTY_CLIPBOARD_RESULT;
    }
  }
}
