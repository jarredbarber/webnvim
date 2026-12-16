import initWasm, { WebNvimCore } from '../wasm-pkg/webnvim_wasm';
import { KeyboardController } from '../input';
import { ClipboardBridge, RpcClient, defaultWsUrl } from '../net';
import { WebGL2Renderer } from '../renderer';
import { AppRouter, type ViewHandle } from './router';
import { mountSettingsView } from './SettingsView';
import {
  DEFAULT_LINE_HEIGHT,
  getDeviceSettings,
  subscribeDeviceSettings,
} from './settingsStore';

export interface WebNvimDebugApi {
  isConnected: () => boolean;
  cols: () => number;
  rows: () => number;
  cursorRow: () => number;
  cursorCol: () => number;
  mode: () => string;
  getRowText: (row: number) => string;
  glyphCount: () => number;
  bgCount: () => number;
  primitiveCount: () => number;
  fontSize: () => number;
  cellWidth: () => number;
  cellHeight: () => number;
}

declare global {
  interface Window {
    __webnvim?: WebNvimDebugApi;
  }
}

export async function mountEditorView(root: HTMLElement): Promise<ViewHandle> {
  let disposed = false;

  const shell = document.createElement('div');
  shell.className = 'editor-shell';

  const canvas = document.createElement('canvas');
  canvas.id = 'editor-canvas';
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', 'Neovim editor canvas');

  const settingsLink = document.createElement('a');
  settingsLink.href = '/settings';
  settingsLink.dataset.link = 'true';
  settingsLink.id = 'nav-settings-link';
  settingsLink.className = 'editor-settings-link';
  settingsLink.textContent = 'Settings';

  shell.append(canvas, settingsLink);
  root.replaceChildren(shell);

  let activeSettings = getDeviceSettings();
  let activeFontSize = activeSettings.fontSize;

  const clipboardBridge = new ClipboardBridge({
    isClipboardSyncEnabled: () => activeSettings.clipboardSync,
  });

  const wasmExports = await initWasm();
  if (disposed || !root.isConnected) {
    return { dispose: () => {} };
  }

  const dpr = window.devicePixelRatio || 1;
  const core = new WebNvimCore(activeFontSize, DEFAULT_LINE_HEIGHT, dpr);
  const renderer = new WebGL2Renderer(canvas, wasmExports.memory);

  let lastCols = 0;
  let lastRows = 0;
  let rafId: number | null = null;
  let connected = false;
  let attachGeneration = 0;

  const scheduleRender = (): void => {
    if (disposed || rafId !== null) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      if (!disposed) {
        renderer.render(core);
      }
    });
  };

  const applyCanvasMetrics = (notifyResize: boolean): void => {
    if (disposed) return;
    const next = renderer.measureAndResizeCanvas(core, activeFontSize, DEFAULT_LINE_HEIGHT);
    scheduleRender();
    if (next.cols !== lastCols || next.rows !== lastRows) {
      lastCols = next.cols;
      lastRows = next.rows;
      if (notifyResize && rpc.isOpen()) {
        void rpc.tryResize(next.cols, next.rows).catch(() => {
          // Socket closed while resize was in flight
        });
      }
    }
  };

  const dims = renderer.measureAndResizeCanvas(core, activeFontSize, DEFAULT_LINE_HEIGHT);
  lastCols = dims.cols;
  lastRows = dims.rows;

  const rpc = new RpcClient({
    url: defaultWsUrl(),
    onOpen: () => {
      if (disposed) return;
      const gen = ++attachGeneration;
      const currentDims = renderer.measureAndResizeCanvas(
        core,
        activeFontSize,
        DEFAULT_LINE_HEIGHT,
      );
      lastCols = currentDims.cols;
      lastRows = currentDims.rows;
      core.prepare_reattach();
      void rpc
        .attachUi(lastCols, lastRows)
        .then(() => {
          if (!disposed && gen === attachGeneration && rpc.isOpen()) {
            connected = true;
          }
        })
        .catch(() => {
          if (gen === attachGeneration) {
            connected = false;
          }
        });
    },
    onBinaryFrame: (bytes) => {
      if (disposed) return;
      const flushed = core.process_rpc_frame(bytes);
      if (flushed) {
        scheduleRender();
      }
    },
    onNotification: (method, params) => {
      if (disposed) return;
      void clipboardBridge.handleNotification(method, params);
    },
    onRequest: (msgid, method) => {
      if (disposed) {
        rpc.sendResponse(msgid, 'editor disposed', null);
        return;
      }
      void clipboardBridge
        .handleRequest(method)
        .then((result) => {
          if (disposed) return;
          if (result !== null) {
            rpc.sendResponse(msgid, null, result);
          } else {
            rpc.sendResponse(msgid, `unhandled rpc request: ${method}`, null);
          }
        })
        .catch(() => {
          if (!disposed) {
            rpc.sendResponse(msgid, null, [[], 'v']);
          }
        });
    },
    onClose: () => {
      attachGeneration += 1;
      connected = false;
    },
  });

  rpc.connect();

  const keyboard = new KeyboardController({
    target: window,
    onInput: (keys) => {
      rpc.sendInput(keys);
    },
  });

  const onCanvasPointerDown = (): void => {
    canvas.focus();
  };
  canvas.addEventListener('pointerdown', onCanvasPointerDown);
  canvas.focus();

  const resizeObserver = new ResizeObserver(() => {
    applyCanvasMetrics(true);
  });
  resizeObserver.observe(shell);

  const unsubscribeDevice = subscribeDeviceSettings((next) => {
    activeSettings = next;
    if (next.fontSize !== activeFontSize) {
      activeFontSize = next.fontSize;
      applyCanvasMetrics(true);
    }
  });

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    unsubscribeDevice();
    canvas.removeEventListener('pointerdown', onCanvasPointerDown);
    window.removeEventListener('beforeunload', dispose);
    resizeObserver.disconnect();
    keyboard.dispose();
    rpc.close();
    delete window.__webnvim;
  };

  window.addEventListener('beforeunload', dispose);

  window.__webnvim = {
    isConnected: () => connected && rpc.isOpen(),
    cols: () => core.cols(),
    rows: () => core.rows(),
    cursorRow: () => core.cursor_row(),
    cursorCol: () => core.cursor_col(),
    mode: () => core.mode_name(),
    getRowText: (row: number) => core.row_text(row),
    glyphCount: () => core.glyph_count(),
    bgCount: () => core.bg_count(),
    primitiveCount: () => core.primitive_count(),
    fontSize: () => activeFontSize,
    cellWidth: () => core.cell_width(),
    cellHeight: () => core.cell_height(),
  };

  scheduleRender();

  return { dispose };
}

export function mountWebNvim(root: HTMLElement): AppRouter {
  const router = new AppRouter(root, (route, mountRoot) => {
    if (route.kind === 'settings') {
      return mountSettingsView(mountRoot);
    }
    return mountEditorView(mountRoot);
  });
  router.start();
  return router;
}
