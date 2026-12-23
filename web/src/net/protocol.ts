export {
  FS_ROUTE_PREFIX,
  NOTIFY_CLIPBOARD_SET,
  NOTIFY_IMAGE,
  NOTIFY_PREVIEW,
  NVIM_INPUT_MOUSE,
  NVIM_PASTE,
  REDRAW_METHOD,
  REQUEST_CLIPBOARD_GET,
  RPC_NOTIFICATION,
  RPC_REQUEST,
  RPC_RESPONSE,
} from './protocol.generated';

export interface ClipboardSetPayload {
  register: string;
  lines: string[];
  regtype: string;
}

export type ClipboardGetResult = [string[], string];

export const EMPTY_CLIPBOARD_RESULT: ClipboardGetResult = [[], 'v'];
export const NOTIFY_SETTINGS = 'webnvim_settings';
export const NOTIFY_UNSAVED_STATE = 'webnvim_unsaved_state';

export interface UnsavedStatePayload {
  hasUnsaved: boolean;
}

export function parseUnsavedStatePayload(params: unknown[]): UnsavedStatePayload | null {
  const first = params[0];
  if (typeof first === 'boolean') {
    return { hasUnsaved: first };
  }
  if (!first || typeof first !== 'object') {
    return null;
  }
  const record = first as Record<string, unknown>;
  const raw = record.has_unsaved ?? record.hasUnsaved;
  if (typeof raw !== 'boolean') {
    return null;
  }
  return { hasUnsaved: raw };
}

export interface ImagePayload {
  id: number;
  path: string;
  maxCols: number;
  maxRows: number;
  /** Cells that one placeholder covers: 2 with `ambiwidth=double`. */
  cellSpan: number;
}

export function parseImagePayload(params: unknown[]): ImagePayload | null {
  const first = params[0];
  if (!first || typeof first !== 'object') {
    return null;
  }
  const { id, path, max_cols, max_rows, cell_span } = first as Record<string, unknown>;
  if (
    typeof id !== 'number' ||
    typeof path !== 'string' ||
    typeof max_cols !== 'number' ||
    typeof max_rows !== 'number' ||
    typeof cell_span !== 'number'
  ) {
    return null;
  }
  return { id, path, maxCols: max_cols, maxRows: max_rows, cellSpan: cell_span };
}

export type PreviewPayload =
  | { open: false }
  | {
      open: true;
      path: string;
      filetype: 'markdown' | 'html';
      text: string;
      cursorLine: number | null;
    };

export function parsePreviewPayload(params: unknown[]): PreviewPayload | null {
  const first = params[0];
  if (!first || typeof first !== 'object') {
    return null;
  }
  const record = first as Record<string, unknown>;
  if (record.open === false) {
    return { open: false };
  }
  const { path, filetype, text, cursor_line: line } = record;
  if (
    record.open !== true ||
    typeof path !== 'string' ||
    typeof text !== 'string' ||
    (filetype !== 'markdown' && filetype !== 'html')
  ) {
    return null;
  }
  return { open: true, path, filetype, text, cursorLine: typeof line === 'number' ? line : null };
}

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

export function normalizeClipboardText(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

export function clipboardLinesToText(lines: readonly string[]): string {
  return lines.join('\n');
}

export function textToClipboardPasteResult(text: string): ClipboardGetResult {
  const normalized = normalizeClipboardText(text);
  if (normalized.length === 0) {
    return [[], 'v'];
  }
  const regtype = normalized.endsWith('\n') ? 'V' : 'v';
  return [normalized.split('\n'), regtype];
}
