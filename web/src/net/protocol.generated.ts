// Generated from crates/webnvim-protocol/src/lib.rs; verified by `cargo test -p webnvim-protocol`.
export const RPC_REQUEST = 0;
export const RPC_RESPONSE = 1;
export const RPC_NOTIFICATION = 2;
export const NVIM_INPUT_MOUSE = 'nvim_input_mouse';
export const REDRAW_METHOD = 'redraw';
export const IMAGES_ROUTE = '/api/images';
export const NOTIFY_CLIPBOARD_SET = 'webnvim_clipboard_set';
export const NOTIFY_IMAGE = 'webnvim_image';
export const REQUEST_CLIPBOARD_GET = 'webnvim_clipboard_get';
export const IMAGE_ACTION_PLACE = 'place';
export const IMAGE_ACTION_UPDATE = 'update';
export const IMAGE_ACTION_CLEAR = 'clear';
export const IMAGE_ACTION_SYNC = 'sync';

export type ImageAction =
  | typeof IMAGE_ACTION_PLACE
  | typeof IMAGE_ACTION_UPDATE
  | typeof IMAGE_ACTION_CLEAR
  | typeof IMAGE_ACTION_SYNC;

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
