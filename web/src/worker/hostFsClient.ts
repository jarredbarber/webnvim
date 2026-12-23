/** Synchronous requests to `/api/fs/*`, and the mapping of their failures to errno numbers. */
import { HOSTFS_ERRNO, isErrnoName } from './errno';

// An append passes on the buffer of the caller of `FS.write`, which in `nvim.js` is an `Int8Array`.
type Body = string | Uint8Array | Int8Array | null;

function parseHostFsErrno(xhr: XMLHttpRequest): number {
  try {
    let text = '';
    if (xhr.responseType === 'arraybuffer' && xhr.response instanceof ArrayBuffer) {
      text = new TextDecoder().decode(new Uint8Array(xhr.response));
    } else if (typeof xhr.responseText === 'string') {
      text = xhr.responseText;
    }
    if (text) {
      const parsed = JSON.parse(text);
      const name: unknown = parsed?.errno;
      if (typeof name === 'string' && isErrnoName(name)) {
        return HOSTFS_ERRNO[name];
      }
    }
  } catch {
    // Fall back to HTTP status mapping
  }
  if (xhr.status === 404) return HOSTFS_ERRNO.ENOENT;
  if (xhr.status === 403) return HOSTFS_ERRNO.EACCES;
  if (xhr.status === 409) return HOSTFS_ERRNO.EEXIST;
  if (xhr.status === 413) return HOSTFS_ERRNO.EFBIG;
  if (xhr.status === 400) return HOSTFS_ERRNO.EINVAL;
  if (xhr.status === 501) return HOSTFS_ERRNO.ENOSYS;
  return HOSTFS_ERRNO.EIO;
}

export class HostFsClient {
  /** `errnoError` makes the error that Emscripten expects from a filesystem. */
  constructor(private readonly errnoError: (errno: number) => Error) {}

  json<T = object>(method: string, url: string, payload?: unknown): T {
    const body = payload !== undefined ? JSON.stringify(payload) : null;
    const xhr = this.send(method, url, body, '');
    if (!xhr.responseText) {
      return {} as T;
    }
    return JSON.parse(xhr.responseText) as T;
  }

  read(path: string, offset: number, length: number): Uint8Array {
    const url =
      `/api/fs/read?path=${encodeURIComponent(path)}` +
      `&offset=${encodeURIComponent(String(offset))}` +
      `&length=${encodeURIComponent(String(length))}`;
    const xhr = this.send('GET', url, null, 'arraybuffer');
    return xhr.response instanceof ArrayBuffer ? new Uint8Array(xhr.response) : new Uint8Array(0);
  }

  /** Returns the new mtime, when the daemon sends one. */
  write(
    path: string,
    payload: Uint8Array | Int8Array,
    { append = false, created = false }: { append?: boolean; created?: boolean },
  ): number | undefined {
    const xhr = this.send(
      'PUT',
      `/api/fs/write?path=${encodeURIComponent(path)}${append ? '&append=1' : ''}${created ? '&created=1' : ''}`,
      payload,
      '',
    );
    try {
      const res = JSON.parse(xhr.responseText || '{}');
      return typeof res.mtime_ms === 'number' ? res.mtime_ms : undefined;
    } catch {
      // The write succeeded. Only its metadata is unreadable.
      return undefined;
    }
  }

  private send(
    method: string,
    url: string,
    body: Body,
    responseType: XMLHttpRequestResponseType,
  ): XMLHttpRequest {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url, false);
    if (responseType) {
      xhr.responseType = responseType;
    }
    if (body !== null) {
      if (body instanceof Uint8Array) {
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      } else if (typeof body === 'string') {
        xhr.setRequestHeader('Content-Type', 'application/json');
      }
    }
    try {
      xhr.send(body as XMLHttpRequestBodyInit | null);
    } catch {
      throw this.errnoError(HOSTFS_ERRNO.EIO);
    }
    if (xhr.status >= 200 && xhr.status < 300) {
      return xhr;
    }
    throw this.errnoError(parseHostFsErrno(xhr));
  }
}
