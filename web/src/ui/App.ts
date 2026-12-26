import initWasm, { WebNvimCore, type InitOutput } from '../wasm-pkg/webnvim_wasm';
import {
  CanvasMetricsCache,
  KeyboardController,
  MouseController,
  createEditorInputElement,
  type MouseControllerOptions,
} from '../input';
import {
  SystemWsClient,
  type RpcTransport,
} from '../net';
import { normalizeDpr, WebGL2Renderer, type ImageInfo } from '../renderer';
import {
  loadDeviceSettings,
  resetDeviceSettings,
  subscribeDeviceSettings,
  updateDeviceSettings,
  type DeviceSettings,
} from './settingsStore';
import { SettingsModal } from './settingsModal';
import { ExitOverlay, describeSessionEnd } from './exitOverlay';
import { LoadingOverlay } from './loadingOverlay';
import { PhoneMode } from './phoneMode';
import { PreviewPane } from './previewPane';
import { SessionLifecycle } from './sessionLifecycle';
import { UrlOpener } from './urlOpener';
import { bindUnloadGuard } from './unloadGuard';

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
  renderSampleCount: number;
  lastInputToRedrawMs: number;
  lastInputToRenderMs: number;
  lastWasmMs: number;
  lastRebuildMs: number;
  lastRenderMs: number;
  p50InputToRedrawMs: number;
  p95InputToRedrawMs: number;
  p50InputToRenderMs: number;
  p95InputToRenderMs: number;
  p50WasmMs: number;
  p95WasmMs: number;
  p50RebuildMs: number;
  p95RebuildMs: number;
  p50RenderMs: number;
  p95RenderMs: number;
}

export interface WebNvimDebugApi {
  isConnected: () => boolean;
  isSystemConnected: () => boolean;
  hasUnsavedWork: () => boolean;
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
  hitTest: (
    xPx: number,
    yPx: number,
  ) => { gridId: number; row: number; col: number; isFloating: boolean };
  glyphCount: () => number;
  bgCount: () => number;
  primitiveCount: () => number;
  imageCount: () => number;
  images: () => ImageInfo[];
  atlasPageCount?: () => number;
  fontSize: () => number;
  lineHeight: () => number;
  settings: () => DeviceSettings;
  updateSettings: (patch: Partial<DeviceSettings>) => DeviceSettings;
  resetSettings: () => DeviceSettings;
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

export const STALLED_FRAME_THRESHOLD_SECS = 2.0;
export const STALLED_FRAME_SETTLE_DT_SECS = 1.0;

const WASM_URL = new URL('../wasm-pkg/webnvim_wasm_bg.wasm', import.meta.url);
const NERD_FONT_URL = new URL(
  '../../../crates/webnvim-wasm/assets/SymbolsNerdFontMono-Regular.ttf',
  import.meta.url,
);
let cachedWasmExports: InitOutput | null = null;
let cachedNerdFontBytesPromise: Promise<Uint8Array | null> | null = null;

function fetchNerdFontBytes(): Promise<Uint8Array | null> {
  if (!cachedNerdFontBytesPromise) {
    cachedNerdFontBytesPromise = fetch(NERD_FONT_URL)
      .then((resp) => (resp.ok ? resp.arrayBuffer() : null))
      .then((buf) => (buf ? new Uint8Array(buf) : null))
      .catch(() => null)
      .then((bytes) => {
        // A failed fetch is not cached, so the next session tries again.
        if (!bytes) cachedNerdFontBytesPromise = null;
        return bytes;
      });
  }
  return cachedNerdFontBytesPromise;
}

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

function pushBoundedSample(samples: number[], value: number, maxSamples: number): void {
  samples.push(value);
  if (samples.length > maxSamples) {
    samples.shift();
  }
}

export class InputLatencyTracker {
  private readonly pendingSentAtMs: number[] = [];
  private pendingRenderStartMs: number | null = null;
  private readonly samples: number[] = [];
  private readonly renderLatencySamples: number[] = [];
  private readonly wasmSamples: number[] = [];
  private readonly rebuildSamples: number[] = [];
  private readonly renderSamples: number[] = [];
  private lastInputToRedrawMs = 0;
  private lastInputToRenderMs = 0;
  private lastWasmMs = 0;
  private lastRebuildMs = 0;
  private lastRenderMs = 0;
  private readonly maxPending: number;
  private readonly maxSamples: number;

  constructor(options: { maxPending?: number; maxSamples?: number } = {}) {
    this.maxPending = options.maxPending ?? 64;
    this.maxSamples = options.maxSamples ?? 512;
  }

  recordInput(sentAtMs: number): void {
    pushBoundedSample(this.pendingSentAtMs, sentAtMs, this.maxPending);
  }

  recordRedrawFlush(wasmStartMs: number, wasmEndMs: number): void {
    const wasmMs = Math.max(0, wasmEndMs - wasmStartMs);
    this.lastWasmMs = wasmMs;
    pushBoundedSample(this.wasmSamples, wasmMs, this.maxSamples);
    if (this.pendingSentAtMs.length === 0) {
      return;
    }
    const oldestSentAtMs = this.pendingSentAtMs[0];
    this.pendingSentAtMs.length = 0;
    const elapsed = Math.max(0, wasmEndMs - oldestSentAtMs);
    this.lastInputToRedrawMs = elapsed;
    pushBoundedSample(this.samples, elapsed, this.maxSamples);
    this.pendingRenderStartMs =
      this.pendingRenderStartMs === null
        ? oldestSentAtMs
        : Math.min(this.pendingRenderStartMs, oldestSentAtMs);
  }

  recordRebuild(rebuildMs: number): void {
    const clamped = Math.max(0, rebuildMs);
    this.lastRebuildMs = clamped;
    pushBoundedSample(this.rebuildSamples, clamped, this.maxSamples);
  }

  recordRender(renderMs: number, renderEndMs?: number): void {
    const clamped = Math.max(0, renderMs);
    this.lastRenderMs = clamped;
    pushBoundedSample(this.renderSamples, clamped, this.maxSamples);
    if (renderEndMs !== undefined && this.pendingRenderStartMs !== null) {
      const elapsed = Math.max(0, renderEndMs - this.pendingRenderStartMs);
      this.pendingRenderStartMs = null;
      this.lastInputToRenderMs = elapsed;
      pushBoundedSample(this.renderLatencySamples, elapsed, this.maxSamples);
    }
  }

  clearPending(): void {
    this.pendingSentAtMs.length = 0;
    this.pendingRenderStartMs = null;
  }

  pendingCount(): number {
    return this.pendingSentAtMs.length;
  }

  stats(): WebNvimLatencyStats {
    const sortedRedraw = [...this.samples].sort((a, b) => a - b);
    const sortedRenderLatency = [...this.renderLatencySamples].sort((a, b) => a - b);
    const sortedWasm = [...this.wasmSamples].sort((a, b) => a - b);
    const sortedRebuild = [...this.rebuildSamples].sort((a, b) => a - b);
    const sortedRender = [...this.renderSamples].sort((a, b) => a - b);
    return {
      sampleCount: this.samples.length,
      renderSampleCount: this.renderLatencySamples.length,
      lastInputToRedrawMs: this.lastInputToRedrawMs,
      lastInputToRenderMs: this.lastInputToRenderMs,
      lastWasmMs: this.lastWasmMs,
      lastRebuildMs: this.lastRebuildMs,
      lastRenderMs: this.lastRenderMs,
      p50InputToRedrawMs: computeLatencyPercentile(sortedRedraw, 0.5),
      p95InputToRedrawMs: computeLatencyPercentile(sortedRedraw, 0.95),
      p50InputToRenderMs: computeLatencyPercentile(sortedRenderLatency, 0.5),
      p95InputToRenderMs: computeLatencyPercentile(sortedRenderLatency, 0.95),
      p50WasmMs: computeLatencyPercentile(sortedWasm, 0.5),
      p95WasmMs: computeLatencyPercentile(sortedWasm, 0.95),
      p50RebuildMs: computeLatencyPercentile(sortedRebuild, 0.5),
      p95RebuildMs: computeLatencyPercentile(sortedRebuild, 0.95),
      p50RenderMs: computeLatencyPercentile(sortedRender, 0.5),
      p95RenderMs: computeLatencyPercentile(sortedRender, 0.95),
    };
  }
}

export interface MountEditorOptions {
  transport?: RpcTransport;
  workerUrl?: string;
  wasmBaseUrl?: string;
  systemWsUrl?: string | false;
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
  let outerDisposed = false;
  let sessionGeneration = 0;
  let activeDispose: (() => void) | null = null;
  let activeSession: SessionLifecycle | null = null;
  let restartPromise: Promise<void> | null = null;

  const shell = document.createElement('div');
  shell.className = 'editor-shell';

  const loadingOverlay = new LoadingOverlay();

  const overlay = new ExitOverlay({
    onRestart: () => {
      if (outerDisposed || restartPromise) {
        return;
      }
      const nextGen = ++sessionGeneration;
      overlay.hide();
      loadingOverlay.show();
      activeDispose?.();
      activeDispose = null;
      const run = startSessionInstance(nextGen)
        .catch((err) => {
          if (!outerDisposed && nextGen === sessionGeneration) {
            loadingOverlay.hide();
            const message = err instanceof Error ? err.message : String(err);
            overlay.show({
              kind: 'error',
              title: 'Restart failed',
              message,
            });
          }
        })
        .finally(() => {
          if (restartPromise === run) {
            restartPromise = null;
          }
        });
      restartPromise = run;
    },
  });

  shell.replaceChildren(loadingOverlay.element, overlay.element);
  root.replaceChildren(shell);

  let unbindUnloadGuard: (() => void) | null = null;
  const dispose = (): void => {
    if (outerDisposed) return;
    outerDisposed = true;
    sessionGeneration += 1;
    unbindUnloadGuard?.();
    unbindUnloadGuard = null;
    activeDispose?.();
    activeDispose = null;
    activeSession = null;
    loadingOverlay.dispose();
    overlay.dispose();
    delete window.__webnvim;
  };
  unbindUnloadGuard = bindUnloadGuard({
    shouldWarn: () => Boolean(activeSession?.shouldWarnOnClose()),
    onPageHide: dispose,
  });

  async function startSessionInstance(generation: number): Promise<void> {
    if (outerDisposed || generation !== sessionGeneration || !shell.isConnected) {
      return;
    }

    let instanceDisposed = false;
    let sessionEnded = false;
    let firstRedrawFlushed = false;
    let cleanupUi: (() => void) | null = null;
    let rafId: number | null = null;
    let keyboard: KeyboardController | null = null;
    let preview: PreviewPane | null = null;
    let phone: PhoneMode | null = null;
    let settingsModal: SettingsModal | null = null;
    const urls = new UrlOpener(shell, () => keyboard?.focus());

    loadingOverlay.show();

    const canvas = document.createElement('canvas');
    canvas.id = 'editor-canvas';
    canvas.tabIndex = 0;
    canvas.setAttribute('aria-label', 'Neovim editor canvas');

    const editorInput = createEditorInputElement();
    shell.replaceChildren(editorInput, canvas, loadingOverlay.element, overlay.element);

    let activeSettings = loadDeviceSettings();
    let activeFontSize = activeSettings.fontSize;
    let activeLineHeight = activeSettings.lineHeight;

    const showTerminalOverlay = (): void => {
      if (outerDisposed || instanceDisposed || generation !== sessionGeneration || sessionEnded) {
        return;
      }
      sessionEnded = true;
      loadingOverlay.hide();
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      settingsModal?.close();
      keyboard?.blur();
      preview?.dispose();
      urls.dispose();
      overlay.show(
        describeSessionEnd({
          status: session.getStatus(),
          exitCode: session.getExitCode(),
          lastError: session.getLastError(),
        }),
      );
    };

    const syncMarkdownImages = (enabled: boolean): void => {
      if (session.isConnected()) {
        session.execLua('require("webnvim.image").set_markdown_images(...)', [enabled]);
      }
    };

    const defaultTitle = document.title;
    const session = new SessionLifecycle({
      transport: options?.transport,
      workerUrl: options?.workerUrl,
      wasmBaseUrl: options?.wasmBaseUrl,
      systemWsUrl: options?.systemWsUrl,
      systemWsClient: options?.systemWsClient,
      onModeChange: (mode) => {
        phone?.setNvimMode(mode);
        options?.onModeChange?.(mode);
      },
      onConnected: () => {
        phone?.connected();
        syncMarkdownImages(activeSettings.markdownImages);
      },
      onTitle: (title) => {
        document.title = title || defaultTitle;
      },
      onBell: () => {
        if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
        canvas.animate([{ filter: 'brightness(1.8)' }, { filter: 'none' }], { duration: 120 });
      },
      onNotification: options?.onNotification,
      onPreview: (payload) => {
        preview?.update(payload);
      },
      onOpenUrl: (url) => {
        urls.open(url);
      },
      onExit: () => {
        showTerminalOverlay();
      },
      onClose: () => {
        showTerminalOverlay();
      },
      onError: () => {
        showTerminalOverlay();
      },
      isClipboardSyncEnabled: () => activeSettings.clipboardSync,
      isFocusCheckEnabled: () => activeSettings.focusCheck,
    });

    const disposeInstance = (): void => {
      if (instanceDisposed) return;
      instanceDisposed = true;
      if (activeSession === session) {
        activeSession = null;
      }
      settingsModal?.dispose();
      settingsModal = null;
      preview?.dispose();
      urls.dispose();
      cleanupUi?.();
      cleanupUi = null;
      session.dispose();
      canvas.remove();
      editorInput.remove();
    };
    activeSession = session;
    activeDispose = disposeInstance;

    const probesPromise = session.probeHost();
    session.preloadWorker();

    let wasmExports: InitOutput;
    try {
      wasmExports =
        cachedWasmExports ??
        (await (async () => {
          const resp = await fetch(WASM_URL).catch(() => null);
          const out = await (resp?.ok ? initWasm({ module_or_path: resp }) : initWasm());
          cachedWasmExports = out;
          return out;
        })());
    } catch (err) {
      if (!outerDisposed && generation === sessionGeneration) {
        loadingOverlay.hide();
      }
      disposeInstance();
      throw err;
    }

    await probesPromise;

    if (
      outerDisposed ||
      instanceDisposed ||
      generation !== sessionGeneration ||
      session.isDisposed() ||
      !shell.isConnected
    ) {
      disposeInstance();
      return;
    }

    const dpr = normalizeDpr(window.devicePixelRatio);
    const core = new WebNvimCore(activeFontSize, activeLineHeight, dpr);
    let renderer: WebGL2Renderer;
    try {
      renderer = new WebGL2Renderer(canvas, wasmExports.memory, {
        backdropBlur: activeSettings.backdropBlur,
        onContextRestored: () => scheduleRender(),
        onDprChange: () => applyCanvasMetrics(true),
        onImageLoad: () => scheduleRender(),
      });
    } catch (err) {
      if (!outerDisposed && generation === sessionGeneration) {
        loadingOverlay.hide();
      }
      core.free();
      disposeInstance();
      throw err;
    }

    let lastCols = 0;
    let lastRows = 0;
    let needsRender = false;
    let lastFrameTimeMs: number | null = null;
    let pendingAnimStartMs: number | null = null;
    const latencyTracker = new InputLatencyTracker();
    let renderCount = 0;
    const canvasMetrics = new CanvasMetricsCache(canvas);

    const tickFrame = (nowMs: number): void => {
      rafId = null;
      if (outerDisposed || instanceDisposed || sessionEnded || generation !== sessionGeneration) {
        return;
      }

      let shouldDraw = needsRender;
      needsRender = false;

      const rebuildStartMs = performance.now();
      const rebuilt = core.rebuild_if_dirty();
      const rebuildMs = performance.now() - rebuildStartMs;
      if (rebuilt) {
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
        renderer.render(core);
        const renderEndMs = performance.now();
        latencyTracker.recordRebuild(rebuildMs);
        latencyTracker.recordRender(renderEndMs - renderStartMs, renderEndMs);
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
      if (outerDisposed || instanceDisposed || sessionEnded || generation !== sessionGeneration) {
        return;
      }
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
      if (outerDisposed || instanceDisposed || generation !== sessionGeneration) return;
      const reducedMotion = reducedMotionQuery?.matches ?? false;
      core.set_animation_prefs(
        activeSettings.smoothScroll && !reducedMotion,
        activeSettings.cursorAnimation && !reducedMotion,
      );
      scheduleRender();
    };

    const applyCanvasMetrics = (notifyResize: boolean): void => {
      if (outerDisposed || instanceDisposed || generation !== sessionGeneration) return;
      const next = renderer.measureAndResizeCanvas(core, activeFontSize, activeLineHeight);
      canvasMetrics.update(next.rect);
      scheduleRender();
      if (next.cols !== lastCols || next.rows !== lastRows) {
        lastCols = next.cols;
        lastRows = next.rows;
        if (notifyResize && session.isConnected()) {
          session.tryResize(next.cols, next.rows);
        }
      }
    };

    const dims = renderer.measureAndResizeCanvas(core, activeFontSize, activeLineHeight);
    canvasMetrics.update(dims.rect);
    lastCols = dims.cols;
    lastRows = dims.rows;
    syncAnimationPrefs();

    const hitTestCoords = (xPx: number, yPx: number) => {
      core.hit_test(xPx, yPx);
      return {
        gridId: core.hit_test_grid_id(),
        row: core.hit_test_row(),
        col: core.hit_test_col(),
        isFloating: core.hit_test_is_floating(),
      };
    };

    const hitTestGridCoords = (gridId: number, xPx: number, yPx: number) => {
      core.hit_test_grid(gridId, xPx, yPx);
      return {
        gridId: core.hit_test_grid_id(),
        row: core.hit_test_row(),
        col: core.hit_test_col(),
      };
    };

    const isInputPaused = (): boolean =>
      instanceDisposed || sessionEnded || (settingsModal?.isOpen() ?? false);

    keyboard = new KeyboardController({
      target: window,
      inputElement: editorInput,
      isTouchKeyboard: () => phone?.isActive() ?? false,
      isPaused: isInputPaused,
      onInput: (keys, eventTimeMs) => {
        if (!sessionEnded) {
          session.sendInput(keys, eventTimeMs);
        }
      },
      onPaste: (text, eventTimeMs) => {
        if (!sessionEnded) {
          session.paste(text, eventTimeMs);
        }
      },
    });

    const sendMouse: MouseControllerOptions['onMouseInput'] = (...input) => {
      if (!sessionEnded) {
        session.sendMouseInput(...input);
      }
    };

    const mouse = new MouseController({
      canvas,
      metricsCache: canvasMetrics,
      hitTest: hitTestCoords,
      hitTestGrid: hitTestGridCoords,
      isPaused: isInputPaused,
      onFocusEditor: () => {
        keyboard?.focus();
      },
      onMouseInput: sendMouse,
    });

    phone = new PhoneMode({
      shell,
      canvas,
      metricsCache: canvasMetrics,
      hitTest: hitTestCoords,
      hitTestGrid: hitTestGridCoords,
      lineHeightPx: () => core.cell_height() / normalizeDpr(window.devicePixelRatio),
      isPaused: isInputPaused,
      keyboard,
      sendMouse,
      paste: (text) => session.paste(text),
      callLua: (code, args, whenBlocked) => session.callLuaInOrder(code, args, whenBlocked),
    });

    settingsModal = new SettingsModal({
      shell,
      onClose: () => {
        if (!phone?.isActive()) {
          keyboard?.focus();
        }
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
      const prevMarkdownImages = activeSettings.markdownImages;
      activeSettings = next;
      activeFontSize = next.fontSize;
      activeLineHeight = next.lineHeight;
      renderer.setBackdropBlur(next.backdropBlur);
      if (next.fontSize !== prevFontSize || next.lineHeight !== prevLineHeight) {
        applyCanvasMetrics(true);
      }
      if (next.markdownImages !== prevMarkdownImages) {
        syncMarkdownImages(next.markdownImages);
      }
      syncAnimationPrefs();
    });

    preview = new PreviewPane({
      anchor: canvas,
      focusEditor: () => keyboard?.focus(),
      onClose: () => session.execLua('require("webnvim.preview").close()', []),
      onFollowLink: (fromPath, link) =>
        session.execLua('require("webnvim.preview").follow(...)', [fromPath, link]),
    });

    cleanupUi = (): void => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      reducedMotionQuery?.removeEventListener('change', onReducedMotionChange);
      unsubscribeDevice();
      resizeObserver.disconnect();
      mouse.dispose();
      phone?.dispose();
      phone = null;
      canvasMetrics.dispose();
      keyboard?.dispose();
      keyboard = null;
      delete window.__webnvim;
      renderer.dispose();
      core.free();
    };

    window.__webnvim = {
      isConnected: () => session.isConnected(),
      isSystemConnected: () => session.isSystemConnected(),
      hasUnsavedWork: () => session.hasUnsavedWork(),
      workspaceRoot: () => session.getWorkspaceRoot(),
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
      imageCount: () => {
        core.rebuild_if_dirty();
        return core.image_count();
      },
      images: () => renderer.imageInfo(),
      atlasPageCount: () => core.atlas_page_count(),
      fontSize: () => activeFontSize,
      lineHeight: () => activeLineHeight,
      settings: () => ({
        ...activeSettings,
        lineHeight: activeLineHeight,
        backdropBlur: renderer.isBackdropBlurEnabled(),
      }),
      updateSettings: (patch: Partial<DeviceSettings>) => updateDeviceSettings(patch),
      resetSettings: () => resetDeviceSettings(),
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

    // On a phone, a focused input keeps a tap from opening the keyboard.
    if (!phone.isActive()) {
      keyboard.focus();
    }
    void fetchNerdFontBytes().then((bytes) => {
      if (
        !bytes ||
        outerDisposed ||
        instanceDisposed ||
        sessionEnded ||
        generation !== sessionGeneration
      ) {
        return;
      }
      if (core.load_nerd_font(bytes)) {
        scheduleRender();
      }
    });
    await session.start({
      core,
      prepareAttach: () => {
        const currentDims = renderer.measureAndResizeCanvas(
          core,
          activeFontSize,
          activeLineHeight,
        );
        canvasMetrics.update(currentDims.rect);
        lastCols = currentDims.cols;
        lastRows = currentDims.rows;
        return { cols: lastCols, rows: lastRows };
      },
      getGridSize: () => ({ cols: lastCols, rows: lastRows }),
      scheduleRender,
      loadImage: (request) => renderer.loadImage(core, request),
      onBeforeOpen: () => {
        latencyTracker.clearPending();
      },
      onRedrawFlush: (wasmStartMs, wasmEndMs) => {
        latencyTracker.recordRedrawFlush(wasmStartMs, wasmEndMs);
        if (!firstRedrawFlushed && !outerDisposed && !instanceDisposed && !sessionEnded) {
          firstRedrawFlushed = true;
          loadingOverlay.hide();
        }
      },
      onInputRecorded: (sentAtMs) => {
        latencyTracker.recordInput(sentAtMs);
      },
      onClose: () => {
        latencyTracker.clearPending();
      },
    });
    if (!outerDisposed && !instanceDisposed && !sessionEnded) {
      scheduleRender();
    }
  }

  await startSessionInstance(sessionGeneration);
  return { dispose };
}

export async function mountWebNvim(root: HTMLElement): Promise<EditorHandle> {
  return mountEditorView(root);
}
