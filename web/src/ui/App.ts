import initWasm, { WebNvimCore } from '../wasm-pkg/webnvim_wasm';
import { KeyboardController } from '../input';
import { RpcClient, defaultWsUrl } from '../net';
import { WebGL2Renderer } from '../renderer';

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
}

declare global {
  interface Window {
    __webnvim?: WebNvimDebugApi;
  }
}

const DEFAULT_FONT_SIZE = 14;
const DEFAULT_LINE_HEIGHT = 1.25;

export async function mountWebNvim(root: HTMLElement): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.id = 'editor-canvas';
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', 'Neovim editor canvas');
  root.replaceChildren(canvas);

  const wasmExports = await initWasm();
  const dpr = window.devicePixelRatio || 1;
  const core = new WebNvimCore(DEFAULT_FONT_SIZE, DEFAULT_LINE_HEIGHT, dpr);
  const renderer = new WebGL2Renderer(canvas, wasmExports.memory);

  let lastCols = 0;
  let lastRows = 0;
  let rafScheduled = false;
  let connected = false;
  let attachGeneration = 0;

  const scheduleRender = (): void => {
    if (rafScheduled) return;
    rafScheduled = true;
    requestAnimationFrame(() => {
      rafScheduled = false;
      renderer.render(core);
    });
  };

  const dims = renderer.measureAndResizeCanvas(core, DEFAULT_FONT_SIZE, DEFAULT_LINE_HEIGHT);
  lastCols = dims.cols;
  lastRows = dims.rows;

  const rpc = new RpcClient({
    url: defaultWsUrl(),
    onOpen: () => {
      const gen = ++attachGeneration;
      const currentDims = renderer.measureAndResizeCanvas(
        core,
        DEFAULT_FONT_SIZE,
        DEFAULT_LINE_HEIGHT,
      );
      lastCols = currentDims.cols;
      lastRows = currentDims.rows;
      core.prepare_reattach();
      void rpc
        .attachUi(lastCols, lastRows)
        .then(() => {
          if (gen === attachGeneration && rpc.isOpen()) {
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
      const flushed = core.process_rpc_frame(bytes);
      if (flushed) {
        scheduleRender();
      }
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

  canvas.addEventListener('pointerdown', () => {
    canvas.focus();
  });
  canvas.focus();

  const resizeObserver = new ResizeObserver(() => {
    const next = renderer.measureAndResizeCanvas(core, DEFAULT_FONT_SIZE, DEFAULT_LINE_HEIGHT);
    scheduleRender();
    if (next.cols !== lastCols || next.rows !== lastRows) {
      lastCols = next.cols;
      lastRows = next.rows;
      if (rpc.isOpen()) {
        void rpc.tryResize(next.cols, next.rows).catch(() => {
          // Socket closed while resize was in flight
        });
      }
    }
  });
  resizeObserver.observe(root);

  window.addEventListener('beforeunload', () => {
    resizeObserver.disconnect();
    keyboard.dispose();
    rpc.close();
  });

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
  };

  scheduleRender();
}
