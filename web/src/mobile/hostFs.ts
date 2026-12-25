/**
 * Async client for `/api/fs/*` used by `/mobile/`.
 * Shared foundation for the file browser (#481), Markdown preview (#482), and future transport swap (#442).
 */
import { FS_ROUTE_PREFIX } from '../net/protocol';

export interface HostFsStat {
  mode: number;
  size: number;
  mtime_ms: number;
  ino?: number;
  nlink?: number;
}

export interface HostFsWriteResult {
  mtime_ms: number;
  backup_name?: string;
}

export interface HostFsWriteOptions {
  expectMtimeMs?: number;
  created?: boolean;
}

export class HostFsError extends Error {
  constructor(
    readonly status: number,
    readonly errno: string,
    message: string,
  ) {
    super(message);
    this.name = 'HostFsError';
  }
}

function defaultErrno(status: number): string {
  if (status === 404) return 'ENOENT';
  if (status === 403) return 'EACCES';
  if (status === 409) return 'EEXIST';
  if (status === 413) return 'EFBIG';
  if (status === 400) return 'EINVAL';
  return 'EIO';
}

async function parseError(resp: Response): Promise<HostFsError> {
  try {
    const body = (await resp.json()) as { errno?: unknown; error?: unknown };
    const errno = typeof body.errno === 'string' ? body.errno : defaultErrno(resp.status);
    const message =
      typeof body.error === 'string' && body.error.length > 0
        ? body.error
        : `HTTP ${resp.status}`;
    return new HostFsError(resp.status, errno, message);
  } catch {
    return new HostFsError(resp.status, defaultErrno(resp.status), `HTTP ${resp.status}`);
  }
}

function parentDir(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  if (idx <= 0) return '/';
  return filePath.slice(0, idx);
}

function joinPath(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

export interface HostFs {
  stat(path: string, follow?: boolean): Promise<HostFsStat>;
  read(path: string, offset?: number, length?: number): Promise<Uint8Array>;
  write(
    path: string,
    data: Uint8Array | string,
    options?: HostFsWriteOptions,
  ): Promise<HostFsWriteResult>;
  mknod(path: string, mode?: number): Promise<HostFsStat>;
  rename(oldPath: string, newPath: string, options?: { noReplace?: boolean }): Promise<void>;
  unlink(path: string): Promise<void>;
  saveUniqueCopy(
    filePath: string,
    data: Uint8Array,
    candidateFor: (attempt: number) => string,
  ): Promise<string>;
}

const MAX_COPY_ATTEMPTS = 100;

export function createHostFs(fetchImpl: typeof fetch = fetch): HostFs {
  async function request(url: string, init?: RequestInit): Promise<Response> {
    const resp = await fetchImpl(url, { credentials: 'same-origin', ...init });
    if (!resp.ok) {
      throw await parseError(resp);
    }
    return resp;
  }

  const fs: HostFs = {
    async stat(path: string, follow = true): Promise<HostFsStat> {
      const qs = new URLSearchParams({ path, follow: follow ? '1' : '0' });
      const resp = await request(`${FS_ROUTE_PREFIX}/stat?${qs}`);
      return (await resp.json()) as HostFsStat;
    },

    async read(path: string, offset = 0, length?: number): Promise<Uint8Array> {
      const qs = new URLSearchParams({ path, offset: String(offset) });
      if (length !== undefined) qs.set('length', String(length));
      const resp = await request(`${FS_ROUTE_PREFIX}/read?${qs}`);
      return new Uint8Array(await resp.arrayBuffer());
    },

    async write(
      path: string,
      data: Uint8Array | string,
      options: HostFsWriteOptions = {},
    ): Promise<HostFsWriteResult> {
      const qs = new URLSearchParams({ path });
      if (options.created) qs.set('created', '1');
      if (options.expectMtimeMs !== undefined) {
        qs.set('expect_mtime_ms', String(options.expectMtimeMs));
      }
      const body =
        typeof data === 'string'
          ? new TextEncoder().encode(data)
          : new Uint8Array(data.byteLength);
      if (typeof data !== 'string') {
        body.set(data);
      }
      const resp = await request(`${FS_ROUTE_PREFIX}/write?${qs}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body,
      });
      return (await resp.json()) as HostFsWriteResult;
    },

    async mknod(path: string, mode = 0o100_644): Promise<HostFsStat> {
      const resp = await request(`${FS_ROUTE_PREFIX}/mknod`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, mode }),
      });
      return (await resp.json()) as HostFsStat;
    },

    async rename(
      oldPath: string,
      newPath: string,
      options: { noReplace?: boolean } = {},
    ): Promise<void> {
      await request(`${FS_ROUTE_PREFIX}/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          old_path: oldPath,
          new_path: newPath,
          no_replace: options.noReplace === true,
        }),
      });
    },

    async unlink(path: string): Promise<void> {
      const qs = new URLSearchParams({ path });
      await request(`${FS_ROUTE_PREFIX}/unlink?${qs}`, { method: 'DELETE' });
    },

    async saveUniqueCopy(
      filePath: string,
      data: Uint8Array,
      candidateFor: (attempt: number) => string,
    ): Promise<string> {
      const dir = parentDir(filePath);
      const tmpPath = joinPath(dir, `.webnvim-copy-${crypto.randomUUID()}.tmp`);
      const created = await fs.mknod(tmpPath, 0o100_644);
      try {
        await fs.write(tmpPath, data, { expectMtimeMs: created.mtime_ms });
        for (let attempt = 1; attempt <= MAX_COPY_ATTEMPTS; attempt += 1) {
          const candidate = candidateFor(attempt);
          try {
            await fs.rename(tmpPath, candidate, { noReplace: true });
            return candidate;
          } catch (err) {
            if (err instanceof HostFsError && err.errno === 'EEXIST') continue;
            throw err;
          }
        }
        throw new HostFsError(409, 'EEXIST', 'No unused copy filename is available');
      } catch (err) {
        await fs.unlink(tmpPath).catch(() => undefined);
        throw err;
      }
    },
  };

  return fs;
}
