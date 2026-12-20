import { decode, encode } from '@msgpack/msgpack';
import {
  REDRAW_METHOD,
  RPC_NOTIFICATION,
  RPC_REQUEST,
  RPC_RESPONSE,
} from '../net/protocol';

export interface MsgpackRpcHandlers {
  onResponse?: (msgid: number, error: unknown, result: unknown) => void;
  onNotification?: (method: string, params: unknown[], rawFrame: Uint8Array) => void;
  onRequest?: (msgid: number, method: string, params: unknown[], rawFrame: Uint8Array) => void;
  onRedrawFrame?: (rawFrame: Uint8Array, params: unknown[]) => void;
  onDecodeError?: (error: unknown, rawFrame: Uint8Array) => void;
}

function readU16BE(buf: Uint8Array, pos: number): number {
  return (buf[pos] << 8) | buf[pos + 1];
}

function readU32BE(buf: Uint8Array, pos: number): number {
  return ((buf[pos] << 24) | (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3]) >>> 0;
}

/**
 * Returns the byte offset immediately after one complete Msgpack value starting at `start`,
 * or `-1` if `buf` does not yet contain a complete frame.
 */
export function findMsgpackFrameEnd(buf: Uint8Array, start = 0): number {
  let pos = start;
  let itemsRemaining = 1;

  while (itemsRemaining > 0) {
    if (pos >= buf.length) {
      return -1;
    }
    const b = buf[pos++];
    itemsRemaining -= 1;

    if (b <= 0x7f || b >= 0xe0) {
      continue;
    }
    if (b >= 0x80 && b <= 0x8f) {
      itemsRemaining += (b & 0x0f) * 2;
      continue;
    }
    if (b >= 0x90 && b <= 0x9f) {
      itemsRemaining += b & 0x0f;
      continue;
    }
    if (b >= 0xa0 && b <= 0xbf) {
      pos += b & 0x1f;
      if (pos > buf.length) return -1;
      continue;
    }

    switch (b) {
      case 0xc0:
      case 0xc2:
      case 0xc3:
        break;
      case 0xc1:
        throw new Error('Invalid Msgpack never-used byte 0xc1');
      case 0xc4:
      case 0xd9: {
        if (pos + 1 > buf.length) return -1;
        const len = buf[pos];
        pos += 1 + len;
        if (pos > buf.length) return -1;
        break;
      }
      case 0xc5:
      case 0xda: {
        if (pos + 2 > buf.length) return -1;
        const len = readU16BE(buf, pos);
        pos += 2 + len;
        if (pos > buf.length) return -1;
        break;
      }
      case 0xc6:
      case 0xdb: {
        if (pos + 4 > buf.length) return -1;
        const len = readU32BE(buf, pos);
        pos += 4 + len;
        if (pos > buf.length) return -1;
        break;
      }
      case 0xc7: {
        if (pos + 1 > buf.length) return -1;
        const len = buf[pos];
        pos += 2 + len;
        if (pos > buf.length) return -1;
        break;
      }
      case 0xc8: {
        if (pos + 2 > buf.length) return -1;
        const len = readU16BE(buf, pos);
        pos += 3 + len;
        if (pos > buf.length) return -1;
        break;
      }
      case 0xc9: {
        if (pos + 4 > buf.length) return -1;
        const len = readU32BE(buf, pos);
        pos += 5 + len;
        if (pos > buf.length) return -1;
        break;
      }
      case 0xca:
      case 0xce:
      case 0xd2:
        pos += 4;
        if (pos > buf.length) return -1;
        break;
      case 0xcb:
      case 0xcf:
      case 0xd3:
        pos += 8;
        if (pos > buf.length) return -1;
        break;
      case 0xcc:
      case 0xd0:
        pos += 1;
        if (pos > buf.length) return -1;
        break;
      case 0xcd:
      case 0xd1:
        pos += 2;
        if (pos > buf.length) return -1;
        break;
      case 0xd4:
        pos += 2;
        if (pos > buf.length) return -1;
        break;
      case 0xd5:
        pos += 3;
        if (pos > buf.length) return -1;
        break;
      case 0xd6:
        pos += 5;
        if (pos > buf.length) return -1;
        break;
      case 0xd7:
        pos += 9;
        if (pos > buf.length) return -1;
        break;
      case 0xd8:
        pos += 17;
        if (pos > buf.length) return -1;
        break;
      case 0xdc: {
        if (pos + 2 > buf.length) return -1;
        const count = readU16BE(buf, pos);
        pos += 2;
        itemsRemaining += count;
        break;
      }
      case 0xdd: {
        if (pos + 4 > buf.length) return -1;
        const count = readU32BE(buf, pos);
        pos += 4;
        itemsRemaining += count;
        break;
      }
      case 0xde: {
        if (pos + 2 > buf.length) return -1;
        const count = readU16BE(buf, pos);
        pos += 2;
        itemsRemaining += count * 2;
        break;
      }
      case 0xdf: {
        if (pos + 4 > buf.length) return -1;
        const count = readU32BE(buf, pos);
        pos += 4;
        itemsRemaining += count * 2;
        break;
      }
      default:
        throw new Error(`Unhandled Msgpack tag: 0x${b.toString(16)}`);
    }
  }

  return pos;
}

export function encodeRpcRequest(msgid: number, method: string, params: unknown[]): Uint8Array {
  return encode([RPC_REQUEST, msgid, method, params]);
}

export function encodeRpcNotification(method: string, params: unknown[]): Uint8Array {
  return encode([RPC_NOTIFICATION, method, params]);
}

export function encodeRpcResponse(msgid: number, error: unknown, result: unknown): Uint8Array {
  return encode([RPC_RESPONSE, msgid, error ?? null, result ?? null]);
}

/**
 * Incremental Msgpack-RPC frame decoder over arbitrary byte chunks (e.g. Neovim WASI stdout).
 */
export class MsgpackRpcStream {
  private pending: Uint8Array = new Uint8Array(0);
  private readonly handlers: MsgpackRpcHandlers;

  constructor(handlers: MsgpackRpcHandlers) {
    this.handlers = handlers;
  }

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) {
      return;
    }

    let buf: Uint8Array;
    if (this.pending.length === 0) {
      buf = chunk;
    } else {
      buf = new Uint8Array(this.pending.length + chunk.length);
      buf.set(this.pending, 0);
      buf.set(chunk, this.pending.length);
    }

    let offset = 0;
    while (offset < buf.length) {
      let frameEnd: number;
      try {
        frameEnd = findMsgpackFrameEnd(buf, offset);
      } catch (err) {
        this.handlers.onDecodeError?.(err, buf.subarray(offset));
        this.pending = new Uint8Array(0);
        return;
      }
      if (frameEnd === -1) {
        break;
      }
      const rawFrame = buf.subarray(offset, frameEnd);
      offset = frameEnd;
      this.dispatchFrame(rawFrame);
    }

    this.pending = offset < buf.length ? buf.slice(offset) : new Uint8Array(0);
  }

  reset(): void {
    this.pending = new Uint8Array(0);
  }

  private dispatchFrame(rawFrame: Uint8Array): void {
    let decoded: unknown;
    try {
      decoded = decode(rawFrame);
    } catch (err) {
      this.handlers.onDecodeError?.(err, rawFrame);
      return;
    }

    if (!Array.isArray(decoded) || decoded.length < 3) {
      return;
    }

    const msgType = decoded[0];
    if (msgType === RPC_RESPONSE && decoded.length >= 4) {
      this.handlers.onResponse?.(Number(decoded[1]), decoded[2], decoded[3]);
      return;
    }
    if (msgType === RPC_NOTIFICATION && typeof decoded[1] === 'string') {
      const method = decoded[1];
      const params = Array.isArray(decoded[2]) ? decoded[2] : [];
      if (method === REDRAW_METHOD && this.handlers.onRedrawFrame) {
        this.handlers.onRedrawFrame(rawFrame, params);
        return;
      }
      this.handlers.onNotification?.(method, params, rawFrame);
      return;
    }
    if (msgType === RPC_REQUEST && decoded.length >= 4) {
      const msgid = Number(decoded[1]);
      const method = String(decoded[2]);
      const params = Array.isArray(decoded[3]) ? decoded[3] : [];
      this.handlers.onRequest?.(msgid, method, params, rawFrame);
    }
  }
}
