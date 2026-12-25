import { resolveEventTimestamp } from './keyboard';
import type { GridHitCoords, MouseControllerOptions } from './mouse';
import {
  WheelAccumulator,
  tryReleasePointerCapture,
  trySetPointerCapture,
  type CanvasMetricsCache,
} from './mouseEncode';

export interface TouchControllerOptions {
  canvas: HTMLCanvasElement;
  metricsCache: CanvasMetricsCache;
  hitTest: MouseControllerOptions['hitTest'];
  hitTestGrid: MouseControllerOptions['hitTestGrid'];
  onMouseInput: MouseControllerOptions['onMouseInput'];
  /** Height of one text line in CSS pixels. */
  lineHeightPx: () => number;
  isPaused: () => boolean;
  /** Runs in the user gesture, before the click goes to Neovim. */
  onTap: () => void;
  onScrollStart: () => void;
  onLongPress: (hit: GridHitCoords) => void;
  /** The finger is on another cell of the grid of the long-press. */
  onLongPressMove: (hit: GridHitCoords) => void;
  onLongPressEnd: (hit: GridHitCoords, clientX: number, clientY: number) => void;
}

type Gesture = 'none' | 'pending' | 'scroll' | 'long-press';

const MOVE_SLOP_PX = 10;
const LONG_PRESS_MS = 500;
/** Neovim scrolls 3 lines for one wheel event, by default. */
const LINES_PER_WHEEL_EVENT = 3;
const VELOCITY_WINDOW_MS = 100;
const INERTIA_MIN_VELOCITY = 0.12;
const INERTIA_STOP_VELOCITY = 0.04;
const INERTIA_MAX_VELOCITY = 4;
const INERTIA_DECAY_MS = 180;

/** Recognizes a tap, a swipe with inertia, and a long-press with a drag. One finger only. */
export class TouchController {
  private gesture: Gesture = 'none';
  private pointerId: number | null = null;
  private start = { x: 0, y: 0 };
  private last = { x: 0, y: 0 };
  private hit: GridHitCoords = { gridId: 1, row: 0, col: 0 };
  private horizontal = false;
  private wheel = new WheelAccumulator();
  private samples: Array<{ t: number; delta: number }> = [];
  private longPressTimer: ReturnType<typeof setTimeout> | null = null;
  private inertiaFrame: number | null = null;

  constructor(private readonly options: TouchControllerOptions) {
    const { canvas } = options;
    canvas.addEventListener('pointerdown', this.handleDown);
    canvas.addEventListener('pointermove', this.handleMove);
    canvas.addEventListener('pointerup', this.handleUp);
    canvas.addEventListener('pointercancel', this.handleCancel);
  }

  private hitAt(x: number, y: number, gridId?: number): GridHitCoords {
    const { xPx, yPx } = this.options.metricsCache.toCanvasPx(x, y);
    return gridId === undefined
      ? this.options.hitTest(xPx, yPx)
      : this.options.hitTestGrid(gridId, xPx, yPx);
  }

  private clearTimers(): void {
    if (this.longPressTimer !== null) clearTimeout(this.longPressTimer);
    if (this.inertiaFrame !== null) cancelAnimationFrame(this.inertiaFrame);
    this.longPressTimer = null;
    this.inertiaFrame = null;
  }

  private handleDown = (e: PointerEvent): void => {
    if (e.pointerType !== 'touch' || this.options.isPaused()) return;
    // Also stops the mouse events that the browser makes from a touch.
    e.preventDefault();
    if (this.pointerId !== null) {
      // A second finger is not a tap or a long-press.
      if (this.gesture === 'pending') {
        this.clearTimers();
        this.gesture = 'none';
      }
      return;
    }
    this.clearTimers();
    trySetPointerCapture(this.options.canvas, e.pointerId);
    this.pointerId = e.pointerId;
    this.gesture = 'pending';
    this.start = this.last = { x: e.clientX, y: e.clientY };
    this.samples = [];
    this.hit = this.hitAt(e.clientX, e.clientY);
    this.longPressTimer = setTimeout(() => {
      this.longPressTimer = null;
      if (this.options.isPaused()) return;
      this.gesture = 'long-press';
      this.options.onLongPress(this.hit);
    }, LONG_PRESS_MS);
  };

  private handleMove = (e: PointerEvent): void => {
    if (e.pointerId !== this.pointerId || this.options.isPaused()) return;
    const { clientX: x, clientY: y } = e;
    if (this.gesture === 'long-press') {
      const next = this.hitAt(x, y, this.hit.gridId);
      if (next.row !== this.hit.row || next.col !== this.hit.col) {
        this.hit = next;
        this.options.onLongPressMove(next);
      }
      return;
    }
    if (this.gesture === 'pending') {
      const dx = Math.abs(x - this.start.x);
      const dy = Math.abs(y - this.start.y);
      if (Math.hypot(dx, dy) <= MOVE_SLOP_PX) return;
      this.clearTimers();
      this.gesture = 'scroll';
      this.horizontal = dx > dy;
      this.wheel = new WheelAccumulator(LINES_PER_WHEEL_EVENT * this.options.lineHeightPx());
      this.options.onScrollStart();
    }
    if (this.gesture !== 'scroll') return;
    const delta = this.horizontal ? this.last.x - x : this.last.y - y;
    this.last = { x, y };
    this.samples.push({ t: performance.now(), delta });
    this.scrollBy(delta);
  };

  private scrollBy(delta: number): void {
    const actions = this.wheel.consume(
      this.horizontal ? 0 : delta,
      this.horizontal ? delta : 0,
      0,
    );
    const { gridId, row, col } = this.hit;
    for (const action of actions) {
      this.options.onMouseInput('wheel', action, '', gridId, row, col);
    }
  }

  private startInertia(): void {
    const now = performance.now();
    const recent = this.samples.filter((s) => now - s.t <= VELOCITY_WINDOW_MS);
    if (recent.length === 0) return;
    const distance = recent.reduce((sum, s) => sum + s.delta, 0);
    let velocity = distance / Math.max(12, now - recent[0].t);
    if (Math.abs(velocity) < INERTIA_MIN_VELOCITY) return;
    velocity = Math.max(-INERTIA_MAX_VELOCITY, Math.min(INERTIA_MAX_VELOCITY, velocity));
    let lastAt = now;
    const step = (frameAt: number): void => {
      this.inertiaFrame = null;
      if (this.options.isPaused()) return;
      const dt = Math.min(32, Math.max(1, frameAt - lastAt));
      lastAt = frameAt;
      this.scrollBy(velocity * dt);
      velocity *= Math.exp(-dt / INERTIA_DECAY_MS);
      if (Math.abs(velocity) >= INERTIA_STOP_VELOCITY) {
        this.inertiaFrame = requestAnimationFrame(step);
      }
    };
    this.inertiaFrame = requestAnimationFrame(step);
  }

  private endGesture(e: PointerEvent): Gesture {
    if (e.pointerId !== this.pointerId) return 'none';
    const ended = this.gesture;
    this.clearTimers();
    this.gesture = 'none';
    this.pointerId = null;
    tryReleasePointerCapture(this.options.canvas, e.pointerId);
    return this.options.isPaused() ? 'none' : ended;
  }

  private handleUp = (e: PointerEvent): void => {
    const ended = this.endGesture(e);
    if (ended === 'pending') {
      this.options.onTap();
      const { gridId, row, col } = this.hit;
      const at = resolveEventTimestamp(e);
      this.options.onMouseInput('left', 'press', '', gridId, row, col, at);
      this.options.onMouseInput('left', 'release', '', gridId, row, col, at);
    } else if (ended === 'scroll') {
      this.startInertia();
    } else if (ended === 'long-press') {
      this.options.onLongPressEnd(this.hit, e.clientX, e.clientY);
    }
  };

  private handleCancel = (e: PointerEvent): void => {
    if (this.endGesture(e) === 'long-press') {
      this.options.onLongPressEnd(this.hit, this.start.x, this.start.y);
    }
  };

  dispose(): void {
    this.clearTimers();
    const { canvas } = this.options;
    canvas.removeEventListener('pointerdown', this.handleDown);
    canvas.removeEventListener('pointermove', this.handleMove);
    canvas.removeEventListener('pointerup', this.handleUp);
    canvas.removeEventListener('pointercancel', this.handleCancel);
  }
}
