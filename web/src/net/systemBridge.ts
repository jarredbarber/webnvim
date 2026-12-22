import { parseIdbfsMountSnapshots, type IdbfsMountSnapshot } from './idbfsSync';
import type { BaseRevision, WatchEvent } from './systemProtocol';
import { SystemProtocolError, type ExecHandle, type SystemWsClient } from './systemWsClient';

export const NOTIFY_SYNC_FS = 'webnvim_sync_fs' as const;
export const REQUEST_SYNC_FS = 'webnvim_sync_fs' as const;
export const REQUEST_SYS_WORKSPACE = 'webnvim_sys_workspace' as const;
export const REQUEST_SYS_STAT = 'webnvim_sys_stat' as const;
export const REQUEST_SYS_READ = 'webnvim_sys_read' as const;
export const REQUEST_SYS_WRITE_CAS = 'webnvim_sys_write_cas' as const;
export const REQUEST_SYS_LIST = 'webnvim_sys_list' as const;
export const REQUEST_SYS_RENAME = 'webnvim_sys_rename' as const;
export const REQUEST_SYS_REMOVE = 'webnvim_sys_remove' as const;
export const REQUEST_SYS_SEARCH = 'webnvim_sys_search' as const;
export const REQUEST_SYS_EXEC = 'webnvim_sys_exec' as const;
export const REQUEST_SYS_EXEC_START = 'webnvim_sys_exec_start' as const;
export const REQUEST_SYS_EXEC_CANCEL = 'webnvim_sys_exec_cancel' as const;
export const NOTIFY_SYS_WATCH = 'webnvim_sys_watch' as const;
export const NOTIFY_SYS_UNWATCH = 'webnvim_sys_unwatch' as const;
export const NOTIFY_SYS_LIST = 'webnvim_sys_list' as const;
export const NOTIFY_SYS_SEARCH = 'webnvim_sys_search' as const;
export const NOTIFY_SYS_EXEC_START = 'webnvim_sys_exec_start' as const;
export const NOTIFY_SYS_EXEC_CANCEL = 'webnvim_sys_exec_cancel' as const;

export interface SystemBridgeOptions {
  client: SystemWsClient;
  ensureConnected: () => Promise<void>;
  getWorkspaceRoot: () => Promise<string | null>;
  execLua: (code: string, args: unknown[]) => Promise<unknown>;
  syncFs: (mounts?: IdbfsMountSnapshot[]) => Promise<void>;
}

export interface SystemBridgeRequestResult {
  handled: boolean;
  error?: string;
  result?: unknown;
}

function payloadRecord(params: unknown[]): Record<string, unknown> {
  const first = params[0];
  if (first && typeof first === 'object' && !Array.isArray(first)) {
    return first as Record<string, unknown>;
  }
  return {};
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseBaseRevision(value: unknown): BaseRevision | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const rec = value as Record<string, unknown>;
  if (typeof rec.byte_len === 'number' && typeof rec.sha256 === 'string') {
    return { byte_len: rec.byte_len, sha256: rec.sha256 };
  }
  return null;
}

function formatBridgeError(err: unknown): string {
  if (err instanceof SystemProtocolError) {
    return `${err.code}: ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

type ExecJobId = number | string;

interface ActiveExecEntry {
  canceled: boolean;
  handle: ExecHandle | null;
  chain: Promise<void>;
}

function parseJobId(value: unknown): ExecJobId | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  return null;
}

function parseExecArgs(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((item) => String(item));
}

/**
 * Bridges companion Lua `webnvim_sys_*` / `webnvim_sync_fs` RPC calls to
 * `SystemWsClient` and Emscripten IDBFS persistence.
 */
export class SystemBridge {
  private readonly client: SystemWsClient;
  private readonly ensureConnected: () => Promise<void>;
  private readonly getWorkspaceRoot: () => Promise<string | null>;
  private readonly execLua: (code: string, args: unknown[]) => Promise<unknown>;
  private readonly syncFs: (mounts?: IdbfsMountSnapshot[]) => Promise<void>;
  private readonly activeExecs = new Map<ExecJobId, ActiveExecEntry>();

  constructor(options: SystemBridgeOptions) {
    this.client = options.client;
    this.ensureConnected = options.ensureConnected;
    this.getWorkspaceRoot = options.getWorkspaceRoot;
    this.execLua = options.execLua;
    this.syncFs = options.syncFs;
  }

  handleWatchEvent(event: WatchEvent): void {
    void this.execLua('require("webnvim.vfs")._on_watch_event(...)', [event]).catch(() => {});
  }

  async handleNotification(method: string, params: unknown[]): Promise<boolean> {
    if (method === NOTIFY_SYNC_FS) {
      const rec = payloadRecord(params);
      const mounts = parseIdbfsMountSnapshots(rec.mounts);
      await this.syncFs(mounts.length > 0 ? mounts : undefined).catch(() => {});
      return true;
    }

    if (method === NOTIFY_SYS_WATCH) {
      const rec = payloadRecord(params);
      const uri = asString(rec.uri);
      if (!uri) return true;
      const recursive = rec.recursive === true;
      void this.ensureConnected()
        .then(() => this.client.watch(uri, recursive))
        .catch(() => {});
      return true;
    }

    if (method === NOTIFY_SYS_UNWATCH) {
      const rec = payloadRecord(params);
      const uri = asString(rec.uri);
      if (!uri || !this.client.isOpen()) return true;
      void this.client.unwatch(uri).catch(() => {});
      return true;
    }

    if (method === NOTIFY_SYS_LIST) {
      const rec = payloadRecord(params);
      const uri = asString(rec.uri);
      const recursive = rec.recursive === true;
      void (async () => {
        try {
          if (!uri) throw new Error('missing uri');
          await this.ensureConnected();
          const res = await this.client.list(uri, recursive);
          await this.execLua('require("webnvim.vfs")._on_list_result(...)', [res]);
        } catch (err) {
          await this.execLua('require("webnvim.vfs")._on_list_result(...)', [
            { uri: uri ?? '', error: formatBridgeError(err) },
          ]).catch(() => {});
        }
      })();
      return true;
    }

    if (method === NOTIFY_SYS_SEARCH) {
      const rec = payloadRecord(params);
      const query = asString(rec.query) ?? '';
      const root = asString(rec.root);
      const caseSensitive = rec.case_sensitive === true;
      const maxResults = typeof rec.max_results === 'number' ? rec.max_results : null;
      void (async () => {
        try {
          await this.ensureConnected();
          const res = await this.client.search({
            query,
            root,
            case_sensitive: caseSensitive,
            max_results: maxResults,
          });
          await this.execLua('require("webnvim.vfs")._on_search_result(...)', [
            {
              query,
              matches: res.matches,
              total_matches: res.total_matches,
              truncated: res.truncated,
            },
          ]);
        } catch (err) {
          await this.execLua('require("webnvim.vfs")._on_search_result(...)', [
            { query, error: formatBridgeError(err) },
          ]).catch(() => {});
        }
      })();
      return true;
    }

    if (method === NOTIFY_SYS_EXEC_START) {
      this.startStreamingExec(payloadRecord(params));
      return true;
    }

    if (method === NOTIFY_SYS_EXEC_CANCEL) {
      this.cancelStreamingExec(payloadRecord(params));
      return true;
    }

    return false;
  }

  async handleRequest(method: string, params: unknown[]): Promise<SystemBridgeRequestResult> {
    if (method === REQUEST_SYNC_FS) {
      const rec = payloadRecord(params);
      const mounts = parseIdbfsMountSnapshots(rec.mounts);
      try {
        await this.syncFs(mounts.length > 0 ? mounts : undefined);
        return { handled: true, result: true };
      } catch (err) {
        return { handled: true, error: formatBridgeError(err) };
      }
    }

    if (method === REQUEST_SYS_WORKSPACE) {
      try {
        await this.ensureConnected().catch(() => {});
        const workspaceRoot = await this.getWorkspaceRoot();
        return {
          handled: true,
          result: {
            workspace_root: workspaceRoot,
            connected: this.client.isOpen(),
          },
        };
      } catch (err) {
        return { handled: true, error: formatBridgeError(err) };
      }
    }

    const rec = payloadRecord(params);

    if (method === REQUEST_SYS_STAT) {
      const uri = asString(rec.uri);
      if (!uri) return { handled: true, error: 'invalid_request: missing uri' };
      try {
        await this.ensureConnected();
        return { handled: true, result: await this.client.stat(uri) };
      } catch (err) {
        return { handled: true, error: formatBridgeError(err) };
      }
    }

    if (method === REQUEST_SYS_READ) {
      const uri = asString(rec.uri);
      if (!uri) return { handled: true, error: 'invalid_request: missing uri' };
      try {
        await this.ensureConnected();
        return { handled: true, result: await this.client.read(uri) };
      } catch (err) {
        return { handled: true, error: formatBridgeError(err) };
      }
    }

    if (method === REQUEST_SYS_WRITE_CAS) {
      const uri = asString(rec.uri);
      if (!uri) return { handled: true, error: 'invalid_request: missing uri' };
      const expectedBase = parseBaseRevision(rec.expected_base);
      const content = typeof rec.content === 'string' ? rec.content : '';
      try {
        await this.ensureConnected();
        return {
          handled: true,
          result: await this.client.writeCas(uri, expectedBase, content),
        };
      } catch (err) {
        return { handled: true, error: formatBridgeError(err) };
      }
    }

    if (method === REQUEST_SYS_LIST) {
      const uri = asString(rec.uri);
      if (!uri) return { handled: true, error: 'invalid_request: missing uri' };
      try {
        await this.ensureConnected();
        return { handled: true, result: await this.client.list(uri, rec.recursive === true) };
      } catch (err) {
        return { handled: true, error: formatBridgeError(err) };
      }
    }

    if (method === REQUEST_SYS_RENAME) {
      const from = asString(rec.from);
      const to = asString(rec.to);
      if (!from || !to) return { handled: true, error: 'invalid_request: missing from/to' };
      try {
        await this.ensureConnected();
        return { handled: true, result: await this.client.rename(from, to) };
      } catch (err) {
        return { handled: true, error: formatBridgeError(err) };
      }
    }

    if (method === REQUEST_SYS_REMOVE) {
      const uri = asString(rec.uri);
      if (!uri) return { handled: true, error: 'invalid_request: missing uri' };
      try {
        await this.ensureConnected();
        return { handled: true, result: await this.client.remove(uri) };
      } catch (err) {
        return { handled: true, error: formatBridgeError(err) };
      }
    }

    if (method === REQUEST_SYS_SEARCH) {
      const query = asString(rec.query);
      if (!query) return { handled: true, error: 'invalid_request: missing query' };
      try {
        await this.ensureConnected();
        return {
          handled: true,
          result: await this.client.search({
            query,
            root: asString(rec.root),
            case_sensitive: rec.case_sensitive === true,
            max_results: typeof rec.max_results === 'number' ? rec.max_results : null,
          }),
        };
      } catch (err) {
        return { handled: true, error: formatBridgeError(err) };
      }
    }

    if (method === REQUEST_SYS_EXEC) {
      const command = asString(rec.command);
      if (!command) return { handled: true, error: 'invalid_request: missing command' };
      try {
        await this.ensureConnected();
        return {
          handled: true,
          result: await this.client.exec({
            command,
            args: parseExecArgs(rec.args),
            cwd: asString(rec.cwd),
          }),
        };
      } catch (err) {
        return { handled: true, error: formatBridgeError(err) };
      }
    }

    if (method === REQUEST_SYS_EXEC_START) {
      const jobId = this.startStreamingExec(rec);
      if (jobId === null) {
        return { handled: true, error: 'invalid_request: missing job_id or command' };
      }
      return { handled: true, result: { job_id: jobId } };
    }

    if (method === REQUEST_SYS_EXEC_CANCEL) {
      return { handled: true, result: this.cancelStreamingExec(rec) };
    }

    return { handled: false };
  }

  private enqueueExecLua(entry: ActiveExecEntry, payload: Record<string, unknown>): void {
    entry.chain = entry.chain
      .then(() => this.execLua('require("webnvim.exec")._on_event(...)', [payload]))
      .then(
        () => undefined,
        () => undefined,
      );
  }

  private startStreamingExec(rec: Record<string, unknown>): ExecJobId | null {
    const jobId = parseJobId(rec.job_id);
    const command = asString(rec.command);
    const args = parseExecArgs(rec.args);
    const cwd = asString(rec.cwd);

    if (jobId === null) {
      return null;
    }

    const entry: ActiveExecEntry = {
      canceled: false,
      handle: null,
      chain: Promise.resolve(),
    };

    if (!command) {
      this.enqueueExecLua(entry, {
        job_id: jobId,
        kind: 'error',
        code: 'invalid_request',
        error: 'invalid_request: missing command',
      });
      return null;
    }

    this.activeExecs.set(jobId, entry);

    void (async () => {
      try {
        await this.ensureConnected();
        if (entry.canceled) {
          this.activeExecs.delete(jobId);
          this.enqueueExecLua(entry, { job_id: jobId, kind: 'canceled' });
          return;
        }
        const handle = this.client.startExec(
          { command, args, cwd },
          {
            onOutput: (chunk) => {
              if (chunk.stdout.length === 0 && chunk.stderr.length === 0) {
                return;
              }
              this.enqueueExecLua(entry, {
                job_id: jobId,
                kind: 'output',
                stdout: chunk.stdout,
                stderr: chunk.stderr,
              });
            },
            onDone: (res) => {
              if (this.activeExecs.get(jobId) === entry) {
                this.activeExecs.delete(jobId);
              }
              this.enqueueExecLua(entry, {
                job_id: jobId,
                kind: 'done',
                exit_code: res.exit_code,
              });
            },
            onCanceled: () => {
              if (this.activeExecs.get(jobId) === entry) {
                this.activeExecs.delete(jobId);
              }
              this.enqueueExecLua(entry, {
                job_id: jobId,
                kind: 'canceled',
              });
            },
            onError: (err) => {
              if (this.activeExecs.get(jobId) === entry) {
                this.activeExecs.delete(jobId);
              }
              this.enqueueExecLua(entry, {
                job_id: jobId,
                kind: 'error',
                code: err instanceof SystemProtocolError ? err.code : 'internal',
                error: formatBridgeError(err),
              });
            },
          },
        );
        entry.handle = handle;
        handle.promise.catch(() => {});
        if (entry.canceled) {
          void handle.cancel().catch(() => {
            if (this.activeExecs.get(jobId) === entry) {
              this.activeExecs.delete(jobId);
              this.enqueueExecLua(entry, { job_id: jobId, kind: 'canceled' });
            }
          });
        }
      } catch (err) {
        if (this.activeExecs.get(jobId) === entry) {
          this.activeExecs.delete(jobId);
        }
        this.enqueueExecLua(entry, {
          job_id: jobId,
          kind: 'error',
          code: err instanceof SystemProtocolError ? err.code : 'internal',
          error: formatBridgeError(err),
        });
      }
    })();

    return jobId;
  }

  private cancelStreamingExec(rec: Record<string, unknown>): boolean {
    const jobId = parseJobId(rec.job_id);
    if (jobId === null) {
      return false;
    }
    const entry = this.activeExecs.get(jobId);
    if (!entry) {
      return false;
    }
    entry.canceled = true;
    if (entry.handle) {
      void entry.handle.cancel().catch(() => {
        if (this.activeExecs.get(jobId) === entry) {
          this.activeExecs.delete(jobId);
          this.enqueueExecLua(entry, { job_id: jobId, kind: 'canceled' });
        }
      });
    }
    return true;
  }
}
