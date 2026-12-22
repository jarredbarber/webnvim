import initWasm, { WebNvimCore, type InitOutput } from '../wasm-pkg/webnvim_wasm';
import {
  CanvasMetricsCache,
  KeyboardController,
  MouseController,
  createEditorInputElement,
} from '../input';
import {
  API_HEALTH_ROUTE,
  API_NVIM_CONFIG_ROUTE,
  ClipboardBridge,
  NOTIFY_SETTINGS,
  RpcClient,
  SystemBridge,
  SystemWsClient,
  parseIdbfsMountSnapshots,
  persistIdbfsSnapshots,
  type DaemonHealthInfo,
  type IdbfsMountSnapshot,
  type NvimConfigResponse,
  type RpcTransport,
  type SystemWsAuthConfig,
} from '../net';
import { ImageManager, normalizeDpr, WebGL2Renderer } from '../renderer';
import {
  createDefaultDeviceSettings,
  parseLuaSettingsNotification,
  saveDeviceSettings,
  subscribeDeviceSettings,
  type DeviceSettings,
} from './settingsStore';

export interface WebNvimLayerInfo {
  gridId: number;
  winId: number;
  kind: number;
  isFloating: boolean;
  focusable: boolean;
  zindex: number;
  row: number;
  col: number;
  width: number;
  height: number;
  clipX: number;
  clipY: number;
  clipW: number;
  clipH: number;
  viewportTopline: number;
  marginTop: number;
  marginBottom: number;
  marginLeft: number;
  marginRight: number;
}

export interface WebNvimImageInfo {
  imageId: string;
  src: string;
  gridId: number;
  winId: number;
  row: number;
  col: number;
  width: number;
  height: number;
  zindex: number;
  status: 'loading' | 'ready' | 'error';
  naturalWidth: number;
  naturalHeight: number;
  screenX: number;
  screenY: number;
  screenW: number;
  screenH: number;
  clipX: number;
  clipY: number;
  clipW: number;
  clipH: number;
  visible: boolean;
}

export interface WebNvimCursorRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WebNvimAnimationState {
  hasActiveAnimations: boolean;
  smoothScrollEnabled: boolean;
  cursorAnimationEnabled: boolean;
  cursorAnimating: boolean;
  cursorRect: WebNvimCursorRect;
  cursorTargetRect: WebNvimCursorRect;
  cursorShape: number;
  scrollOffsets: Record<number, number>;
  renderCount: number;
}

export interface WebNvimLatencyStats {
  sampleCount: number;
  lastInputToRedrawMs: number;
  lastWasmMs: number;
  lastRenderMs: number;
  p50InputToRedrawMs: number;
  p95InputToRedrawMs: number;
}

export interface WebNvimDebugApi {
  isConnected: () => boolean;
  isSystemConnected: () => boolean;
  workspaceRoot: () => string | null;
  cols: () => number;
  rows: () => number;
  cursorGrid: () => number;
  cursorRow: () => number;
  cursorCol: () => number;
  mode: () => string;
  getRowText: (row: number) => string;
  getGridRowText: (gridId: number, row: number) => string;
  layerCount: () => number;
  getLayers: () => WebNvimLayerInfo[];
  imageCount: () => number;
  getImages: () => WebNvimImageInfo[];
  hitTest: (
    xPx: number,
    yPx: number,
  ) => { gridId: number; row: number; col: number; isFloating: boolean };
  glyphCount: () => number;
  bgCount: () => number;
  primitiveCount: () => number;
  fontSize: () => number;
  lineHeight: () => number;
  settings: () => DeviceSettings;
  cellWidth: () => number;
  cellHeight: () => number;
  setBackdropBlur: (enabled: boolean) => void;
  isBackdropBlurEnabled: () => boolean;
  animationState: () => WebNvimAnimationState;
  latencyStats: () => WebNvimLatencyStats;
}

declare global {
  interface Window {
    __webnvim?: WebNvimDebugApi;
  }
}

export const DEFAULT_RESYNC_SETTLE_DELAY_MS = 150;
export const STALLED_FRAME_THRESHOLD_SECS = 2.0;
export const STALLED_FRAME_SETTLE_DT_SECS = 1.0;

const WASM_URL = new URL('../wasm-pkg/webnvim_wasm_bg.wasm', import.meta.url);
let cachedWasmExports: InitOutput | null = null;

export function computeAnimationStepDt(nowMs: number, lastFrameTimeMs: number): number {
  const rawDt = (nowMs - lastFrameTimeMs) / 1000;
  if (!Number.isFinite(rawDt)) return 0.0001;
  if (rawDt > STALLED_FRAME_THRESHOLD_SECS) return STALLED_FRAME_SETTLE_DT_SECS;
  return Math.min(0.10, Math.max(0.0001, rawDt));
}

export function computeInitialAnimationStepDt(nowMs: number, redrawReceivedMs: number): number {
  const rawDt = (nowMs - redrawReceivedMs) / 1000;
  if (!Number.isFinite(rawDt)) return 0.0001;
  return Math.min(0.05, Math.max(0.0001, rawDt));
}

function computeLatencyPercentile(sortedSamples: number[], quantile: number): number {
  if (sortedSamples.length === 0) return 0;
  const idx = Math.min(
    sortedSamples.length - 1,
    Math.max(0, Math.ceil(sortedSamples.length * quantile) - 1),
  );
  return sortedSamples[idx];
}

export class InputLatencyTracker {
  private readonly pendingSentAtMs: number[] = [];
  private readonly samples: number[] = [];
  private lastInputToRedrawMs = 0;
  private lastWasmMs = 0;
  private lastRenderMs = 0;
  private readonly maxPending: number;
  private readonly maxSamples: number;

  constructor(options: { maxPending?: number; maxSamples?: number } = {}) {
    this.maxPending = options.maxPending ?? 64;
    this.maxSamples = options.maxSamples ?? 512;
  }

  recordInput(sentAtMs: number): void {
    if (this.pendingSentAtMs.length >= this.maxPending) {
      this.pendingSentAtMs.shift();
    }
    this.pendingSentAtMs.push(sentAtMs);
  }

  recordRedrawFlush(wasmStartMs: number, wasmEndMs: number): void {
    this.lastWasmMs = Math.max(0, wasmEndMs - wasmStartMs);
    if (this.pendingSentAtMs.length === 0) {
      return;
    }
    const oldestSentAtMs = this.pendingSentAtMs[0];
    this.pendingSentAtMs.length = 0;
    const elapsed = Math.max(0, wasmEndMs - oldestSentAtMs);
    this.lastInputToRedrawMs = elapsed;
    this.samples.push(elapsed);
    if (this.samples.length > this.maxSamples) {
      this.samples.shift();
    }
  }

  recordRender(renderMs: number): void {
    this.lastRenderMs = Math.max(0, renderMs);
  }

  clearPending(): void {
    this.pendingSentAtMs.length = 0;
  }

  pendingCount(): number {
    return this.pendingSentAtMs.length;
  }

  stats(): WebNvimLatencyStats {
    const sorted = [...this.samples].sort((a, b) => a - b);
    return {
      sampleCount: this.samples.length,
      lastInputToRedrawMs: this.lastInputToRedrawMs,
      lastWasmMs: this.lastWasmMs,
      lastRenderMs: this.lastRenderMs,
      p50InputToRedrawMs: computeLatencyPercentile(sorted, 0.5),
      p95InputToRedrawMs: computeLatencyPercentile(sorted, 0.95),
    };
  }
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

export interface MountEditorOptions {
  transport?: RpcTransport;
  workerUrl?: string;
  wasmBaseUrl?: string;
  systemWsUrl?: string | false;
  systemWsAuth?:
    | SystemWsAuthConfig
    | (() => SystemWsAuthConfig | Promise<SystemWsAuthConfig | null | undefined> | null | undefined);
  systemWsClient?: SystemWsClient;
  onModeChange?: (mode: string) => void;
  onNotification?: (method: string, params: unknown[]) => void;
}

export interface EditorHandle {
  dispose: () => void;
}

export async function mountEditorView(
  root: HTMLElement,
  options?: MountEditorOptions,
): Promise<EditorHandle> {
  let disposed = false;

  const shell = document.createElement('div');
  shell.className = 'editor-shell';

  const canvas = document.createElement('canvas');
  canvas.id = 'editor-canvas';
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', 'Neovim editor canvas');

  const editorInput = createEditorInputElement();
  shell.append(editorInput, canvas);
  root.replaceChildren(shell);

  let activeSettings = createDefaultDeviceSettings();
  let activeFontSize = activeSettings.fontSize;
  let activeLineHeight = activeSettings.lineHeight;

  const clipboardBridge = new ClipboardBridge({
    isClipboardSyncEnabled: () => activeSettings.clipboardSync,
  });

  const systemWsEnabled = options?.systemWsUrl !== false;
  const authOption = options?.systemWsAuth;
  const systemWs =
    options?.systemWsClient ??
    (systemWsEnabled
      ? new SystemWsClient({
          url: typeof options?.systemWsUrl === 'string' ? options.systemWsUrl : undefined,
          auth: typeof authOption === 'function' ? undefined : authOption,
          getAuth: typeof authOption === 'function' ? authOption : undefined,
        })
      : null);

  let cachedWorkspaceRoot: string | null = null;
  let workspaceRootPromise: Promise<string | null> | null = null;
  let connected = false;
  let rpcRef: RpcClient | null = null;

  const pushWorkspaceRootToLua = (rootPath: string | null): void => {
    if (disposed || !rootPath || !connected || !rpcRef || !rpcRef.isOpen()) {
      return;
    }
    void rpcRef
      .sendRequest('nvim_exec_lua', ['require("webnvim.vfs")._set_workspace_root(...)', [rootPath]])
      .catch(() => {});
  };

  const fetchWorkspaceRoot = async (): Promise<string | null> => {
    if (cachedWorkspaceRoot) {
      return cachedWorkspaceRoot;
    }
    if (!systemWsEnabled || typeof window === 'undefined' || typeof fetch !== 'function') {
      return null;
    }
    if (workspaceRootPromise) {
      return workspaceRootPromise;
    }
    workspaceRootPromise = (async () => {
      try {
        const resp = await fetch(API_HEALTH_ROUTE, { cache: 'no-store' });
        if (!resp.ok) {
          return null;
        }
        const contentType = resp.headers.get('content-type') ?? '';
        if (!contentType.toLowerCase().includes('application/json')) {
          return null;
        }
        const data = (await resp.json()) as Partial<DaemonHealthInfo> | null;
        if (
          data &&
          typeof data === 'object' &&
          data.status === 'ok' &&
          typeof data.workspace_root === 'string' &&
          data.workspace_root.length > 0
        ) {
          cachedWorkspaceRoot = data.workspace_root;
          pushWorkspaceRootToLua(cachedWorkspaceRoot);
          return cachedWorkspaceRoot;
        }
      } catch {
        // Health probe optional when running standalone without daemon
      } finally {
        workspaceRootPromise = null;
      }
      return cachedWorkspaceRoot;
    })();
    return workspaceRootPromise;
  };

  const fetchNvimConfig = async (): Promise<Record<string, string>> => {
    if (!systemWsEnabled || typeof window === 'undefined' || typeof fetch !== 'function') {
      return {};
    }
    try {
      const resp = await fetch(API_NVIM_CONFIG_ROUTE, { cache: 'no-store' });
      if (!resp.ok) {
        return {};
      }
      const contentType = resp.headers.get('content-type') ?? '';
      if (!contentType.toLowerCase().includes('application/json')) {
        return {};
      }
      const data = (await resp.json()) as Partial<NvimConfigResponse> | null;
      if (!data || typeof data !== 'object' || !data.files || typeof data.files !== 'object') {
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
  };

  const ensureSystemWsConnected = async (): Promise<void> => {
    if (!systemWs || disposed) {
      throw new Error('System WebSocket is disabled');
    }
    await systemWs.waitUntilOpen();
    if (!cachedWorkspaceRoot) {
      await fetchWorkspaceRoot();
    }
  };

  const initialWorkspaceRootPromise = fetchWorkspaceRoot();
  const initialNvimConfigPromise = fetchNvimConfig();

  const wasmExports =
    cachedWasmExports ??
    (await (async () => {
      const resp = await fetch(WASM_URL).catch(() => null);
      const out = await (resp?.ok ? initWasm({ module_or_path: resp }) : initWasm());
      cachedWasmExports = out;
      return out;
    })());

  const [initialWorkspaceRoot, initialNvimConfigFiles] = await Promise.all([
    initialWorkspaceRootPromise,
    initialNvimConfigPromise,
  ]);

  if (disposed || !shell.isConnected) {
    return { dispose: () => {} };
  }

  const dpr = normalizeDpr(window.devicePixelRatio);
  const core = new WebNvimCore(activeFontSize, activeLineHeight, dpr);
  let renderer: WebGL2Renderer;
  try {
    renderer = new WebGL2Renderer(canvas, wasmExports.memory);
  } catch (err) {
    core.free();
    throw err;
  }

  let lastCols = 0;
  let lastRows = 0;
  let lastModeId = core.mode_id();
  let rafId: number | null = null;
  let needsRender = false;
  let lastFrameTimeMs: number | null = null;
  let pendingAnimStartMs: number | null = null;
  const latencyTracker = new InputLatencyTracker();
  let renderCount = 0;
  const resync = new MultigridResyncController();
  const canvasMetrics = new CanvasMetricsCache(canvas);

  const tickFrame = (nowMs: number): void => {
    rafId = null;
    if (disposed) return;

    let shouldDraw = needsRender;
    needsRender = false;

    if (core.rebuild_if_dirty()) {
      shouldDraw = true;
    }

    const animOriginMs = lastFrameTimeMs ?? pendingAnimStartMs;
    pendingAnimStartMs = null;
    if (animOriginMs !== null && core.has_active_animations()) {
      const dt =
        lastFrameTimeMs !== null
          ? computeAnimationStepDt(nowMs, lastFrameTimeMs)
          : computeInitialAnimationStepDt(nowMs, animOriginMs);
      if (core.step_animations(dt)) {
        shouldDraw = true;
      }
    }

    if (shouldDraw) {
      const renderStartMs = performance.now();
      renderer.render(core, imageManager);
      latencyTracker.recordRender(performance.now() - renderStartMs);
      renderCount += 1;
    }

    if (core.has_active_animations() || needsRender) {
      lastFrameTimeMs = nowMs;
      rafId = requestAnimationFrame(tickFrame);
    } else {
      lastFrameTimeMs = null;
    }
  };

  const scheduleRender = (triggerMs = performance.now()): void => {
    if (disposed) return;
    needsRender = true;
    if (lastFrameTimeMs === null) {
      pendingAnimStartMs = triggerMs;
    }
    if (rafId !== null) return;
    rafId = requestAnimationFrame(tickFrame);
  };

  const reducedMotionQuery =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;

  const syncAnimationPrefs = (): void => {
    if (disposed) return;
    const reducedMotion = reducedMotionQuery?.matches ?? false;
    core.set_animation_prefs(
      activeSettings.smoothScroll && !reducedMotion,
      activeSettings.cursorAnimation && !reducedMotion,
    );
    scheduleRender();
  };

  const imageManager = new ImageManager({
    onChange: scheduleRender,
    getTargetRasterScale: () => window.devicePixelRatio || 1,
  });

  const applyCanvasMetrics = (notifyResize: boolean): void => {
    if (disposed) return;
    const next = renderer.measureAndResizeCanvas(core, activeFontSize, activeLineHeight);
    canvasMetrics.update(next.rect);
    scheduleRender();
    if (next.cols !== lastCols || next.rows !== lastRows) {
      lastCols = next.cols;
      lastRows = next.rows;
      if (notifyResize && rpc.isOpen()) {
        void rpc.tryResize(next.cols, next.rows).catch(() => {});
      }
    }
  };

  const dims = renderer.measureAndResizeCanvas(core, activeFontSize, activeLineHeight);
  canvasMetrics.update(dims.rect);
  lastCols = dims.cols;
  lastRows = dims.rows;
  syncAnimationPrefs();

  const rpc = new RpcClient({
    transport: options?.transport,
    workerUrl: options?.workerUrl,
    wasmBaseUrl: options?.wasmBaseUrl,
    workspaceRoot: initialWorkspaceRoot,
    nvimConfigFiles: initialNvimConfigFiles,
    onOpen: () => {
      if (disposed) return;
      latencyTracker.clearPending();
      const gen = resync.onOpen();
      const currentDims = renderer.measureAndResizeCanvas(
        core,
        activeFontSize,
        activeLineHeight,
      );
      canvasMetrics.update(currentDims.rect);
      lastCols = currentDims.cols;
      lastRows = currentDims.rows;
      core.clear_rpc_stream();
      core.prepare_reattach();
      void rpc
        .attachUi(lastCols, lastRows)
        .then(() => {
          if (!disposed && resync.isCurrentGeneration(gen) && rpc.isOpen()) {
            connected = true;
            pushWorkspaceRootToLua(cachedWorkspaceRoot);
          }
        })
        .catch(() => {
          if (resync.isCurrentGeneration(gen)) {
            connected = false;
          }
        });
    },
    onStreamBytes: (chunk) => {
      if (disposed) return;
      const resyncing = resync.isResyncInFlight();
      const wasmStartMs = performance.now();
      const flushed = core.process_rpc_stream(chunk, !resyncing);
      const wasmEndMs = performance.now();

      while (!disposed && core.pending_non_redraw_count() > 0) {
        const frame = core.pop_non_redraw_frame();
        if (frame.length > 0) {
          rpc.dispatchControlFrame(frame);
        }
      }

      if (disposed || resyncing) return;

      const nextModeId = core.mode_id();
      if (nextModeId !== lastModeId) {
        lastModeId = nextModeId;
        options?.onModeChange?.(core.mode_name());
      }
      if (flushed) {
        latencyTracker.recordRedrawFlush(wasmStartMs, wasmEndMs);
        const started = resync.onRedrawFlush(
          core.needs_multigrid_resync(),
          rpc.isOpen(),
          async (gen) => {
            const tmpCols = lastCols > 11 ? lastCols - 1 : lastCols + 1;
            await rpc.sendRequest('nvim_ui_detach', []);
            if (disposed || !resync.isCurrentGeneration(gen) || !rpc.isOpen()) return;
            await rpc.sendRequest('nvim_ui_attach', [
              tmpCols,
              lastRows,
              { ext_linegrid: true, ext_multigrid: false, rgb: true },
            ]);
            if (disposed || !resync.isCurrentGeneration(gen) || !rpc.isOpen()) return;
            await rpc.sendRequest('nvim_ui_detach', []);
            if (disposed || !resync.isCurrentGeneration(gen) || !rpc.isOpen()) return;
            core.clear_rpc_stream();
      core.prepare_reattach();
            resync.clearInFlightForReattach(gen);
            await rpc.attachUi(lastCols, lastRows);
          },
          () => core.needs_multigrid_resync(),
          () => !disposed && rpc.isOpen(),
        );
        if (started) {
          return;
        }
        scheduleRender(wasmEndMs);
      }
    },
    onNotification: (method, params) => {
      if (disposed) return;
      if (method === NOTIFY_SETTINGS) {
        const parsed = parseLuaSettingsNotification(params);
        if (parsed) {
          saveDeviceSettings(parsed);
        }
        return;
      }
      if (imageManager.handleNotification(method, params)) {
        return;
      }
      void systemBridge.handleNotification(method, params).then((sysHandled) => {
        if (sysHandled || disposed) return;
        void clipboardBridge.handleNotification(method, params).then((handled) => {
          if (!handled && !disposed) {
            options?.onNotification?.(method, params);
          }
        });
      });
    },
    onRequest: (_msgid, method, params, reply) => {
      if (disposed) {
        reply('editor disposed', null);
        return;
      }
      void (async () => {
        try {
          const sysResult = await systemBridge.handleRequest(method, params);
          if (disposed) return;
          if (sysResult.handled) {
            if (sysResult.error !== undefined) {
              reply(sysResult.error, null);
            } else {
              reply(null, sysResult.result ?? null);
            }
            return;
          }
          const result = await clipboardBridge.handleRequest(method);
          if (disposed) return;
          if (result !== null) {
            reply(null, result);
          } else {
            reply(`unhandled rpc request: ${method}`, null);
          }
        } catch (err) {
          if (disposed) return;
          reply(err instanceof Error ? err.message : String(err), null);
        }
      })();
    },
    onClose: () => {
      if (!disposed) {
        core.clear_rpc_stream();
      }
      resync.onClose();
      latencyTracker.clearPending();
      connected = false;
    },
    onError: (message) => {
      console.error('[webnvim] worker rpc error:', message);
    },
  });
  rpcRef = rpc;

  const syncIdbfs = async (explicitMounts?: IdbfsMountSnapshot[]): Promise<void> => {
    let mounts = explicitMounts;
    if (!mounts && !disposed && connected && rpc.isOpen()) {
      const raw = await rpc
        .sendRequest('nvim_exec_lua', ['return require("webnvim.vfs")._collect_persist_snapshot()', []])
        .catch(() => null);
      mounts = parseIdbfsMountSnapshots(raw);
    }
    if (mounts && mounts.length > 0) {
      await persistIdbfsSnapshots(mounts);
    }
  };

  const systemBridge = new SystemBridge({
    client: systemWs ?? new SystemWsClient({ autoReconnect: false }),
    ensureConnected: ensureSystemWsConnected,
    getWorkspaceRoot: fetchWorkspaceRoot,
    execLua: (code, args) => {
      if (disposed || !rpc.isOpen()) {
        return Promise.resolve(null);
      }
      return rpc.sendRequest('nvim_exec_lua', [code, args]);
    },
    syncFs: syncIdbfs,
  });

  const periodicSyncTimer = setInterval(() => {
    if (!disposed && connected && rpc.isOpen()) {
      void syncIdbfs().catch(() => {});
    }
  }, 30_000);

  const unbindSystemWs: Array<() => void> = [];
  if (systemWs) {
    unbindSystemWs.push(
      systemWs.onOpen(() => {
        void fetchWorkspaceRoot();
      }),
    );
    unbindSystemWs.push(
      systemWs.onWatchEvent((ev) => {
        if (!disposed) {
          systemBridge.handleWatchEvent(ev);
        }
      }),
    );
    unbindSystemWs.push(
      systemWs.onError((err) => {
        console.warn('[webnvim] system ws warning:', err.message);
      }),
    );
  }

  const hitTestCoords = (xPx: number, yPx: number) => {
    core.rebuild_if_dirty();
    const res = core.hit_test(xPx, yPx);
    try {
      return {
        gridId: res.grid_id,
        row: res.row,
        col: res.col,
        isFloating: res.is_floating,
      };
    } finally {
      res.free();
    }
  };

  const hitTestGridCoords = (gridId: number, xPx: number, yPx: number) => {
    core.rebuild_if_dirty();
    const res = core.hit_test_grid(gridId, xPx, yPx);
    try {
      return {
        gridId: res.grid_id,
        row: res.row,
        col: res.col,
      };
    } finally {
      res.free();
    }
  };

  const keyboard = new KeyboardController({
    target: window,
    inputElement: editorInput,
    onInput: (keys) => {
      if (rpc.isOpen()) {
        latencyTracker.recordInput(performance.now());
      }
      rpc.sendInput(keys);
    },
  });

  const mouse = new MouseController({
    canvas,
    metricsCache: canvasMetrics,
    hitTest: hitTestCoords,
    hitTestGrid: hitTestGridCoords,
    onFocusEditor: () => {
      keyboard.focus();
    },
    onMouseInput: (button, action, modifier, grid, row, col) => {
      rpc.sendMouseInput(button, action, modifier, grid, row, col);
    },
  });

  const resizeObserver = new ResizeObserver(() => {
    applyCanvasMetrics(true);
  });
  resizeObserver.observe(canvas);

  const onReducedMotionChange = (): void => {
    syncAnimationPrefs();
  };
  reducedMotionQuery?.addEventListener('change', onReducedMotionChange);

  const unsubscribeDevice = subscribeDeviceSettings((next) => {
    const prevFontSize = activeFontSize;
    const prevLineHeight = activeLineHeight;
    activeSettings = next;
    activeFontSize = next.fontSize;
    activeLineHeight = next.lineHeight;
    renderer.setBackdropBlur(next.backdropBlur);
    if (next.fontSize !== prevFontSize || next.lineHeight !== prevLineHeight) {
      applyCanvasMetrics(true);
    }
    syncAnimationPrefs();
  });

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearInterval(periodicSyncTimer);
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    reducedMotionQuery?.removeEventListener('change', onReducedMotionChange);
    unsubscribeDevice();
    window.removeEventListener('beforeunload', dispose);
    for (const unbind of unbindSystemWs) {
      unbind();
    }
    systemWs?.dispose();
    resizeObserver.disconnect();
    mouse.dispose();
    canvasMetrics.dispose();
    keyboard.dispose();
    const transport = rpc.getTransport();
    if (transport.persist) {
      void Promise.resolve(transport.persist()).catch(() => {});
    }
    rpc.close();
    resync.dispose();
    delete window.__webnvim;
    imageManager.dispose();
    renderer.dispose();
    core.free();
  };

  window.addEventListener('beforeunload', dispose);

  window.__webnvim = {
    isConnected: () => connected && rpc.isOpen(),
    isSystemConnected: () => Boolean(systemWs?.isOpen()),
    workspaceRoot: () => cachedWorkspaceRoot,
    cols: () => core.cols(),
    rows: () => core.rows(),
    cursorGrid: () => core.cursor_grid(),
    cursorRow: () => core.cursor_row(),
    cursorCol: () => core.cursor_col(),
    mode: () => core.mode_name(),
    getRowText: (row: number) => core.row_text(row),
    getGridRowText: (gridId: number, row: number) => core.grid_row_text(gridId, row),
    layerCount: () => {
      core.rebuild_if_dirty();
      return core.layer_count();
    },
    getLayers: () => {
      core.rebuild_if_dirty();
      const count = core.layer_count();
      const layers: WebNvimLayerInfo[] = [];
      for (let i = 0; i < count; i += 1) {
        layers.push({
          gridId: core.layer_grid_id(i),
          winId: core.layer_win_id(i),
          kind: core.layer_kind(i),
          isFloating: core.layer_is_floating(i),
          focusable: core.layer_focusable(i),
          zindex: core.layer_zindex(i),
          row: core.layer_grid_row(i),
          col: core.layer_grid_col(i),
          width: core.layer_grid_width(i),
          height: core.layer_grid_height(i),
          clipX: core.layer_clip_x(i),
          clipY: core.layer_clip_y(i),
          clipW: core.layer_clip_w(i),
          clipH: core.layer_clip_h(i),
          viewportTopline: core.layer_viewport_topline(i),
          marginTop: core.layer_margin_top(i),
          marginBottom: core.layer_margin_bottom(i),
          marginLeft: core.layer_margin_left(i),
          marginRight: core.layer_margin_right(i),
        });
      }
      return layers;
    },
    imageCount: () => imageManager.placementCount(),
    getImages: () => {
      core.rebuild_if_dirty();
      return imageManager.resolveAllLayers(core, normalizeDpr(window.devicePixelRatio)).map((img) => ({
        imageId: img.imageId,
        src: img.src,
        gridId: img.gridId,
        winId: img.winId,
        row: img.row,
        col: img.col,
        width: img.width,
        height: img.height,
        zindex: img.zindex,
        status: img.status,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        screenX: img.screenX,
        screenY: img.screenY,
        screenW: img.screenW,
        screenH: img.screenH,
        clipX: img.clipX,
        clipY: img.clipY,
        clipW: img.clipW,
        clipH: img.clipH,
        visible: img.visible,
      }));
    },
    hitTest: hitTestCoords,
    glyphCount: () => {
      core.rebuild_if_dirty();
      return core.glyph_count();
    },
    bgCount: () => {
      core.rebuild_if_dirty();
      return core.bg_count();
    },
    primitiveCount: () => {
      core.rebuild_if_dirty();
      return core.primitive_count();
    },
    fontSize: () => activeFontSize,
    lineHeight: () => activeLineHeight,
    settings: () => ({
      ...activeSettings,
      lineHeight: activeLineHeight,
      backdropBlur: renderer.isBackdropBlurEnabled(),
    }),
    cellWidth: () => core.cell_width(),
    cellHeight: () => core.cell_height(),
    setBackdropBlur: (enabled: boolean) => {
      renderer.setBackdropBlur(enabled);
      scheduleRender();
    },
    isBackdropBlurEnabled: () => renderer.isBackdropBlurEnabled(),
    animationState: () => {
      core.rebuild_if_dirty();
      const scrollOffsets: Record<number, number> = {};
      const count = core.layer_count();
      for (let i = 0; i < count; i += 1) {
        const gid = core.layer_grid_id(i);
        scrollOffsets[gid] = core.grid_scroll_offset_px(gid);
      }
      return {
        hasActiveAnimations: core.has_active_animations(),
        smoothScrollEnabled: core.smooth_scroll_enabled(),
        cursorAnimationEnabled: core.cursor_animation_enabled(),
        cursorAnimating: core.is_cursor_animating(),
        cursorRect: {
          x: core.cursor_anim_x(),
          y: core.cursor_anim_y(),
          w: core.cursor_anim_w(),
          h: core.cursor_anim_h(),
        },
        cursorTargetRect: {
          x: core.cursor_target_x(),
          y: core.cursor_target_y(),
          w: core.cursor_target_w(),
          h: core.cursor_target_h(),
        },
        cursorShape: core.cursor_shape(),
        scrollOffsets,
        renderCount,
      };
    },
    latencyStats: () => latencyTracker.stats(),
  };

  keyboard.focus();
  rpc.connect();
  if (systemWs) {
    if (options?.systemWsClient) {
      if (!systemWs.isOpen()) {
        systemWs.connect();
      } else {
        void fetchWorkspaceRoot();
      }
    } else if (typeof options?.systemWsUrl === 'string' || initialWorkspaceRoot) {
      systemWs.connect();
    }
  }
  scheduleRender();

  return { dispose };
}

export async function mountWebNvim(root: HTMLElement): Promise<EditorHandle> {
  return mountEditorView(root);
}
