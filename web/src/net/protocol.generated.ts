// Generated from crates/webnvim-protocol/src/lib.rs; verified by `cargo test -p webnvim-protocol`.
export const RPC_REQUEST = 0;
export const RPC_RESPONSE = 1;
export const RPC_NOTIFICATION = 2;
export const NVIM_INPUT_MOUSE = 'nvim_input_mouse';
export const REDRAW_METHOD = 'redraw';
export const SETTINGS_ROUTE = '/api/settings';
export const SESSIONS_ROUTE = '/api/sessions';
export const IMAGES_ROUTE = '/api/images';
export const FILES_ROUTE = '/api/files';
export const FILES_SEARCH_ROUTE = '/api/files/search';
export const PREVIEW_PAGE_PREFIX = '/p';
export const PREVIEW_CONTENT_ROUTE = '/api/preview/content';
export const PREVIEW_ASSET_ROUTE = '/api/preview/asset';
export const PREVIEW_EVENTS_ROUTE = '/api/preview/events';
export const NOTIFY_CLIPBOARD_SET = 'webnvim_clipboard_set';
export const NOTIFY_IMAGE = 'webnvim_image';
export const NOTIFY_PREVIEW = 'webnvim_preview';
export const NOTIFY_SPLIT_ZOOM = 'webnvim_split_zoom';
export const NOTIFY_BUF_SYNC = 'webnvim_buf_sync';
export const REQUEST_CLIPBOARD_GET = 'webnvim_clipboard_get';
export const BUF_SYNC_ACTION_SNAPSHOT = 'snapshot';
export const BUF_SYNC_ACTION_LINES = 'lines';
export const BUF_SYNC_ACTION_DETACH = 'detach';
export const BUF_SYNC_ACTION_RESYNC = 'resync';
export const IMAGE_ACTION_PLACE = 'place';
export const IMAGE_ACTION_UPDATE = 'update';
export const IMAGE_ACTION_CLEAR = 'clear';
export const IMAGE_ACTION_SYNC = 'sync';
export const PREVIEW_EVENT_CHANGE = 'change';
export const PREVIEW_EVENT_SAVE = 'save';

export type ImageAction =
  | typeof IMAGE_ACTION_PLACE
  | typeof IMAGE_ACTION_UPDATE
  | typeof IMAGE_ACTION_CLEAR
  | typeof IMAGE_ACTION_SYNC;

export type PreviewEventKind =
  | typeof PREVIEW_EVENT_CHANGE
  | typeof PREVIEW_EVENT_SAVE;

export type BufSyncAction =
  | typeof BUF_SYNC_ACTION_SNAPSHOT
  | typeof BUF_SYNC_ACTION_LINES
  | typeof BUF_SYNC_ACTION_DETACH
  | typeof BUF_SYNC_ACTION_RESYNC;

export interface BufSyncNotificationPayload {
  action: BufSyncAction;
  bufnr: number;
  changedtick?: number;
  expected_changedtick?: number;
  first_line?: number;
  last_line?: number;
  new_last_line?: number;
  lines?: string[];
  origin_client_id?: string;
  edit_seq?: number;
  reason?: string;
  name?: string;
  filetype?: string;
  modified?: boolean;
  readonly?: boolean;
  eol?: boolean;
  fileformat?: string;
}

export interface BufSyncTextEdit {
  start_row: number;
  start_col?: number;
  end_row: number;
  end_col?: number;
  replacement: string[];
}

export interface BufSyncApplyEditsRequest {
  bufnr: number;
  changedtick: number;
  origin_client_id: string;
  edit_seq: number;
  edits: BufSyncTextEdit[];
}

export interface BufSyncApplyEditsResult {
  ok: boolean;
  bufnr: number;
  changedtick: number;
  resync?: boolean;
  reason?: string;
  snapshot?: BufSyncNotificationPayload;
}

export type ImageAnchor = 'buffer' | 'grid';
export type ImageFit = 'contain' | 'fill';

export interface ImageNotificationPayload {
  action: ImageAction;
  image_id?: string;
  grid_id?: number;
  win_id?: number;
  bufnr?: number;
  row?: number;
  col?: number;
  width?: number;
  height?: number;
  pixel_width?: number;
  pixel_height?: number;
  zindex?: number;
  src?: string;
  hash?: string;
  anchor?: ImageAnchor;
  fit?: ImageFit;
  topline?: number;
  leftcol?: number;
  textoff?: number;
  placements?: ImageNotificationPayload[];
}

export type FileEntryKind = 'directory' | 'file';

export interface FileBreadcrumb {
  name: string;
  path: string;
}

export interface FileEntry {
  name: string;
  path: string;
  kind: FileEntryKind;
  is_dir: boolean;
  size?: number;
  modified_at?: number;
}

export interface FileListResponse {
  root: string;
  path: string;
  breadcrumbs: FileBreadcrumb[];
  entries: FileEntry[];
}

export interface FileSearchHit {
  name: string;
  path: string;
  score: number;
  positions: number[];
  size?: number;
  modified_at?: number;
}

export interface FileSearchResponse {
  root: string;
  query: string;
  truncated: boolean;
  hits: FileSearchHit[];
}

export interface SessionBufferInfo {
  bufnr: number;
  name: string;
  display_path: string;
  rel_path?: string;
  listed: boolean;
  loaded: boolean;
  modified: boolean;
  current: boolean;
}

export interface SessionBuffersResponse {
  session_id: string;
  buffers: SessionBufferInfo[];
}

export interface OpenInSessionRequest {
  path?: string;
  bufnr?: number;
}

export interface SplitZoomNotificationPayload {
  zoomed: boolean;
  tabpage: number;
  win_id: number;
}
