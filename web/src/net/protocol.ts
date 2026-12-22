export {
  IMAGE_ACTION_CLEAR,
  IMAGE_ACTION_PLACE,
  IMAGE_ACTION_SYNC,
  IMAGE_ACTION_UPDATE,
  IMAGES_ROUTE,
  NOTIFY_CLIPBOARD_SET,
  NOTIFY_IMAGE,
  NVIM_INPUT_MOUSE,
  REDRAW_METHOD,
  REQUEST_CLIPBOARD_GET,
  RPC_NOTIFICATION,
  RPC_REQUEST,
  RPC_RESPONSE,
  type ImageAction,
  type ImageAnchor,
  type ImageFit,
  type ImageNotificationPayload,
} from './protocol.generated';
import {
  IMAGE_ACTION_CLEAR,
  IMAGE_ACTION_PLACE,
  IMAGE_ACTION_SYNC,
  IMAGE_ACTION_UPDATE,
  type ImageAction,
  type ImageAnchor,
  type ImageFit,
  type ImageNotificationPayload,
} from './protocol.generated';

export interface ClipboardSetPayload {
  register: string;
  lines: string[];
  regtype: string;
}

export type ClipboardGetResult = [string[], string];

export const EMPTY_CLIPBOARD_RESULT: ClipboardGetResult = [[], 'v'];
export const NOTIFY_SETTINGS = 'webnvim_settings';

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

function asFiniteNumber(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val;
  }
  return undefined;
}

function asNonEmptyString(val: unknown): string | undefined {
  if (typeof val === 'string' && val.length > 0) {
    return val;
  }
  return undefined;
}

function parseImageAction(val: unknown): ImageAction | null {
  if (
    val === IMAGE_ACTION_PLACE ||
    val === IMAGE_ACTION_UPDATE ||
    val === IMAGE_ACTION_CLEAR ||
    val === IMAGE_ACTION_SYNC
  ) {
    return val;
  }
  return null;
}

function parseImageAnchor(val: unknown): ImageAnchor | undefined {
  if (val === 'buffer' || val === 'grid') {
    return val;
  }
  return undefined;
}

function parseImageFit(val: unknown): ImageFit | undefined {
  if (val === 'contain' || val === 'fill') {
    return val;
  }
  return undefined;
}

export function parseImageNotificationPayload(params: unknown[]): ImageNotificationPayload | null {
  const first = params[0];
  if (!first || typeof first !== 'object') {
    return null;
  }
  const record = first as Record<string, unknown>;
  const action = parseImageAction(record.action);
  if (!action) {
    return null;
  }

  const payload: ImageNotificationPayload = {
    action,
    image_id: asNonEmptyString(record.image_id),
    grid_id: asFiniteNumber(record.grid_id),
    win_id: asFiniteNumber(record.win_id),
    bufnr: asFiniteNumber(record.bufnr),
    row: asFiniteNumber(record.row),
    col: asFiniteNumber(record.col),
    width: asFiniteNumber(record.width),
    height: asFiniteNumber(record.height),
    pixel_width: asFiniteNumber(record.pixel_width),
    pixel_height: asFiniteNumber(record.pixel_height),
    zindex: asFiniteNumber(record.zindex),
    src: asNonEmptyString(record.src),
    hash: asNonEmptyString(record.hash),
    anchor: parseImageAnchor(record.anchor),
    fit: parseImageFit(record.fit),
    topline: asFiniteNumber(record.topline),
    leftcol: asFiniteNumber(record.leftcol),
    textoff: asFiniteNumber(record.textoff),
  };
  if (action === IMAGE_ACTION_SYNC) {
    payload.placements = Array.isArray(record.placements)
      ? record.placements
          .map((item) => parseImageNotificationPayload([item]))
          .filter(
            (item): item is ImageNotificationPayload =>
              item !== null && item.action !== IMAGE_ACTION_SYNC,
          )
      : [];
  }
  return payload;
}
