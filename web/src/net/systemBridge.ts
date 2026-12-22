import { decodeBase64 } from './base64';
import type { SpawnSignal } from './systemProtocol';
import {
  SystemProtocolError,
  type SpawnHandle,
  type SystemWsClient,
} from './systemWsClient';

export const REQUEST_SYS_SPAWN_START = 'webnvim_sys_spawn_start' as const;
export const REQUEST_SYS_SPAWN_STDIN = 'webnvim_sys_spawn_stdin' as const;
export const REQUEST_SYS_SPAWN_KILL = 'webnvim_sys_spawn_kill' as const;
export const NOTIFY_SYS_SPAWN_START = 'webnvim_sys_spawn_start' as const;
export const NOTIFY_SYS_SPAWN_STDIN = 'webnvim_sys_spawn_stdin' as const;
export const NOTIFY_SYS_SPAWN_KILL = 'webnvim_sys_spawn_kill' as const;

export interface SystemBridgeOptions {
  client: SystemWsClient;
  ensureConnected: () => Promise<void>;
  execLua: (code: string, args: unknown[]) => Promise<unknown>;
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

function formatBridgeError(err: unknown): string {
  if (err instanceof SystemProtocolError) {
    return `${err.code}: ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

type SpawnJobId = number | string;

interface ActiveSpawnEntry {
  exited: boolean;
  shutdownInitiated: boolean;
  killTimer: ReturnType<typeof setTimeout> | null;
  handle: SpawnHandle | null;
  readyPromise: Promise<SpawnHandle>;
  stdinChain: Promise<void>;
  luaChain: Promise<void>;
}

function parseSpawnEnv(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof k === 'string' && k.length > 0 && v !== undefined && v !== null) {
      out[k] = String(v);
    }
  }
  return out;
}

function parseSpawnSignal(value: unknown): SpawnSignal | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  return undefined;
}

function parseJobId(value: unknown): SpawnJobId | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  return null;
}

function parseSpawnArgs(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((item) => String(item));
}

/**
 * Bridges companion Lua `webnvim_sys_spawn_*` RPC calls to `SystemWsClient.spawn`.
 */
export class SystemBridge {
  private readonly client: SystemWsClient;
  private readonly ensureConnected: () => Promise<void>;
  private readonly execLua: (code: string, args: unknown[]) => Promise<unknown>;
  private readonly activeSpawns = new Map<SpawnJobId, ActiveSpawnEntry>();

  constructor(options: SystemBridgeOptions) {
    this.client = options.client;
    this.ensureConnected = options.ensureConnected;
    this.execLua = options.execLua;
  }

  async handleNotification(method: string, params: unknown[]): Promise<boolean> {
    if (method === NOTIFY_SYS_SPAWN_START) {
      this.startSpawn(payloadRecord(params));
      return true;
    }

    if (method === NOTIFY_SYS_SPAWN_STDIN) {
      this.writeSpawnStdin(payloadRecord(params));
      return true;
    }

    if (method === NOTIFY_SYS_SPAWN_KILL) {
      this.killSpawn(payloadRecord(params));
      return true;
    }

    return false;
  }

  async handleRequest(method: string, params: unknown[]): Promise<SystemBridgeRequestResult> {
    const rec = payloadRecord(params);

    if (method === REQUEST_SYS_SPAWN_START) {
      const jobId = this.startSpawn(rec);
      if (jobId === null) {
        return { handled: true, error: 'invalid_request: missing job_id or command' };
      }
      return { handled: true, result: { job_id: jobId } };
    }

    if (method === REQUEST_SYS_SPAWN_STDIN) {
      const promise = this.writeSpawnStdin(rec);
      if (!promise) {
        return { handled: true, result: false };
      }
      await promise;
      return { handled: true, result: true };
    }

    if (method === REQUEST_SYS_SPAWN_KILL) {
      return { handled: true, result: this.killSpawn(rec) !== null };
    }

    return { handled: false };
  }

  private enqueueSpawnLua(entry: ActiveSpawnEntry, payload: Record<string, unknown>): void {
    entry.luaChain = entry.luaChain
      .then(() => this.execLua('require("webnvim.exec")._on_event(...)', [payload]))
      .then(
        () => undefined,
        () => undefined,
      );
  }

  private clearSpawnTimer(entry: ActiveSpawnEntry): void {
    if (entry.killTimer !== null) {
      clearTimeout(entry.killTimer);
      entry.killTimer = null;
    }
  }

  private emitSpawnError(jobId: SpawnJobId, entry: ActiveSpawnEntry, err: unknown): void {
    if (entry.exited) {
      return;
    }
    entry.exited = true;
    this.clearSpawnTimer(entry);
    if (this.activeSpawns.get(jobId) === entry) {
      this.activeSpawns.delete(jobId);
    }
    this.enqueueSpawnLua(entry, {
      job_id: jobId,
      kind: 'error',
      code: err instanceof SystemProtocolError ? err.code : 'internal',
      error: formatBridgeError(err),
    });
  }

  /** Terminates all active spawned processes (e.g. when Neovim exits). */
  shutdownAll(graceMs = 300): void {
    for (const entry of this.activeSpawns.values()) {
      if (entry.exited || entry.shutdownInitiated) {
        continue;
      }
      entry.shutdownInitiated = true;
      void entry.readyPromise
        .then((handle) => {
          if (entry.exited || !this.client.isOpen()) {
            return;
          }
          void handle.kill(15).catch(() => {});
          this.clearSpawnTimer(entry);
          entry.killTimer = setTimeout(() => {
            entry.killTimer = null;
            if (!entry.exited && this.client.isOpen()) {
              void handle.kill(9).catch(() => {});
            }
          }, graceMs);
        })
        .catch(() => {});
    }
  }

  private startSpawn(rec: Record<string, unknown>): SpawnJobId | null {
    const jobId = parseJobId(rec.job_id);
    const command = asString(rec.command);
    if (jobId === null) {
      return null;
    }

    let resolveReady!: (handle: SpawnHandle) => void;
    let rejectReady!: (err: Error) => void;
    const readyPromise = new Promise<SpawnHandle>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Prevent unhandled rejection if no stdin/kill arrives before start fails.
    readyPromise.catch(() => {});

    const entry: ActiveSpawnEntry = {
      exited: false,
      shutdownInitiated: false,
      killTimer: null,
      handle: null,
      readyPromise,
      stdinChain: readyPromise.then(
        () => undefined,
        () => undefined,
      ),
      luaChain: Promise.resolve(),
    };

    if (!command) {
      const err = new Error('invalid_request: missing command');
      rejectReady(err);
      this.enqueueSpawnLua(entry, {
        job_id: jobId,
        kind: 'error',
        code: 'invalid_request',
        error: err.message,
      });
      return null;
    }

    const args = parseSpawnArgs(rec.args);
    const cwd = asString(rec.cwd);
    const env = parseSpawnEnv(rec.env);
    const clearEnv = rec.clear_env === true;
    const timeoutMs =
      typeof rec.timeout_ms === 'number' && Number.isFinite(rec.timeout_ms) && rec.timeout_ms > 0
        ? rec.timeout_ms
        : null;
    const closeStdin = rec.close_stdin === true;
    const stdinB64 = typeof rec.stdin_b64 === 'string' ? rec.stdin_b64 : null;

    this.activeSpawns.set(jobId, entry);

    void (async () => {
      try {
        await this.ensureConnected();
        const handle = this.client.spawn(
          {
            command,
            args,
            cwd,
            env,
            clearEnv,
            timeoutMs,
            closeStdin,
            stdinB64,
          },
          {
            onStdout: (data) => {
              if (data.length === 0) return;
              this.enqueueSpawnLua(entry, {
                job_id: jobId,
                kind: 'output',
                stdout_bytes: data,
              });
            },
            onStderr: (data) => {
              if (data.length === 0) return;
              this.enqueueSpawnLua(entry, {
                job_id: jobId,
                kind: 'output',
                stderr_bytes: data,
              });
            },
            onExit: (res) => {
              if (entry.exited) return;
              entry.exited = true;
              this.clearSpawnTimer(entry);
              if (this.activeSpawns.get(jobId) === entry) {
                this.activeSpawns.delete(jobId);
              }
              this.enqueueSpawnLua(entry, {
                job_id: jobId,
                kind: 'exit',
                exit_code: res.exit_code,
                signal: res.signal,
                timed_out: res.timed_out,
              });
            },
            onError: (err) => {
              this.emitSpawnError(jobId, entry, err);
            },
          },
        );
        entry.handle = handle;
        handle.exit.catch(() => {});
        await handle.started;
        resolveReady(handle);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        rejectReady(error);
        this.emitSpawnError(jobId, entry, error);
      }
    })();

    return jobId;
  }

  private writeSpawnStdin(rec: Record<string, unknown>): Promise<void> | null {
    const jobId = parseJobId(rec.job_id);
    if (jobId === null) {
      return null;
    }
    const entry = this.activeSpawns.get(jobId);
    if (!entry || entry.exited) {
      return null;
    }

    const payload: Uint8Array | string =
      typeof rec.data_b64 === 'string'
        ? decodeBase64(rec.data_b64)
        : typeof rec.data === 'string'
          ? rec.data
          : new Uint8Array(0);
    const eof = rec.eof === true;

    entry.stdinChain = entry.stdinChain
      .then(() => entry.readyPromise)
      .then((handle) => handle.write(payload, eof))
      .catch(() => undefined);
    return entry.stdinChain;
  }

  private killSpawn(rec: Record<string, unknown>): Promise<void> | null {
    const jobId = parseJobId(rec.job_id);
    if (jobId === null) {
      return null;
    }
    const entry = this.activeSpawns.get(jobId);
    if (!entry || entry.exited) {
      return null;
    }
    const signal = parseSpawnSignal(rec.signal);
    return entry.readyPromise
      .then((handle) => handle.kill(signal))
      .catch(() => undefined);
  }
}
