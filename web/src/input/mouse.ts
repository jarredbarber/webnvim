import type { MouseAction, MouseButton } from '../net';
import {
  CanvasMetricsCache,
  WheelAccumulator,
  encodeMouseModifiers,
  mapPointerButton,
  tryReleasePointerCapture,
  trySetPointerCapture,
} from './mouseEncode';

export interface GridHitCoords {
  gridId: number;
  row: number;
  col: number;
}

export interface MouseControllerOptions {
  canvas: HTMLCanvasElement;
  metricsCache?: CanvasMetricsCache;
  hitTest: (xPx: number, yPx: number) => GridHitCoords;
  hitTestGrid: (gridId: number, xPx: number, yPx: number) => GridHitCoords;
  onMouseInput: (
    button: MouseButton,
    action: MouseAction,
    modifier: string,
    grid: number,
    row: number,
    col: number,
  ) => void;
  wheelStepPx?: number;
  onFocusEditor?: () => void;
  shouldIgnoreClick?: () => boolean;
  isPaused?: () => boolean;
}

interface PendingDragSample {
  clientX: number;
  clientY: number;
  mods: string;
}

/**
 * Handles desktop pointer clicks, drags, wheel scrolling, and contextmenu suppression
 * on the editor canvas as the single source of truth for pointer input.
 */
export class MouseController {
  private readonly canvas: HTMLCanvasElement;
  private readonly metricsCache: CanvasMetricsCache;
  private readonly ownsMetricsCache: boolean;
  private readonly hitTest: (xPx: number, yPx: number) => GridHitCoords;
  private readonly hitTestGrid: (gridId: number, xPx: number, yPx: number) => GridHitCoords;
  private readonly onMouseInput: MouseControllerOptions['onMouseInput'];
  private readonly onFocusEditor?: () => void;
  private readonly shouldIgnoreClick?: () => boolean;
  private readonly isPaused?: () => boolean;
  private readonly wheel: WheelAccumulator;

  private disposed = false;
  private activeButton: MouseButton | null = null;
  private activePointerId: number | null = null;
  private activeGrid = 1;
  private lastSent: GridHitCoords | null = null;
  private pendingDrag: PendingDragSample | null = null;
  private dragRafId: number | null = null;

  constructor(options: MouseControllerOptions) {
    this.canvas = options.canvas;
    this.ownsMetricsCache = options.metricsCache === undefined;
    this.metricsCache = options.metricsCache ?? new CanvasMetricsCache(options.canvas);
    this.hitTest = options.hitTest;
    this.hitTestGrid = options.hitTestGrid;
    this.onMouseInput = options.onMouseInput;
    this.onFocusEditor = options.onFocusEditor;
    this.shouldIgnoreClick = options.shouldIgnoreClick;
    this.isPaused = options.isPaused;
    this.wheel = new WheelAccumulator(options.wheelStepPx ?? 48);

    this.canvas.addEventListener('pointerdown', this.handlePointerDown);
    this.canvas.addEventListener('pointermove', this.handlePointerMove);
    this.canvas.addEventListener('pointerup', this.handlePointerUp);
    this.canvas.addEventListener('pointercancel', this.handlePointerUp);
    this.canvas.addEventListener('click', this.handleClick);
    this.canvas.addEventListener('wheel', this.handleWheel, { passive: false });
    this.canvas.addEventListener('contextmenu', this.handleContextMenu);
  }

  private eventToCanvasPx(e: { clientX: number; clientY: number }): { xPx: number; yPx: number } {
    return this.metricsCache.toCanvasPx(e.clientX, e.clientY);
  }

  private cancelDragFrame(): void {
    if (this.dragRafId !== null) {
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(this.dragRafId);
      }
      this.dragRafId = null;
    }
  }

  private flushPendingDrag(): void {
    this.cancelDragFrame();
    const pending = this.pendingDrag;
    this.pendingDrag = null;
    if (this.disposed || this.isPaused?.() || this.activeButton === null || !pending) {
      return;
    }
    const { xPx, yPx } = this.eventToCanvasPx(pending);
    const hit = this.hitTestGrid(this.activeGrid, xPx, yPx);
    if (
      this.lastSent &&
      this.lastSent.gridId === hit.gridId &&
      this.lastSent.row === hit.row &&
      this.lastSent.col === hit.col
    ) {
      return;
    }
    this.lastSent = hit;
    this.onMouseInput(
      this.activeButton,
      'drag',
      pending.mods,
      hit.gridId,
      hit.row,
      hit.col,
    );
  }

  private focusEditor(): void {
    if (this.onFocusEditor) {
      this.onFocusEditor();
      return;
    }
    this.canvas.focus();
  }

  private handleClick = (e: MouseEvent): void => {
    if (this.disposed || this.isPaused?.()) return;
    if ((e as PointerEvent).pointerType === 'touch' || this.shouldIgnoreClick?.()) {
      return;
    }
    this.focusEditor();
  };

  private handlePointerDown = (e: PointerEvent): void => {
    if (this.disposed || this.isPaused?.() || e.pointerType === 'touch') return;
    this.focusEditor();
    const button = mapPointerButton(e.button);
    if (!button) return;
    e.preventDefault();

    trySetPointerCapture(this.canvas, e.pointerId);

    this.cancelDragFrame();
    this.pendingDrag = null;
    const { xPx, yPx } = this.eventToCanvasPx(e);
    const hit = this.hitTest(xPx, yPx);
    this.activeButton = button;
    this.activePointerId = e.pointerId;
    this.activeGrid = hit.gridId;
    this.lastSent = hit;

    this.onMouseInput(
      button,
      'press',
      encodeMouseModifiers(e),
      hit.gridId,
      hit.row,
      hit.col,
    );
  };

  private handlePointerMove = (e: PointerEvent): void => {
    if (this.disposed || this.isPaused?.() || e.pointerType === 'touch') return;
    if (this.activeButton === null || e.pointerId !== this.activePointerId) {
      return;
    }
    this.pendingDrag = {
      clientX: e.clientX,
      clientY: e.clientY,
      mods: encodeMouseModifiers(e),
    };
    if (typeof globalThis.requestAnimationFrame === 'function') {
      if (this.dragRafId === null) {
        this.dragRafId = globalThis.requestAnimationFrame(() => {
          this.dragRafId = null;
          this.flushPendingDrag();
        });
      }
      return;
    }
    this.flushPendingDrag();
  };

  private handlePointerUp = (e: PointerEvent): void => {
    if (this.disposed || e.pointerType === 'touch') return;
    if (this.activeButton === null || e.pointerId !== this.activePointerId) {
      return;
    }
    if (this.isPaused?.()) {
      this.cancelDragFrame();
      this.pendingDrag = null;
      this.activeButton = null;
      this.activePointerId = null;
      this.activeGrid = 1;
      this.lastSent = null;
      tryReleasePointerCapture(this.canvas, e.pointerId);
      return;
    }
    this.flushPendingDrag();
    const button = this.activeButton;
    const gridId = this.activeGrid;
    this.activeButton = null;
    this.activePointerId = null;
    this.activeGrid = 1;
    this.lastSent = null;

    tryReleasePointerCapture(this.canvas, e.pointerId);

    const { xPx, yPx } = this.eventToCanvasPx(e);
    const hit = this.hitTestGrid(gridId, xPx, yPx);
    this.onMouseInput(
      button,
      'release',
      encodeMouseModifiers(e),
      hit.gridId,
      hit.row,
      hit.col,
    );
  };

  private handleWheel = (e: WheelEvent): void => {
    if (this.disposed || this.isPaused?.()) return;
    e.preventDefault();
    const actions = this.wheel.consume(e.deltaY, e.deltaX, e.deltaMode);
    if (actions.length === 0) return;

    const { xPx, yPx } = this.eventToCanvasPx(e);
    const hit = this.hitTest(xPx, yPx);
    const mods = encodeMouseModifiers(e);
    for (const action of actions) {
      this.onMouseInput('wheel', action, mods, hit.gridId, hit.row, hit.col);
    }
  };

  private handleContextMenu = (e: MouseEvent): void => {
    if (this.disposed || this.isPaused?.()) return;
    e.preventDefault();
  };

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelDragFrame();
    this.pendingDrag = null;
    this.activeButton = null;
    this.activePointerId = null;
    this.activeGrid = 1;
    this.lastSent = null;
    if (this.ownsMetricsCache) {
      this.metricsCache.dispose();
    }
    this.canvas.removeEventListener('pointerdown', this.handlePointerDown);
    this.canvas.removeEventListener('pointermove', this.handlePointerMove);
    this.canvas.removeEventListener('pointerup', this.handlePointerUp);
    this.canvas.removeEventListener('pointercancel', this.handlePointerUp);
    this.canvas.removeEventListener('click', this.handleClick);
    this.canvas.removeEventListener('wheel', this.handleWheel);
    this.canvas.removeEventListener('contextmenu', this.handleContextMenu);
  }
}
