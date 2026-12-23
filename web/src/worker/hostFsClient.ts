/** Synchronous requests to `/api/fs/*`, and the mapping of their failures to errno numbers. */
import { HOSTFS_ERRNO, isErrnoName } from './errno';
import { namedEntries, type HostDirEntry, type HostStat } from './hostFsCache';

// An append passes on the buffer of the caller of `FS.write`, which in `nvim.js` is an `Int8Array`.
type Body = string | Uint8Array | Int8Array | null;

interface HostFsErrorInfo {
  errno: number;
  /** The listing of the parent directory, which a failed `stat` can carry. */
  parentEntries?: HostDirEntry[];
}

function parseHostFsError(xhr: XMLHttpRequest): HostFsErrorInfo {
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
        const parentEntries = Array.isArray(parsed.parent_dir)
          ? namedEntries(parsed.parent_dir)
          : undefined;
        return { errno: HOSTFS_ERRNO[name], parentEntries };
      }
    }
  } catch {
    // Fall back to HTTP status mapping
  }
  return { errno: errnoOfStatus(xhr.status) };
}

function errnoOfStatus(status: number): number {
  if (status === 404) return HOSTFS_ERRNO.ENOENT;
  if (status === 403) return HOSTFS_ERRNO.EACCES;
  if (status === 409) return HOSTFS_ERRNO.EEXIST;
  if (status === 413) return HOSTFS_ERRNO.EFBIG;
  if (status === 400) return HOSTFS_ERRNO.EINVAL;
  if (status === 501) return HOSTFS_ERRNO.ENOSYS;
  return HOSTFS_ERRNO.EIO;
}

interface WriteOptions {
  append?: boolean;
  created?: boolean;
  /** The daemon copies the current file there before it writes. */
  backup?: string;
}

/** `free`: no entry, and one can be created. `absent`: no entry. `present`: there is one, or unknown. */
export type SiblingState = 'free' | 'absent' | 'present';

interface WriteResult {
  mtimeMs?: number;
  /** The name of the backup that the daemon made. */
  backupName?: string;
}

export class HostFsClient {
  /** `errnoError` makes the error that Emscripten expects from a filesystem. */
  constructor(private readonly errnoError: (errno: number) => Error) {}

  /**
   * `onParentListing` gets the listing that can come with an ENOENT. `onSibling` gets what the
   * host has at `path` plus `sibling`, unless `path` is a directory.
   */
  stat(
    path: string,
    follow: boolean,
    sibling: string,
    onParentListing: (entries: HostDirEntry[]) => void,
    onSibling: (state: SiblingState) => void,
  ): HostStat {
    const url =
      `/api/fs/stat?path=${encodeURIComponent(path)}&follow=${follow ? 1 : 0}` +
      `&sibling=${encodeURIComponent(sibling)}`;
    const xhr = this.send('GET', url, null, '', onParentListing);
    const { sibling: state, ...stat } = JSON.parse(xhr.responseText) as HostStat & {
      sibling?: 'free' | 'absent';
    };
    if ((stat.mode & 0o170000) !== 0o040000) onSibling(state ?? 'present');
    return stat;
  }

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

  write(
    path: string,
    payload: Uint8Array | Int8Array,
    { append = false, created = false, backup }: WriteOptions,
  ): WriteResult {
    const xhr = this.send(
      'PUT',
      `/api/fs/write?path=${encodeURIComponent(path)}${append ? '&append=1' : ''}${created ? '&created=1' : ''}` +
        (backup === undefined ? '' : `&backup=${encodeURIComponent(backup)}`),
      payload,
      '',
    );
    try {
      const res = JSON.parse(xhr.responseText || '{}');
      return {
        mtimeMs: typeof res.mtime_ms === 'number' ? res.mtime_ms : undefined,
        backupName: typeof res.backup_name === 'string' ? res.backup_name : undefined,
      };
    } catch {
      // The write succeeded. Only its metadata is unreadable.
      return {};
    }
  }

  private send(
    method: string,
    url: string,
    body: Body,
    responseType: XMLHttpRequestResponseType,
    onParentListing?: (entries: HostDirEntry[]) => void,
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
    const { errno, parentEntries } = parseHostFsError(xhr);
    if (parentEntries) onParentListing?.(parentEntries);
    throw this.errnoError(errno);
  }
}
