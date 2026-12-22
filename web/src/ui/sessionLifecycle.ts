import {
  API_HEALTH_ROUTE,
  API_NVIM_CONFIG_ROUTE,
  ClipboardBridge,
  NOTIFY_SETTINGS,
  NOTIFY_UNSAVED_STATE,
  RpcClient,
  SystemBridge,
  SystemWsClient,
  parseIdbfsMountSnapshots,
  parseUnsavedStatePayload,
  persistIdbfsSnapshots,
  type DaemonHealthInfo,
  type IdbfsMountSnapshot,
  type MouseAction,
  type MouseButton,
  type NvimConfigResponse,
  type RpcTransport,
  type SystemWsAuthConfig,
} from '../net';
import { parseLuaSettingsNotification, saveDeviceSettings } from './settingsStore';

export const DEFAULT_RESYNC_SETTLE_DELAY_MS = 150;
export const DEFAULT_IDBFS_SYNC_INTERVAL_MS = 30_000;

export function resolveHostFsFlag(options?: { hostFs?: boolean }): boolean {
  if (options?.hostFs !== undefined) {
    return Boolean(options.hostFs);
  }
  if (typeof window === 'undefined' || !window.location?.search) {
    return true;
  }
  const value = new URLSearchParams(window.location.search).get('host_fs');
  if (value === '0' || value === 'false') {
    return false;
  }
  if (value === '1' || value === 'true') {
    return true;
  }
  return true;
}

export interface MultigridResyncOptions {
  settleDelayMs?: number;
}

export class MultigridResyncController {
  private attachGeneration = 0;
  private settledGeneration = 0;
  private resyncedGeneration = 0;
  private resyncInFlight = false;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly settleDelayMs: number;

  constructor(options: MultigridResyncOptions = {}) {
    this.settleDelayMs = options.settleDelayMs ?? DEFAULT_RESYNC_SETTLE_DELAY_MS;
  }

  private clearSettleTimer(): void {
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
  }

  onOpen(): number {
    this.clearSettleTimer();
    const gen = ++this.attachGeneration;
    this.resyncInFlight = false;
    return gen;
  }

  onClose(): void {
    this.clearSettleTimer();
    this.attachGeneration += 1;
    this.resyncInFlight = false;
  }

  dispose(): void {
    this.onClose();
  }

  isCurrentGeneration(gen: number): boolean {
    return gen === this.attachGeneration;
  }

  isResyncInFlight(): boolean {
    return this.resyncInFlight;
  }

  isSettled(): boolean {
    return this.settledGeneration === this.attachGeneration;
  }

  hasPendingSettle(): boolean {
    return this.settleTimer !== null;
  }

  private markSettled(): void {
    this.clearSettleTimer();
    this.settledGeneration = this.attachGeneration;
  }

  private isResyncBlocked(isOpen: boolean): boolean {
    return (
      !isOpen ||
      this.settledGeneration === this.attachGeneration ||
      this.resyncedGeneration === this.attachGeneration
    );
  }

  clearInFlightForReattach(gen: number): boolean {
    if (gen !== this.attachGeneration) {
      return false;
    }
    this.resyncInFlight = false;
    return true;
  }

  startIfNeeded(
    needsResync: boolean,
    isOpen: boolean,
    run: (gen: number) => Promise<void>,
  ): boolean {
    if (this.isResyncBlocked(isOpen)) {
      return false;
    }
    if (!needsResync) {
      this.markSettled();
      return false;
    }
    this.clearSettleTimer();
    const gen = this.attachGeneration;
    this.resyncedGeneration = gen;
    this.resyncInFlight = true;
    void (async () => {
      try {
        await run(gen);
      } catch {
        // Socket closed or request failed while resync was in flight
      } finally {
        if (gen === this.attachGeneration) {
          this.resyncInFlight = false;
        }
      }
    })();
    return true;
  }

  onRedrawFlush(
    needsResync: boolean,
    isOpen: boolean,
    run: (gen: number) => Promise<void>,
    recheckNeedsResync?: () => boolean,
    recheckIsOpen?: () => boolean,
  ): boolean {
    if (this.isResyncBlocked(isOpen)) {
      this.clearSettleTimer();
      return false;
    }
    if (!needsResync) {
      this.markSettled();
      return false;
    }
    if (this.settleDelayMs <= 0) {
      return this.startIfNeeded(true, isOpen, run);
    }
    if (this.settleTimer === null) {
      const gen = this.attachGeneration;
      this.settleTimer = setTimeout(() => {
        this.settleTimer = null;
        if (
          gen !== this.attachGeneration ||
          this.settledGeneration === gen ||
          this.resyncedGeneration === gen ||
          this.resyncInFlight
        ) {
          return;
        }
        const stillOpen = recheckIsOpen ? recheckIsOpen() : true;
        const stillNeedsResync = recheckNeedsResync ? recheckNeedsResync() : true;
        this.startIfNeeded(stillNeedsResync, stillOpen, run);
      }, this.settleDelayMs);
    }
    return false;
  }
}

export type SessionStatus =
  | 'idle'
  | 'starting'
  | 'attaching'
  | 'connected'
  | 'exited'
  | 'closed'
  | 'error'
  | 'disposed';

export interface SessionCoreTarget {
  clear_rpc_stream(): void;
  prepare_reattach(): void;
  process_rpc_stream(chunk: Uint8Array, applyRedraw: boolean): boolean;
  pending_non_redraw_count(): number;
  pop_non_redraw_frame(): Uint8Array;
  mode_id(): number;
  mode_name(): string;
  needs_multigrid_resync(): boolean;
}

export interface SessionRuntime {
  core: SessionCoreTarget;
  prepareAttach: () => { cols: number; rows: number };
  getGridSize: () => { cols: number; rows: number };
  scheduleRender: (triggerMs?: number) => void;
  onBeforeOpen?: () => void;
  onRedrawFlush?: (wasmStartMs: number, wasmEndMs: number) => void;
  onInputRecorded?: (sentAtMs: number) => void;
  onClose?: () => void;
}

export interface SessionHostProbes {
  workspaceRoot: string | null;
  fsRoots: string[];
  homeDir: string | null;
  nvimConfigFiles: Record<string, string>;
}

export interface SessionLifecycleOptions {
  transport?: RpcTransport;
  workerUrl?: string;
  wasmBaseUrl?: string;
  hostFs?: boolean;
  systemWsUrl?: string | false;
  systemWsAuth?:
    | SystemWsAuthConfig
    | (() => SystemWsAuthConfig | Promise<SystemWsAuthConfig | null | undefined> | null | undefined);
  systemWsClient?: SystemWsClient;
  onModeChange?: (mode: string) => void;
  onNotification?: (method: string, params: unknown[]) => void;
  onConnected?: () => void;
  onExit?: (code: number) => void;
  onClose?: () => void;
  onError?: (message: string) => void;
  isClipboardSyncEnabled?: () => boolean;
  fetch?: typeof fetch;
  syncIntervalMs?: number;
  resyncSettleDelayMs?: number;
}

/**
 * Owns the Neovim session lifecycle: host probes, `SystemWsClient`, `SystemBridge`,
 * `ClipboardBridge`, periodic IDBFS sync, `RpcClient`/`WorkerTransport` startup,
 * UI attach, multigrid resync orchestration, exit/close/error tracking, and teardown.
 */
export class SessionLifecycle {
  private readonly options: SessionLifecycleOptions;
  private readonly clipboardBridge: ClipboardBridge;
  private readonly systemWsEnabled: boolean;
  private readonly explicitSystemWsClient: boolean;
  private readonly systemWs: SystemWsClient | null;
  private readonly resync: MultigridResyncController;
  private readonly fetchFn: typeof fetch | null;
  private readonly syncIntervalMs: number;
  private readonly hostFs: boolean;
  private readonly abortController = new AbortController();

  private fallbackSystemWs: SystemWsClient | null = null;
  private systemBridge: SystemBridge | null = null;
  private rpc: RpcClient | null = null;
  private runtime: SessionRuntime | null = null;
  private unbindSystemWs: Array<() => void> = [];
  private unbindFocusListeners: Array<() => void> = [];
  private periodicSyncTimer: ReturnType<typeof setInterval> | null = null;

  private cachedWorkspaceRoot: string | null = null;
  private cachedFsRoots: string[] = [];
  private cachedHomeDir: string | null = null;
  private workspaceRootPromise: Promise<string | null> | null = null;
  private initialProbesPromise: Promise<SessionHostProbes> | null = null;
  private initialProbesResult: SessionHostProbes | null = null;

  private started = false;
  private disposed = false;
  private connected = false;
  private rpcClosed = false;
  private lastModeId = 0;
  private status: SessionStatus = 'idle';
  private exitCode: number | null = null;
  private lastError: string | null = null;
  private unsavedWork = false;

  constructor(options: SessionLifecycleOptions = {}) {
    this.options = options;
    this.resync = new MultigridResyncController({
      settleDelayMs: options.resyncSettleDelayMs,
    });
    this.clipboardBridge = new ClipboardBridge({
      isClipboardSyncEnabled: options.isClipboardSyncEnabled ?? (() => true),
    });

    this.systemWsEnabled = options.systemWsUrl !== false;
    this.explicitSystemWsClient = Boolean(options.systemWsClient);
    const authOption = options.systemWsAuth;
    this.systemWs =
      options.systemWsClient ??
      (this.systemWsEnabled
        ? new SystemWsClient({
            url: typeof options.systemWsUrl === 'string' ? options.systemWsUrl : undefined,
            auth: typeof authOption === 'function' ? undefined : authOption,
            getAuth: typeof authOption === 'function' ? authOption : undefined,
          })
        : null);

    this.fetchFn =
      options.fetch ??
      (typeof window !== 'undefined' && typeof fetch === 'function' ? fetch : null);
    this.syncIntervalMs = options.syncIntervalMs ?? DEFAULT_IDBFS_SYNC_INTERVAL_MS;
    this.hostFs = resolveHostFsFlag(options);
  }

  isHostFsEnabled(): boolean {
    return this.hostFs;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  isConnected(): boolean {
    return !this.disposed && this.connected && Boolean(this.rpc?.isOpen());
  }

  hasUnsavedWork(): boolean {
    return this.isConnected() && this.status === 'connected' && this.unsavedWork;
  }

  isSystemConnected(): boolean {
    return !this.disposed && Boolean(this.systemWs?.isOpen());
  }

  getWorkspaceRoot(): string | null {
    return this.cachedWorkspaceRoot;
  }

  getStatus(): SessionStatus {
    return this.status;
  }

  getExitCode(): number | null {
    return this.exitCode;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  flushWatches(): Promise<void> {
    if (this.disposed || !this.systemBridge) {
      return Promise.resolve();
    }
    return this.systemBridge.flushWatches();
  }

  probeHost(): Promise<SessionHostProbes> {
    if (this.disposed) {
      return Promise.resolve({
        workspaceRoot: this.cachedWorkspaceRoot,
        fsRoots: this.cachedFsRoots,
        homeDir: this.cachedHomeDir,
        nvimConfigFiles: {},
      });
    }
    if (this.initialProbesResult) {
      return Promise.resolve(this.initialProbesResult);
    }
    if (!this.initialProbesPromise) {
      const configPromise = this.hostFs ? Promise.resolve({}) : this.fetchNvimConfig();
      this.initialProbesPromise = Promise.all([
        this.fetchWorkspaceRoot(),
        configPromise,
      ]).then(([workspaceRoot, nvimConfigFiles]) => {
        const result: SessionHostProbes = {
          workspaceRoot,
          fsRoots: this.cachedFsRoots,
          homeDir: this.cachedHomeDir,
          nvimConfigFiles,
        };
        if (!this.disposed) {
          this.initialProbesResult = result;
        }
        return result;
      });
    }
    return this.initialProbesPromise;
  }

  async start(runtime: SessionRuntime): Promise<void> {
    if (this.disposed || this.started) {
      return;
    }
    this.started = true;
    this.status = 'starting';
    this.runtime = runtime;
    this.lastModeId = runtime.core.mode_id();

    const probes = this.initialProbesResult ?? (await this.probeHost());
    if (this.disposed) {
      return;
    }

    const rpc = new RpcClient({
      transport: this.options.transport,
      workerUrl: this.options.workerUrl,
      wasmBaseUrl: this.options.wasmBaseUrl,
      workspaceRoot: probes.workspaceRoot,
      fsRoots: probes.fsRoots,
      homeDir: probes.homeDir,
      hostFs: this.hostFs,
      nvimConfigFiles: probes.nvimConfigFiles,
      onOpen: () => {
        if (this.disposed || !this.rpc) return;
        this.exitCode = null;
        this.lastError = null;
        this.unsavedWork = false;
        this.status = 'attaching';
        runtime.onBeforeOpen?.();
        const gen = this.resync.onOpen();
        const { cols, rows } = runtime.prepareAttach();
        runtime.core.clear_rpc_stream();
        runtime.core.prepare_reattach();
        this.startPeriodicSyncTimer();
        void this.rpc
          .attachUi(cols, rows)
          .then(() => {
            if (!this.disposed && this.resync.isCurrentGeneration(gen) && this.rpc?.isOpen()) {
              this.connected = true;
              this.status = 'connected';
              this.pushWorkspaceRootToLua(this.cachedWorkspaceRoot);
              this.options.onConnected?.();
            }
          })
          .catch((err) => {
            if (this.resync.isCurrentGeneration(gen)) {
              this.connected = false;
              if (!this.disposed && this.status === 'attaching') {
                const msg = err instanceof Error ? err.message : String(err);
                this.lastError = this.lastError ?? msg;
                this.status = 'error';
                this.rpc?.close();
                if (!this.disposed) {
                  this.options.onError?.(this.lastError);
                }
              }
            }
          });
      },
      onStreamBytes: (chunk) => {
        if (this.disposed || !this.rpc) return;
        const resyncing = this.resync.isResyncInFlight();
        const wasmStartMs = performance.now();
        const flushed = runtime.core.process_rpc_stream(chunk, !resyncing);
        const wasmEndMs = performance.now();

        while (!this.disposed && runtime.core.pending_non_redraw_count() > 0) {
          const frame = runtime.core.pop_non_redraw_frame();
          if (frame.length > 0) {
            this.rpc.dispatchControlFrame(frame);
          }
        }

        if (this.disposed || resyncing) return;

        const nextModeId = runtime.core.mode_id();
        if (nextModeId !== this.lastModeId) {
          this.lastModeId = nextModeId;
          this.options.onModeChange?.(runtime.core.mode_name());
        }
        if (flushed) {
          runtime.onRedrawFlush?.(wasmStartMs, wasmEndMs);
          const activeRpc = this.rpc;
          const started = this.resync.onRedrawFlush(
            runtime.core.needs_multigrid_resync(),
            activeRpc.isOpen(),
            async (gen) => {
              const { cols, rows } = runtime.getGridSize();
              const tmpCols = cols > 11 ? cols - 1 : cols + 1;
              await activeRpc.sendRequest('nvim_ui_detach', []);
              if (this.disposed || !this.resync.isCurrentGeneration(gen) || !activeRpc.isOpen()) {
                return;
              }
              await activeRpc.sendRequest('nvim_ui_attach', [
                tmpCols,
                rows,
                { ext_linegrid: true, ext_multigrid: false, rgb: true },
              ]);
              if (this.disposed || !this.resync.isCurrentGeneration(gen) || !activeRpc.isOpen()) {
                return;
              }
              await activeRpc.sendRequest('nvim_ui_detach', []);
              if (this.disposed || !this.resync.isCurrentGeneration(gen) || !activeRpc.isOpen()) {
                return;
              }
              runtime.core.clear_rpc_stream();
              runtime.core.prepare_reattach();
              this.resync.clearInFlightForReattach(gen);
              const latestSize = runtime.getGridSize();
              await activeRpc.attachUi(latestSize.cols, latestSize.rows);
            },
            () => runtime.core.needs_multigrid_resync(),
            () => !this.disposed && activeRpc.isOpen(),
          );
          if (started) {
            return;
          }
          runtime.scheduleRender(wasmEndMs);
        }
      },
      onNotification: (method, params) => {
        if (this.disposed) return;
        if (method === NOTIFY_SETTINGS) {
          const parsed = parseLuaSettingsNotification(params);
          if (parsed) {
            saveDeviceSettings(parsed);
          }
          return;
        }
        if (method === NOTIFY_UNSAVED_STATE) {
          if (this.status !== 'exited' && this.status !== 'closed') {
            const parsed = parseUnsavedStatePayload(params);
            if (parsed) {
              this.unsavedWork = parsed.hasUnsaved;
            }
          }
          return;
        }
        void this.systemBridge?.handleNotification(method, params).then((sysHandled) => {
          if (sysHandled || this.disposed) return;
          void this.clipboardBridge.handleNotification(method, params).then((handled) => {
            if (!handled && !this.disposed) {
              this.options.onNotification?.(method, params);
            }
          });
        });
      },
      onRequest: (_msgid, method, params, reply) => {
        if (this.disposed) {
          reply('editor disposed', null);
          return;
        }
        void (async () => {
          try {
            const sysResult = await this.systemBridge?.handleRequest(method, params);
            if (this.disposed) return;
            if (sysResult?.handled) {
              if (sysResult.error !== undefined) {
                reply(sysResult.error, null);
              } else {
                reply(null, sysResult.result ?? null);
              }
              return;
            }
            const result = await this.clipboardBridge.handleRequest(method, params);
            if (this.disposed) return;
            if (result !== null) {
              reply(null, result);
            } else {
              reply(`unhandled rpc request: ${method}`, null);
            }
          } catch (err) {
            if (this.disposed) return;
            reply(err instanceof Error ? err.message : String(err), null);
          }
        })();
      },
      onExit: (code) => {
        this.systemBridge?.shutdownAll();
        if (this.disposed) return;
        this.connected = false;
        this.exitCode = code;
        this.unsavedWork = false;
        this.status = 'exited';
        if (code !== 0 && !this.lastError) {
          this.lastError = `Neovim exited with code ${code}`;
        }
        this.resync.onClose();
        this.clearPeriodicSyncTimer();
        this.options.onExit?.(code);
      },
      onClose: () => {
        this.finalizeRpcClose(runtime);
      },
      onError: (message) => {
        if (this.disposed) return;
        const isFatal = !this.rpc || !this.rpc.isOpen();
        if (!isFatal) {
          console.warn('[webnvim] worker rpc warning:', message);
          return;
        }
        console.error('[webnvim] worker rpc error:', message);
        this.lastError = message;
        this.connected = false;
        this.unsavedWork = false;
        this.status = 'error';
        this.rpc?.close();
        if (!this.disposed) {
          this.options.onError?.(message);
        }
      },
    });
    this.rpc = rpc;

    const systemBridgeClient =
      this.systemWs ?? (this.fallbackSystemWs = new SystemWsClient({ autoReconnect: false }));
    this.systemBridge = new SystemBridge({
      client: systemBridgeClient,
      ensureConnected: () => this.ensureSystemWsConnected(),
      getWorkspaceRoot: () => this.fetchWorkspaceRoot(),
      execLua: (code, args) => {
        if (this.disposed || !rpc.isOpen()) {
          return Promise.resolve(null);
        }
        return rpc.sendRequest('nvim_exec_lua', [code, args]);
      },
      syncFs: (mounts) => this.syncIdbfs(mounts),
    });

    this.startPeriodicSyncTimer();
    this.bindHostFsFocusListeners();

    if (this.systemWs) {
      const bridge = this.systemBridge;
      this.unbindSystemWs.push(
        this.systemWs.onOpen(() => {
          if (!this.disposed) {
            void this.fetchWorkspaceRoot();
          }
        }),
      );
      this.unbindSystemWs.push(
        this.systemWs.onWatchEvent((ev) => {
          if (!this.disposed) {
            if (this.hostFs) {
              this.rpc?.getTransport().invalidateHostFsCache?.();
            }
            bridge.handleWatchEvent(ev);
          }
        }),
      );
      this.unbindSystemWs.push(
        this.systemWs.onError((err) => {
          console.warn('[webnvim] system ws warning:', err.message);
        }),
      );
    }

    try {
      rpc.connect();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!this.disposed) {
        const alreadyErrored = this.getStatus() === 'error' && this.lastError !== null;
        this.connected = false;
        this.unsavedWork = false;
        this.status = 'error';
        this.lastError = this.lastError ?? msg;
        this.rpc?.close();
        if (!alreadyErrored && !this.disposed) {
          this.options.onError?.(this.lastError);
        }
      }
      return;
    }
    if (this.systemWs && !this.disposed) {
      if (this.explicitSystemWsClient) {
        if (!this.systemWs.isOpen()) {
          this.systemWs.connect();
        } else {
          void this.fetchWorkspaceRoot();
        }
      } else if (typeof this.options.systemWsUrl === 'string' || probes.workspaceRoot) {
        this.systemWs.connect();
      }
    }
  }

  sendInput(keys: string): void {
    if (this.disposed || !this.rpc) {
      return;
    }
    if (this.rpc.isOpen()) {
      this.runtime?.onInputRecorded?.(performance.now());
    }
    this.rpc.sendInput(keys);
  }

  paste(text: string): void {
    if (this.disposed || !this.rpc) {
      return;
    }
    if (this.rpc.isOpen()) {
      this.runtime?.onInputRecorded?.(performance.now());
    }
    void this.rpc.paste(text).catch((err) => {
      console.warn('[webnvim] paste failed:', err);
    });
  }

  sendMouseInput(
    button: MouseButton,
    action: MouseAction,
    modifier: string,
    grid: number,
    row: number,
    col: number,
  ): void {
    if (this.disposed || !this.rpc) {
      return;
    }
    this.rpc.sendMouseInput(button, action, modifier, grid, row, col);
  }

  tryResize(cols: number, rows: number): void {
    if (this.disposed || !this.rpc || !this.rpc.isOpen()) {
      return;
    }
    void this.rpc.tryResize(cols, rows).catch(() => {});
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.connected = false;
    this.unsavedWork = false;
    this.status = 'disposed';
    this.abortController.abort();
    this.clearPeriodicSyncTimer();

    for (const unbind of this.unbindFocusListeners) {
      unbind();
    }
    this.unbindFocusListeners = [];

    for (const unbind of this.unbindSystemWs) {
      unbind();
    }
    this.unbindSystemWs = [];

    this.systemBridge?.shutdownAll();
    this.systemWs?.dispose();
    this.fallbackSystemWs?.dispose();
    this.fallbackSystemWs = null;

    if (this.rpc) {
      const transport = this.rpc.getTransport();
      if (!this.hostFs && transport.persist) {
        void Promise.resolve(transport.persist()).catch(() => {});
      }
      this.rpc.close();
      this.rpc = null;
    }

    this.resync.dispose();
    this.systemBridge = null;
    this.runtime = null;
  }

  private finalizeRpcClose(runtime: SessionRuntime): void {
    this.systemBridge?.shutdownAll();
    if (this.rpcClosed) {
      return;
    }
    this.rpcClosed = true;
    if (!this.disposed) {
      runtime.core.clear_rpc_stream();
      if (this.status !== 'exited' && this.status !== 'error') {
        this.status = 'closed';
      }
    }
    this.resync.onClose();
    this.clearPeriodicSyncTimer();
    runtime.onClose?.();
    this.connected = false;
    this.unsavedWork = false;
    if (!this.disposed) {
      this.options.onClose?.();
    }
  }

  private bindHostFsFocusListeners(): void {
    if (!this.hostFs || this.disposed || this.unbindFocusListeners.length > 0) {
      return;
    }
    const triggerChecktime = (): void => {
      if (this.disposed) {
        return;
      }
      this.rpc?.getTransport().invalidateHostFsCache?.();
      if (this.connected && this.rpc?.isOpen()) {
        void this.rpc
          .sendRequest('nvim_exec_lua', [
            "vim.schedule(function() pcall(vim.cmd, 'checktime') end)",
            [],
          ])
          .catch(() => {});
      }
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onFocus = (): void => {
        triggerChecktime();
      };
      window.addEventListener('focus', onFocus);
      this.unbindFocusListeners.push(() => {
        window.removeEventListener('focus', onFocus);
      });
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      const onVisibilityChange = (): void => {
        if (document.visibilityState === 'visible') {
          triggerChecktime();
        }
      };
      document.addEventListener('visibilitychange', onVisibilityChange);
      this.unbindFocusListeners.push(() => {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      });
    }
  }

  private startPeriodicSyncTimer(): void {
    if (this.hostFs || this.disposed || this.periodicSyncTimer !== null) {
      return;
    }
    this.periodicSyncTimer = setInterval(() => {
      if (!this.disposed && this.connected && this.rpc?.isOpen()) {
        void this.syncIdbfs().catch(() => {});
      }
    }, this.syncIntervalMs);
  }

  private clearPeriodicSyncTimer(): void {
    if (this.periodicSyncTimer !== null) {
      clearInterval(this.periodicSyncTimer);
      this.periodicSyncTimer = null;
    }
  }

  private pushWorkspaceRootToLua(rootPath: string | null): void {
    if (this.disposed || !rootPath || !this.connected || !this.rpc || !this.rpc.isOpen()) {
      return;
    }
    void this.rpc
      .sendRequest('nvim_exec_lua', [
        'require("webnvim.vfs")._set_workspace_root(...)',
        [rootPath],
      ])
      .catch(() => {});
  }

  private fetchWithAbort(url: string): Promise<Response | null> {
    const fetchFn = this.fetchFn;
    if (!fetchFn || this.disposed || this.abortController.signal.aborted) {
      return Promise.resolve(null);
    }
    const signal = this.abortController.signal;
    return new Promise<Response | null>((resolve) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        resolve(null);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      void fetchFn(url, { cache: 'no-store', signal })
        .then((resp) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(resp);
        })
        .catch(() => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(null);
        });
    });
  }

  private async fetchWorkspaceRoot(): Promise<string | null> {
    if (this.cachedWorkspaceRoot) {
      return this.cachedWorkspaceRoot;
    }
    if (this.disposed || !this.systemWsEnabled || !this.fetchFn) {
      return null;
    }
    if (this.workspaceRootPromise) {
      return this.workspaceRootPromise;
    }
    this.workspaceRootPromise = (async () => {
      try {
        const resp = await this.fetchWithAbort(API_HEALTH_ROUTE);
        if (this.disposed || !resp || !resp.ok) {
          return null;
        }
        const contentType = resp.headers.get('content-type') ?? '';
        if (!contentType.toLowerCase().includes('application/json')) {
          return null;
        }
        const data = (await resp.json()) as Partial<DaemonHealthInfo> | null;
        if (this.disposed) {
          return null;
        }
        if (
          data &&
          typeof data === 'object' &&
          data.status === 'ok' &&
          typeof data.workspace_root === 'string' &&
          data.workspace_root.length > 0
        ) {
          this.cachedWorkspaceRoot = data.workspace_root;
          this.cachedFsRoots = Array.isArray(data.fs_roots)
            ? data.fs_roots.filter((r): r is string => typeof r === 'string' && r.length > 0)
            : [data.workspace_root];
          this.cachedHomeDir =
            typeof data.home_dir === 'string' && data.home_dir.length > 0 ? data.home_dir : null;
          this.pushWorkspaceRootToLua(this.cachedWorkspaceRoot);
          return this.cachedWorkspaceRoot;
        }
      } catch {
        // Health probe optional when running standalone without daemon
      } finally {
        this.workspaceRootPromise = null;
      }
      return this.cachedWorkspaceRoot;
    })();
    return this.workspaceRootPromise;
  }

  private async fetchNvimConfig(): Promise<Record<string, string>> {
    if (this.disposed || !this.systemWsEnabled || !this.fetchFn) {
      return {};
    }
    try {
      const resp = await this.fetchWithAbort(API_NVIM_CONFIG_ROUTE);
      if (this.disposed || !resp || !resp.ok) {
        return {};
      }
      const contentType = resp.headers.get('content-type') ?? '';
      if (!contentType.toLowerCase().includes('application/json')) {
        return {};
      }
      const data = (await resp.json()) as Partial<NvimConfigResponse> | null;
      if (this.disposed || !data || typeof data !== 'object' || !data.files || typeof data.files !== 'object') {
        return {};
      }
      const files: Record<string, string> = {};
      for (const [relPath, content] of Object.entries(data.files)) {
        if (typeof content === 'string') {
          files[relPath] = content;
        }
      }
      return files;
    } catch {
      // Config hydration optional when running standalone without daemon
      return {};
    }
  }

  private async ensureSystemWsConnected(): Promise<void> {
    if (!this.systemWs || this.disposed) {
      throw new Error('System WebSocket is disabled');
    }
    await this.systemWs.waitUntilOpen();
    if (this.disposed) {
      throw new Error('Session disposed');
    }
    if (!this.cachedWorkspaceRoot) {
      await this.fetchWorkspaceRoot();
    }
  }

  private async syncIdbfs(explicitMounts?: IdbfsMountSnapshot[]): Promise<void> {
    if (this.hostFs) {
      return;
    }
    let mounts = explicitMounts;
    if (!mounts && !this.disposed && this.connected && this.rpc?.isOpen()) {
      const raw = await this.rpc
        .sendRequest('nvim_exec_lua', [
          'return require("webnvim.vfs")._collect_persist_snapshot()',
          [],
        ])
        .catch(() => null);
      mounts = parseIdbfsMountSnapshots(raw);
    }
    if (!this.disposed && mounts && mounts.length > 0) {
      await persistIdbfsSnapshots(mounts);
    }
  }
}
