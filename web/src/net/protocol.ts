export {
  FILES_ROUTE,
  FILES_SEARCH_ROUTE,
  IMAGE_ACTION_CLEAR,
  IMAGE_ACTION_PLACE,
  IMAGE_ACTION_SYNC,
  IMAGE_ACTION_UPDATE,
  IMAGES_ROUTE,
  NOTIFY_CLIPBOARD_SET,
  NOTIFY_IMAGE,
  NOTIFY_PREVIEW,
  NOTIFY_SHADOW_SYNC,
  NOTIFY_SPLIT_ZOOM,
  NVIM_INPUT_MOUSE,
  PREVIEW_ASSET_ROUTE,
  PREVIEW_CONTENT_ROUTE,
  PREVIEW_EVENT_CHANGE,
  PREVIEW_EVENT_SAVE,
  PREVIEW_EVENTS_ROUTE,
  PREVIEW_PAGE_PREFIX,
  REDRAW_METHOD,
  REQUEST_CLIPBOARD_GET,
  RPC_NOTIFICATION,
  RPC_REQUEST,
  RPC_RESPONSE,
  SESSIONS_ROUTE,
  SETTINGS_ROUTE,
  SHADOW_FRAME_ACK,
  SHADOW_FRAME_CURSOR,
  SHADOW_FRAME_KEYMAP,
  SHADOW_FRAME_LINE_DELTA,
  SHADOW_FRAME_SNAPSHOT,
  type FileBreadcrumb,
  type FileEntry,
  type FileEntryKind,
  type FileListResponse,
  type FileSearchHit,
  type FileSearchResponse,
  type ImageAction,
  type ImageAnchor,
  type ImageFit,
  type ImageNotificationPayload,
  type OpenInSessionRequest,
  type PreviewEventKind,
  type SessionBufferInfo,
  type SessionBuffersResponse,
  type ShadowAck,
  type ShadowCursor,
  type ShadowCursorUpdate,
  type ShadowKeymapEntry,
  type ShadowKeymapSnapshot,
  type ShadowLineDelta,
  type ShadowSnapshot,
  type ShadowSyncFrame,
  type SplitZoomNotificationPayload,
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
  type SplitZoomNotificationPayload,
} from './protocol.generated';

export interface ClipboardSetPayload {
  register: string;
  lines: string[];
  regtype: string;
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

export function parseSplitZoomPayload(params: unknown[]): SplitZoomNotificationPayload | null {
  const first = params[0];
  if (!first || typeof first !== 'object') {
    return null;
  }
  const record = first as Record<string, unknown>;
  if (typeof record.zoomed !== 'boolean') {
    return null;
  }
  const tabpage = asFiniteNumber(record.tabpage) ?? 0;
  const win_id = asFiniteNumber(record.win_id) ?? 0;
  return {
    zoomed: record.zoomed,
    tabpage,
    win_id,
  };
}
