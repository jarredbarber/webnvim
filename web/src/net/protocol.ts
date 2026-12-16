export const RPC_REQUEST = 0;
export const RPC_RESPONSE = 1;
export const RPC_NOTIFICATION = 2;

export const REDRAW_METHOD = 'redraw';

export const NOTIFY_CLIPBOARD_SET = 'webnvim_clipboard_set';
export const REQUEST_CLIPBOARD_GET = 'webnvim_clipboard_get';
export const NOTIFY_IMAGE = 'webnvim_image';
export const NOTIFY_PREVIEW = 'webnvim_preview';
export const NOTIFY_MODE = 'webnvim_mode';
export const NOTIFY_SPLIT_ZOOM = 'webnvim_split_zoom';

export interface ClipboardSetPayload {
  register: string;
  lines: string[];
  regtype: string;
}

export interface ClipboardGetRequest {
  register: string;
}

export type ClipboardGetResult = [string[], string];

export const EMPTY_CLIPBOARD_RESULT: ClipboardGetResult = [[], 'v'];

export function parseClipboardSetPayload(params: unknown[]): ClipboardSetPayload | null {
  const first = params[0];
  if (!first || typeof first !== 'object') {
    return null;
  }
  const record = first as Record<string, unknown>;
  const register = typeof record.register === 'string' ? record.register : '+';
  const lines = Array.isArray(record.lines)
    ? record.lines.map((line) => (typeof line === 'string' ? line : String(line ?? '')))
    : [];
  const regtype =
    typeof record.regtype === 'string' && record.regtype.length > 0 ? record.regtype : 'v';
  return { register, lines, regtype };
}

export function clipboardLinesToText(lines: readonly string[]): string {
  return lines.join('\n');
}

export function textToClipboardPasteResult(text: string): ClipboardGetResult {
  const normalized = text.replace(/\r\n/g, '\n');
  if (normalized.length === 0) {
    return [[], 'v'];
  }
  const regtype = normalized.endsWith('\n') ? 'V' : 'v';
  return [normalized.split('\n'), regtype];
}
