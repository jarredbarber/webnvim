import {
  API_HEALTH_ROUTE,
  ClipboardBridge,
  NOTIFY_IMAGE,
  NOTIFY_OPEN_URL,
  NOTIFY_PREVIEW,
  NOTIFY_SETTINGS,
  NOTIFY_UNSAVED_STATE,
  RpcClient,
  SystemWsClient,
  parseImagePayload,
  parsePreviewPayload,
  parseUnsavedStatePayload,
  prewarmWorker,
  type DaemonHealthInfo,
  type ImagePayload,
  type MouseAction,
  type MouseButton,
  type PreviewPayload,
  type PrewarmedWorker,
  type RpcTransport,
  type WhenBlocked,
} from '../net';
import { parseLuaSettingsNotification, saveDeviceSettings } from './settingsStore';
import { parseStartupArgs } from './startupArgs';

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
  process_rpc_stream(chunk: Uint8Array): boolean;
  pending_non_redraw_count(): number;
  pop_non_redraw_frame(): Uint8Array;
  mode_id(): number;
  mode_name(): string;
  title_id(): number;
  title(): string;
  bell_count(): number;
}

export interface SessionRuntime {
  core: SessionCoreTarget;
  prepareAttach: () => { cols: number; rows: number };
  getGridSize: () => { cols: number; rows: number };
  scheduleRender: (triggerMs?: number) => void;
  /** Loads an inline image and resolves with its size in cells. */
  loadImage?: (request: ImagePayload) => Promise<{ cols: number; rows: number } | null>;
  onBeforeOpen?: () => void;
  onRedrawFlush?: (wasmStartMs: number, wasmEndMs: number) => void;
  onInputRecorded?: (sentAtMs: number) => void;
  onClose?: () => void;
}

export interface SessionHostProbes {
  workspaceRoot: string | null;
  homeDir: string | null;
  hostPath: string | null;
  hostShell: string | null;
  runtimeDir: string | null;
}

export interface SessionLifecycleOptions {
  transport?: RpcTransport;
  workerUrl?: string;
  wasmBaseUrl?: string;
  systemWsUrl?: string | false;
  systemWsClient?: SystemWsClient;
  onModeChange?: (mode: string) => void;
  /** The text of `set_title`; empty when Neovim clears the title. */
  onTitle?: (title: string) => void;
  onBell?: () => void;
  onNotification?: (method: string, params: unknown[]) => void;
  onPreview?: (payload: PreviewPayload) => void;
  /** The URL is untrusted text. */
  onOpenUrl?: (url: string) => void;
  onConnected?: () => void;
  onExit?: (code: number) => void;
  onClose?: () => void;
  onError?: (message: string) => void;
  isClipboardSyncEnabled?: () => boolean;
  fetch?: typeof fetch;
}

/**
 * Owns the Neovim session lifecycle: host probes, `SystemWsClient`, `ClipboardBridge`, `RpcClient`/`WorkerTransport` startup, UI attach, exit/close/error
 * tracking, and teardown.
 */
const FOCUS_CHECKTIME_COOLDOWN_MS = 250;

export class SessionLifecycle {
  private readonly options: SessionLifecycleOptions;
  private readonly clipboardBridge: ClipboardBridge;
  private readonly systemWsEnabled: boolean;
  private readonly explicitSystemWsClient: boolean;
  private readonly systemWs: SystemWsClient | null;
  private readonly fetchFn: typeof fetch | null;
  private readonly abortController = new AbortController();

  private rpc: RpcClient | null = null;
  private prewarmedWorker: PrewarmedWorker | null = null;
  private runtime: SessionRuntime | null = null;
  private unbindSystemWs: Array<() => void> = [];
  private unbindFocusListeners: Array<() => void> = [];

  private cachedWorkspaceRoot: string | null = null;
  private cachedHomeDir: string | null = null;
  private cachedHostPath: string | null = null;
  private cachedHostShell: string | null = null;
  private cachedRuntimeDir: string | null = null;
  private workspaceRootPromise: Promise<string | null> | null = null;
  private initialProbesPromise: Promise<SessionHostProbes> | null = null;
  private initialProbesResult: SessionHostProbes | null = null;

  private started = false;
  private disposed = false;
  private connected = false;
  private rpcClosed = false;
  /** Advances when a session opens or ends, so a late `nvim_ui_attach` reply is ignored. */
  private attachGeneration = 0;
  private lastModeId = 0;
  private lastTitleId = 0;
  private lastBellCount = 0;
  private status: SessionStatus = 'idle';
  private exitCode: number | null = null;
  private lastError: string | null = null;
  private unsavedWork = false;

  constructor(options: SessionLifecycleOptions = {}) {
    this.options = options;
    this.clipboardBridge = new ClipboardBridge({
      isClipboardSyncEnabled: options.isClipboardSyncEnabled ?? (() => true),
    });

    this.systemWsEnabled = options.systemWsUrl !== false;
    this.explicitSystemWsClient = Boolean(options.systemWsClient);
    this.systemWs =
      options.systemWsClient ??
      (this.systemWsEnabled
        ? new SystemWsClient({
            url: typeof options.systemWsUrl === 'string' ? options.systemWsUrl : undefined,
          })
        : null);

    this.fetchFn =
      options.fetch ??
      (typeof window !== 'undefined' && typeof fetch === 'function' ? fetch : null);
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

  /** Closing the page loses unsaved buffers and stops terminals. */
  shouldWarnOnClose(): boolean {
    if (!this.isConnected() || this.status !== 'connected') return false;
    return this.unsavedWork || Boolean(this.rpc?.getTransport().hasRunningTerminal?.());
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

  preloadWorker(): void {
    if (this.disposed || this.started || this.prewarmedWorker || this.options.transport) {
      return;
    }
    if (typeof SharedArrayBuffer === 'undefined' || typeof Worker === 'undefined') {
      return;
    }
    if (typeof window !== 'undefined' && globalThis.crossOriginIsolated === false) {
      return;
    }
    try {
      this.prewarmedWorker = prewarmWorker({
        workerUrl: this.options.workerUrl,
        wasmBaseUrl: this.options.wasmBaseUrl,
      });
    } catch {
      this.prewarmedWorker = null;
    }
  }

  probeHost(): Promise<SessionHostProbes> {
    if (this.disposed) {
      return Promise.resolve({
        workspaceRoot: this.cachedWorkspaceRoot,
        homeDir: this.cachedHomeDir,
        hostPath: this.cachedHostPath,
        hostShell: this.cachedHostShell,
        runtimeDir: this.cachedRuntimeDir,
      });
    }
    if (this.initialProbesResult) {
      return Promise.resolve(this.initialProbesResult);
    }
    if (!this.initialProbesPromise) {
      this.initialProbesPromise = this.fetchWorkspaceRoot().then((workspaceRoot) => {
        const result: SessionHostProbes = {
          workspaceRoot,
          homeDir: this.cachedHomeDir,
          hostPath: this.cachedHostPath,
          hostShell: this.cachedHostShell,
          runtimeDir: this.cachedRuntimeDir,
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
    this.lastTitleId = runtime.core.title_id();
    this.lastBellCount = runtime.core.bell_count();

    const probes = this.initialProbesResult ?? (await this.probeHost());
    if (this.disposed) {
      return;
    }

    const prewarmedWorker = this.prewarmedWorker;
    this.prewarmedWorker = null;

    const rpc = new RpcClient({
      transport: this.options.transport,
      workerUrl: this.options.workerUrl,
      wasmBaseUrl: this.options.wasmBaseUrl,
      prewarmedWorker,
      workspaceRoot: probes.workspaceRoot,
      startupArgs: parseStartupArgs(globalThis.location?.search ?? ''),
      homeDir: probes.homeDir,
      hostPath: probes.hostPath,
      hostShell: probes.hostShell,
      runtimeDir: probes.runtimeDir,
      systemClient: this.systemWs,
      onOpen: () => {
        if (this.disposed || !this.rpc) return;
        this.exitCode = null;
        this.lastError = null;
        this.unsavedWork = false;
        this.status = 'attaching';
        runtime.onBeforeOpen?.();
        const gen = ++this.attachGeneration;
        const { cols, rows } = runtime.prepareAttach();
        void this.rpc
          .attachUi(cols, rows)
          .then(() => {
            if (!this.disposed && gen === this.attachGeneration && this.rpc?.isOpen()) {
              this.connected = true;
              this.status = 'connected';
              this.options.onConnected?.();
            }
          })
          .catch((err) => {
            if (gen === this.attachGeneration) {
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
        const wasmStartMs = performance.now();
        const flushed = runtime.core.process_rpc_stream(chunk);
        const wasmEndMs = performance.now();

        while (!this.disposed && runtime.core.pending_non_redraw_count() > 0) {
          const frame = runtime.core.pop_non_redraw_frame();
          if (frame.length > 0) {
            this.rpc.dispatchControlFrame(frame);
          }
        }

        if (this.disposed) return;

        const nextModeId = runtime.core.mode_id();
        if (nextModeId !== this.lastModeId) {
          this.lastModeId = nextModeId;
          this.options.onModeChange?.(runtime.core.mode_name());
        }
        const nextTitleId = runtime.core.title_id();
        if (nextTitleId !== this.lastTitleId) {
          this.lastTitleId = nextTitleId;
          this.options.onTitle?.(runtime.core.title());
        }
        const nextBellCount = runtime.core.bell_count();
        if (nextBellCount !== this.lastBellCount) {
          this.lastBellCount = nextBellCount;
          this.options.onBell?.();
        }
        if (flushed) {
          runtime.onRedrawFlush?.(wasmStartMs, wasmEndMs);
          runtime.scheduleRender(wasmEndMs);
        }
      },
      onNotification: (method, params) => {
        if (this.disposed) return;
        if (method === NOTIFY_IMAGE) {
          const request = parseImagePayload(params);
          if (request) {
            void this.showImage(runtime, request).catch((err) => {
              console.warn('[webnvim] image failed:', err);
            });
          }
          return;
        }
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
        if (method === NOTIFY_PREVIEW) {
          if (this.status !== 'exited' && this.status !== 'closed' && this.status !== 'error') {
            const parsed = parsePreviewPayload(params);
            if (parsed) {
              this.options.onPreview?.(parsed);
            }
          }
          return;
        }
        if (method === NOTIFY_OPEN_URL) {
          if (typeof params[0] === 'string') {
            this.options.onOpenUrl?.(params[0]);
          }
          return;
        }
        void this.clipboardBridge.handleNotification(method, params).then((handled) => {
          if (!handled && !this.disposed) {
            this.options.onNotification?.(method, params);
          }
        });
      },
      onRequest: (_msgid, method, params, reply) => {
        if (this.disposed) {
          reply('editor disposed', null);
          return;
        }
        void (async () => {
          try {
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
        if (this.disposed) return;
        this.connected = false;
        this.exitCode = code;
        this.unsavedWork = false;
        this.status = 'exited';
        if (code !== 0 && !this.lastError) {
          this.lastError = `Neovim exited with code ${code}`;
        }
        this.attachGeneration += 1;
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

    this.bindHostFsFocusListeners();

    if (this.systemWs) {
      this.unbindSystemWs.push(
        this.systemWs.onOpen(() => {
          if (!this.disposed) {
            void this.fetchWorkspaceRoot();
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

  private async showImage(runtime: SessionRuntime, request: ImagePayload): Promise<void> {
    const size = await runtime.loadImage?.(request);
    const rpc = this.rpc;
    if (!size || this.disposed || !rpc?.isOpen()) return;
    runtime.scheduleRender();
    await rpc.sendRequest('nvim_exec_lua', [
      "require('webnvim.image').resize(...)",
      [request.id, size.cols, size.rows],
    ]);
  }

  sendInput(keys: string, eventTimeMs?: number): void {
    if (this.disposed || !this.rpc) {
      return;
    }
    if (this.rpc.isOpen()) {
      this.runtime?.onInputRecorded?.(
        typeof eventTimeMs === 'number' && Number.isFinite(eventTimeMs) && eventTimeMs > 0
          ? eventTimeMs
          : performance.now(),
      );
    }
    this.rpc.sendInput(keys);
  }

  paste(text: string, eventTimeMs?: number): void {
    if (this.disposed || !this.rpc) {
      return;
    }
    if (this.rpc.isOpen()) {
      this.runtime?.onInputRecorded?.(
        typeof eventTimeMs === 'number' && Number.isFinite(eventTimeMs) && eventTimeMs > 0
          ? eventTimeMs
          : performance.now(),
      );
    }
    void this.rpc.paste(text).catch((err) => {
      console.warn('[webnvim] paste failed:', err);
    });
  }

  execLua(code: string, args: unknown[]): void {
    if (this.disposed || !this.rpc?.isOpen()) return;
    this.rpc.sendRequest('nvim_exec_lua', [code, args]).catch((err) => {
      console.warn('[webnvim] lua call failed:', err);
    });
  }

  /** Like `execLua`, but in order with typed input, mouse input and pastes. */
  async callLuaInOrder(
    code: string,
    args: unknown[],
    whenBlocked: WhenBlocked,
  ): Promise<unknown> {
    if (this.disposed || !this.rpc?.isOpen()) return null;
    try {
      return await this.rpc.callLuaInOrder(code, args, whenBlocked);
    } catch (err) {
      console.warn('[webnvim] lua call failed:', err);
      return null;
    }
  }

  sendMouseInput(
    button: MouseButton,
    action: MouseAction,
    modifier: string,
    grid: number,
    row: number,
    col: number,
    eventTimeMs?: number,
  ): void {
    if (this.disposed || !this.rpc) {
      return;
    }
    if (this.rpc.isOpen()) {
      this.runtime?.onInputRecorded?.(
        typeof eventTimeMs === 'number' && Number.isFinite(eventTimeMs) && eventTimeMs > 0
          ? eventTimeMs
          : performance.now(),
      );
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

    for (const unbind of this.unbindFocusListeners) {
      unbind();
    }
    this.unbindFocusListeners = [];

    for (const unbind of this.unbindSystemWs) {
      unbind();
    }
    this.unbindSystemWs = [];

    if (this.prewarmedWorker) {
      this.prewarmedWorker.worker.terminate();
      this.prewarmedWorker = null;
    }
    if (this.rpc) {
      this.rpc.close();
      this.rpc = null;
    }
    // After the close, which stops the processes over this connection.
    this.systemWs?.dispose();

    this.attachGeneration += 1;
    this.runtime = null;
  }

  private finalizeRpcClose(runtime: SessionRuntime): void {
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
    this.attachGeneration += 1;
    runtime.onClose?.();
    this.connected = false;
    this.unsavedWork = false;
    if (!this.disposed) {
      this.options.onClose?.();
    }
  }

  private bindHostFsFocusListeners(): void {
    if (this.disposed || this.unbindFocusListeners.length > 0) {
      return;
    }
    let inFlight = false;
    let lastTriggerMs = -Infinity;
    const triggerChecktime = (): void => {
      if (this.disposed || !this.connected || !this.rpc?.isOpen()) {
        return;
      }
      const now = performance.now();
      if (inFlight || now - lastTriggerMs < FOCUS_CHECKTIME_COOLDOWN_MS) {
        return;
      }
      inFlight = true;
      lastTriggerMs = now;
      const rpc = this.rpc;
      const transport = rpc.getTransport();
      const run = async (): Promise<void> => {
        if (transport.revalidateCache) {
          const enabled = await rpc.sendRequest('nvim_exec_lua', [
            'return require("webnvim.settings").resolve().focus_check',
            [],
          ]);
          if (enabled === false || this.disposed || !this.connected || !this.rpc?.isOpen()) {
            return;
          }
          const ok = await transport.revalidateCache();
          if (!ok || this.disposed || !this.connected || !this.rpc?.isOpen()) {
            return;
          }
          await this.rpc.sendRequest('nvim_exec_lua', ['require("webnvim.vfs").run_checktime()', []]);
        } else {
          await rpc.sendRequest('nvim_exec_lua', ['require("webnvim.vfs").focus_checktime()', []]);
        }
      };
      void run()
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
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
          this.cachedHomeDir =
            typeof data.home_dir === 'string' && data.home_dir.length > 0 ? data.home_dir : null;
          this.cachedHostPath = data.path ?? null;
          this.cachedHostShell = data.shell ?? null;
          this.cachedRuntimeDir = data.runtime_dir ?? null;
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
}
