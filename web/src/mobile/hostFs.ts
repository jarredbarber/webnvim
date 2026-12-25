/**
 * Async client for `/api/fs/*` used by `/mobile/`.
 * Shared foundation for the file browser (#481), Markdown preview (#482), and future transport swap (#442).
 */
import { FS_ROUTE_PREFIX } from '../net/protocol';
import { API_HEALTH_ROUTE, type DaemonHealthInfo } from '../net/systemProtocol';
import { SystemProtocolError, SystemWsClient, type SpawnHandle } from '../net/systemWsClient';

const MAX_READ_BYTES = 16 * 1024 * 1024;
/** `DEFAULT_MAX_FILE_BYTES` of the daemon, which refuses a larger write. */
const MAX_COPY_BYTES = 128 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

export interface HostFsStat {
  mode: number;
  size: number;
  mtime_ms: number;
  ino?: number;
  nlink?: number;
}

export interface HostFsDirEntry {
  name: string;
  mode: number;
  rdev: number;
  stat?: HostFsStat;
  link_target?: string;
  target_stat?: HostFsStat;
}

export interface FileSearchCallbacks {
  /** Return `false` to stop scanning early (for example, once a result cap is reached). */
  onPath: (relativePath: string) => boolean;
  onComplete: () => void;
  onRgUnavailable: (message: string) => void;
  onError: (err: Error) => void;
}

export interface FileSearchHandle {
  cancel: () => void;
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
  health(): Promise<DaemonHealthInfo>;
  stat(path: string, follow?: boolean): Promise<HostFsStat>;
  readdir(path: string): Promise<HostFsDirEntry[]>;
  read(path: string, offset?: number, length?: number): Promise<Uint8Array>;
  write(
    path: string,
    data: Uint8Array | string,
    options?: HostFsWriteOptions,
  ): Promise<HostFsWriteResult>;
  mkdir(path: string, mode?: number): Promise<HostFsStat>;
  mknod(path: string, mode?: number): Promise<HostFsStat>;
  rename(oldPath: string, newPath: string, options?: { noReplace?: boolean }): Promise<void>;
  unlink(path: string): Promise<void>;
  rmdir(path: string): Promise<void>;
  saveUniqueCopy(
    filePath: string,
    data: Uint8Array,
    candidateFor: (attempt: number) => string,
  ): Promise<string>;
  duplicateFile(sourcePath: string, destPath: string): Promise<void>;
  searchFiles(
    dir: string,
    options: { hidden: boolean },
    callbacks: FileSearchCallbacks,
  ): FileSearchHandle;
  closeConnections(): void;
}

const MAX_COPY_ATTEMPTS = 100;

export function createHostFs(fetchImpl: typeof fetch = fetch): HostFs {
  let wsClient: SystemWsClient | null = null;

  function ensureWsClient(): SystemWsClient {
    if (!wsClient) {
      wsClient = new SystemWsClient({ autoReconnect: true });
    }
    return wsClient;
  }

  async function request(url: string, init?: RequestInit): Promise<Response> {
    const resp = await fetchImpl(url, { credentials: 'same-origin', ...init });
    if (!resp.ok) {
      throw await parseError(resp);
    }
    return resp;
  }

  async function withTempFile<T>(
    dir: string,
    data: Uint8Array,
    fn: (tmpPath: string) => Promise<T>,
  ): Promise<T> {
    const tmpPath = joinPath(dir, `.webnvim-copy-${crypto.randomUUID()}.tmp`);
    const created = await fs.mknod(tmpPath, 0o100_644);
    try {
      await fs.write(tmpPath, data, { expectMtimeMs: created.mtime_ms });
      return await fn(tmpPath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  async function readAllBytes(path: string, expectedSize?: number): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let offset = 0;
    for (;;) {
      const chunk = await fs.read(path, offset, MAX_READ_BYTES);
      if (chunk.byteLength === 0) break;
      chunks.push(chunk);
      total += chunk.byteLength;
      offset += chunk.byteLength;
      if (chunk.byteLength < MAX_READ_BYTES) break;
      if (expectedSize !== undefined && total >= expectedSize) break;
    }
    if (chunks.length === 1) return chunks[0];
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.byteLength;
    }
    return out;
  }

  const fs: HostFs = {
    async health(): Promise<DaemonHealthInfo> {
      const resp = await request(API_HEALTH_ROUTE);
      return (await resp.json()) as DaemonHealthInfo;
    },

    async stat(path: string, follow = true): Promise<HostFsStat> {
      const qs = new URLSearchParams({ path, follow: follow ? '1' : '0' });
      const resp = await request(`${FS_ROUTE_PREFIX}/stat?${qs}`);
      return (await resp.json()) as HostFsStat;
    },

    async readdir(path: string): Promise<HostFsDirEntry[]> {
      const qs = new URLSearchParams({ path });
      const resp = await request(`${FS_ROUTE_PREFIX}/readdir?${qs}`);
      const body = (await resp.json()) as { entries?: HostFsDirEntry[] };
      return Array.isArray(body.entries) ? body.entries : [];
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

    async mkdir(path: string, mode = 0o755): Promise<HostFsStat> {
      const resp = await request(`${FS_ROUTE_PREFIX}/mkdir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, mode }),
      });
      return (await resp.json()) as HostFsStat;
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

    async rmdir(path: string): Promise<void> {
      const qs = new URLSearchParams({ path });
      await request(`${FS_ROUTE_PREFIX}/rmdir?${qs}`, { method: 'DELETE' });
    },

    async saveUniqueCopy(
      filePath: string,
      data: Uint8Array,
      candidateFor: (attempt: number) => string,
    ): Promise<string> {
      return withTempFile(parentDir(filePath), data, async (tmpPath) => {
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
      });
    },

    async duplicateFile(sourcePath: string, destPath: string): Promise<void> {
      if (sourcePath === destPath) {
        throw new HostFsError(409, 'EEXIST', 'An entry with that name already exists');
      }
      // Fail fast on existing destination (including broken symlinks) before reading source bytes.
      let destExists = false;
      try {
        await fs.stat(destPath, false);
        destExists = true;
      } catch (err) {
        if (!(err instanceof HostFsError) || err.errno !== 'ENOENT') {
          throw err;
        }
      }
      if (destExists) {
        throw new HostFsError(409, 'EEXIST', 'An entry with that name already exists');
      }

      const sourceStat = await fs.stat(sourcePath, true);
      if (sourceStat.size > MAX_COPY_BYTES) {
        throw new HostFsError(413, 'EFBIG', 'File is too large to duplicate');
      }
      const data = await readAllBytes(sourcePath, sourceStat.size);
      await withTempFile(parentDir(destPath), data, async (tmpPath) => {
        await fs.rename(tmpPath, destPath, { noReplace: true });
      });
    },

    searchFiles(
      dir: string,
      options: { hidden: boolean },
      callbacks: FileSearchCallbacks,
    ): FileSearchHandle {
      let cancelled = false;
      let spawnHandle: SpawnHandle | null = null;
      let pending = '';
      const decoder = new TextDecoder('utf-8');

      const cancel = (): void => {
        if (cancelled) return;
        cancelled = true;
        if (spawnHandle) {
          void spawnHandle.kill('SIGTERM').catch(() => undefined);
        }
      };

      const emitChunk = (chunk: Uint8Array): void => {
        if (cancelled) return;
        pending += decoder.decode(chunk, { stream: true });
        let nul = pending.indexOf('\0');
        while (nul !== -1) {
          const rel = pending.slice(0, nul);
          pending = pending.slice(nul + 1);
          if (rel.length > 0) {
            const normalized = rel.startsWith('./') ? rel.slice(2) : rel;
            if (!callbacks.onPath(normalized)) {
              cancel();
              return;
            }
          }
          if (cancelled) return;
          nul = pending.indexOf('\0');
        }
      };

      if (!dir.startsWith('/') || CONTROL_CHAR_RE.test(dir)) {
        queueMicrotask(() => {
          if (!cancelled) {
            callbacks.onError(new Error('Search directory path cannot be used with rg.'));
          }
        });
        return { cancel };
      }

      const args = ['--files', '--null'];
      if (options.hidden) args.push('--hidden', '--glob', '!.git');

      void (async () => {
        try {
          const ws = ensureWsClient();
          await ws.waitUntilOpen();
          if (cancelled) return;

          const handle = ws.spawn(
            {
              command: 'rg',
              args,
              // Pass raw `file://<absolute path>` without percent-encoding: `Uri::parse` does not decode.
              cwd: `file://${dir}`,
              closeStdin: true,
            },
            {
              onStdout: emitChunk,
            },
          );
          spawnHandle = handle;
          handle.exit.catch(() => undefined);

          if (cancelled) {
            void handle.kill('SIGTERM').catch(() => undefined);
            return;
          }

          await handle.started;
          await handle.exit;

          if (cancelled) return;
          pending += decoder.decode();
          if (pending.length > 0) {
            const normalized = pending.startsWith('./') ? pending.slice(2) : pending;
            if (!callbacks.onPath(normalized)) {
              cancel();
              return;
            }
          }
          callbacks.onComplete();
        } catch (err) {
          if (cancelled) return;
          if (err instanceof SystemProtocolError && err.code === 'not_found') {
            callbacks.onRgUnavailable(err.message);
            return;
          }
          callbacks.onError(err instanceof Error ? err : new Error(String(err)));
        }
      })();

      return { cancel };
    },

    closeConnections(): void {
      wsClient?.close();
    },
  };

  return fs;
}
