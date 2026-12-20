import type { MouseAction, MouseButton } from '../net';
import type { GridHitCoords } from './mouse';
import {
  CanvasMetricsCache,
  WheelAccumulator,
  tryReleasePointerCapture,
  trySetPointerCapture,
} from './mouseEncode';

export interface TouchLongPressInfo {
  clientX: number;
  clientY: number;
  hit: GridHitCoords;
}

export interface TouchControllerOptions {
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
  getFontSize: () => number;
  onFontSizeChange: (nextFontSize: number, persist: boolean) => void;
  onFocusEditor?: () => void;
  onLongPress?: (info: TouchLongPressInfo) => void;
  onTapDismissOverlays?: () => boolean;
  isPaused?: () => boolean;
  moveSlopPx?: number;
  longPressMs?: number;
  wheelStepPx?: number;
  minFontSize?: number;
  maxFontSize?: number;
}

interface TouchPoint {
  clientX: number;
  clientY: number;
}

interface VelocitySample {
  t: number;
  dx: number;
  dy: number;
}

type TouchGestureState =
  | 'idle'
  | 'pending'
  | 'scroll'
  | 'long_pressed'
  | 'pinch'
  | 'pinch_cooldown';

const DEFAULT_MOVE_SLOP_PX = 10;
const DEFAULT_LONG_PRESS_MS = 500;
const DEFAULT_WHEEL_STEP_PX = 28;
const DEFAULT_MIN_FONT_SIZE = 8;
const DEFAULT_MAX_FONT_SIZE = 72;
const VELOCITY_WINDOW_MS = 100;
const INERTIA_MIN_VELOCITY_PX_MS = 0.12;
const INERTIA_STOP_VELOCITY_PX_MS = 0.04;
const INERTIA_MAX_VELOCITY_PX_MS = 4.0;
const INERTIA_DECAY_TAU_MS = 180;
const PINCH_THROTTLE_MS = 45;

function distanceBetween(a: TouchPoint, b: TouchPoint): number {
  return Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
}

/**
 * Recognizes single-touch and multi-touch canvas gestures: tap-to-cursor, 1-finger drag
 * with inertial wheel scrolling, 2-finger pinch-to-zoom font scaling, and long-press menu.
 */
export class TouchController {
  private readonly canvas: HTMLCanvasElement;
  private readonly metricsCache: CanvasMetricsCache;
  private readonly ownsMetricsCache: boolean;
  private readonly hitTest: (xPx: number, yPx: number) => GridHitCoords;
  private readonly hitTestGrid: (gridId: number, xPx: number, yPx: number) => GridHitCoords;
  private readonly onMouseInput: TouchControllerOptions['onMouseInput'];
  private readonly getFontSize: () => number;
  private readonly onFontSizeChange: (nextFontSize: number, persist: boolean) => void;
  private readonly onFocusEditor?: () => void;
  private readonly onLongPress?: (info: TouchLongPressInfo) => void;
  private readonly onTapDismissOverlays?: () => boolean;
  private readonly isPaused?: () => boolean;

  private readonly moveSlopPx: number;
  private readonly longPressMs: number;
  private readonly minFontSize: number;
  private readonly maxFontSize: number;
  private readonly wheel: WheelAccumulator;

  private disposed = false;
  private state: TouchGestureState = 'idle';
  private readonly pointers = new Map<number, TouchPoint>();

  private primaryPointerId: number | null = null;
  private startX = 0;
  private startY = 0;
  private lastX = 0;
  private lastY = 0;
  private scrollGridId = 1;
  private lastScrollHit: GridHitCoords = { gridId: 1, row: 0, col: 0 };
  private velocitySamples: VelocitySample[] = [];
  private lastMoveAt = 0;
  private lastTouchEndAt = 0;

  private longPressTimer: ReturnType<typeof setTimeout> | null = null;
  private inertiaHandle: number | null = null;
  private inertiaVx = 0;
  private inertiaVy = 0;
  private inertiaLastAt = 0;

  private pinchStartDistance = 0;
  private pinchStartFontSize = 14;
  private lastPinchFontSize: number | null = null;
  private lastNotifiedPinchFontSize: number | null = null;
  private lastPinchNotifyAt = 0;

  constructor(options: TouchControllerOptions) {
    this.canvas = options.canvas;
    this.ownsMetricsCache = options.metricsCache === undefined;
    this.metricsCache = options.metricsCache ?? new CanvasMetricsCache(options.canvas);
    this.hitTest = options.hitTest;
    this.hitTestGrid = options.hitTestGrid;
    this.onMouseInput = options.onMouseInput;
    this.getFontSize = options.getFontSize;
    this.onFontSizeChange = options.onFontSizeChange;
    this.onFocusEditor = options.onFocusEditor;
    this.onLongPress = options.onLongPress;
    this.onTapDismissOverlays = options.onTapDismissOverlays;
    this.isPaused = options.isPaused;

    this.moveSlopPx = options.moveSlopPx ?? DEFAULT_MOVE_SLOP_PX;
    this.longPressMs = options.longPressMs ?? DEFAULT_LONG_PRESS_MS;
    this.minFontSize = options.minFontSize ?? DEFAULT_MIN_FONT_SIZE;
    this.maxFontSize = options.maxFontSize ?? DEFAULT_MAX_FONT_SIZE;
    this.wheel = new WheelAccumulator(options.wheelStepPx ?? DEFAULT_WHEEL_STEP_PX);

    this.canvas.addEventListener('pointerdown', this.handlePointerDown);
    this.canvas.addEventListener('pointermove', this.handlePointerMove);
    this.canvas.addEventListener('pointerup', this.handlePointerUp);
    this.canvas.addEventListener('pointercancel', this.handlePointerCancel);
    this.canvas.addEventListener('gesturestart', this.preventBrowserTouchGesture, {
      passive: false,
    });
    this.canvas.addEventListener('gesturechange', this.preventBrowserTouchGesture, {
      passive: false,
    });
  }

  wasRecentlyTouched(windowMs = 450): boolean {
    return this.pointers.size > 0 || Date.now() - this.lastTouchEndAt < windowMs;
  }

  private preventBrowserTouchGesture = (e: Event): void => {
    if (!this.disposed && !this.isPaused?.()) {
      e.preventDefault();
    }
  };

  private clearLongPressTimer(): void {
    if (this.longPressTimer !== null) {
      clearTimeout(this.longPressTimer);
      this.longPressTimer = null;
    }
  }

  private cancelInertia(): void {
    if (this.inertiaHandle !== null) {
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(this.inertiaHandle);
      } else {
        clearTimeout(this.inertiaHandle);
      }
      this.inertiaHandle = null;
    }
    this.inertiaVx = 0;
    this.inertiaVy = 0;
  }

  private scheduleFrame(cb: (now: number) => void): number {
    if (typeof globalThis.requestAnimationFrame === 'function') {
      return globalThis.requestAnimationFrame(cb);
    }
    return setTimeout(() => cb(Date.now()), 16) as unknown as number;
  }

  private emitWheelSteps(deltaY: number, deltaX: number, hit: GridHitCoords): void {
    const actions = this.wheel.consume(deltaY, deltaX, 0);
    for (const action of actions) {
      this.onMouseInput('wheel', action, '', hit.gridId, hit.row, hit.col);
    }
  }

  private beginPinch(now: number): void {
    this.clearLongPressTimer();
    this.cancelInertia();
    this.wheel.reset();
    const pts = Array.from(this.pointers.values());
    if (pts.length < 2) {
      return;
    }
    if (this.state !== 'pinch') {
      this.onTapDismissOverlays?.();
    }
    this.state = 'pinch';
    this.pinchStartDistance = Math.max(8, distanceBetween(pts[0], pts[1]));
    this.pinchStartFontSize = this.getFontSize();
    this.lastPinchFontSize = this.pinchStartFontSize;
    this.lastNotifiedPinchFontSize = this.pinchStartFontSize;
    this.lastPinchNotifyAt = now;
  }

  private finishPinch(): void {
    const finalSize = this.lastPinchFontSize;
    const startSize = this.pinchStartFontSize;
    const lastNotified = this.lastNotifiedPinchFontSize;
    this.lastPinchFontSize = null;
    this.lastNotifiedPinchFontSize = null;
    this.pinchStartDistance = 0;
    this.state = this.pointers.size > 0 ? 'pinch_cooldown' : 'idle';
    if (this.pointers.size === 0) {
      this.primaryPointerId = null;
    }
    if (finalSize !== null && finalSize !== startSize) {
      this.onFontSizeChange(finalSize, true);
    } else if (finalSize !== null && lastNotified !== null && lastNotified !== finalSize) {
      this.onFontSizeChange(finalSize, false);
    }
  }

  private handlePointerDown = (e: PointerEvent): void => {
    if (this.disposed || this.isPaused?.() || e.pointerType !== 'touch') {
      return;
    }
    e.preventDefault();
    this.cancelInertia();

    trySetPointerCapture(this.canvas, e.pointerId);

    const now = Date.now();
    this.pointers.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });

    if (this.pointers.size >= 2) {
      this.beginPinch(now);
      return;
    }

    // Single finger down
    this.primaryPointerId = e.pointerId;
    this.startX = e.clientX;
    this.startY = e.clientY;
    this.lastX = e.clientX;
    this.lastY = e.clientY;
    this.lastMoveAt = now;
    this.velocitySamples = [];
    this.wheel.reset();

    const { xPx, yPx } = this.metricsCache.toCanvasPx(e.clientX, e.clientY);
    const startHit = this.hitTest(xPx, yPx);
    this.scrollGridId = startHit.gridId;
    this.lastScrollHit = startHit;
    this.state = 'pending';

    this.clearLongPressTimer();
    this.longPressTimer = setTimeout(() => {
      this.longPressTimer = null;
      if (
        this.disposed ||
        this.isPaused?.() ||
        this.state !== 'pending' ||
        this.primaryPointerId !== e.pointerId
      ) {
        return;
      }
      const pt = this.pointers.get(e.pointerId);
      if (!pt) {
        return;
      }
      this.state = 'long_pressed';
      const coords = this.metricsCache.toCanvasPx(pt.clientX, pt.clientY);
      const hit = this.hitTest(coords.xPx, coords.yPx);
      this.onLongPress?.({
        clientX: pt.clientX,
        clientY: pt.clientY,
        hit,
      });
    }, this.longPressMs);
  };

  private handlePointerMove = (e: PointerEvent): void => {
    if (this.disposed || this.isPaused?.() || e.pointerType !== 'touch' || !this.pointers.has(e.pointerId)) {
      return;
    }
    const now = Date.now();
    this.pointers.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });

    if (this.state === 'pinch' && this.pointers.size >= 2) {
      const pts = Array.from(this.pointers.values());
      const dist = distanceBetween(pts[0], pts[1]);
      const scaled = this.pinchStartFontSize * (dist / this.pinchStartDistance);
      const nextSize = Math.max(
        this.minFontSize,
        Math.min(this.maxFontSize, Math.round(scaled)),
      );
      this.lastPinchFontSize = nextSize;
      if (
        nextSize !== this.lastNotifiedPinchFontSize &&
        (now - this.lastPinchNotifyAt >= PINCH_THROTTLE_MS ||
          Math.abs(nextSize - (this.lastNotifiedPinchFontSize ?? nextSize)) >= 2)
      ) {
        this.lastNotifiedPinchFontSize = nextSize;
        this.lastPinchNotifyAt = now;
        this.onFontSizeChange(nextSize, false);
      }
      return;
    }

    if (
      (this.state !== 'pending' && this.state !== 'scroll') ||
      e.pointerId !== this.primaryPointerId
    ) {
      return;
    }

    if (this.state === 'pending') {
      const distFromStart = Math.hypot(e.clientX - this.startX, e.clientY - this.startY);
      if (distFromStart <= this.moveSlopPx) {
        return;
      }
      this.clearLongPressTimer();
      this.state = 'scroll';
      // If an overlay menu was open, close it cleanly when starting to scroll
      this.onTapDismissOverlays?.();
    }

    const scrollDy = this.lastY - e.clientY;
    const scrollDx = this.lastX - e.clientX;
    this.lastX = e.clientX;
    this.lastY = e.clientY;
    this.lastMoveAt = now;

    if (scrollDx === 0 && scrollDy === 0) {
      return;
    }

    this.velocitySamples.push({ t: now, dx: scrollDx, dy: scrollDy });
    const cutoff = now - VELOCITY_WINDOW_MS;
    while (this.velocitySamples.length > 0 && this.velocitySamples[0].t < cutoff) {
      this.velocitySamples.shift();
    }

    const actions = this.wheel.consume(scrollDy, scrollDx, 0);
    if (actions.length === 0) {
      return;
    }

    const { xPx, yPx } = this.metricsCache.toCanvasPx(e.clientX, e.clientY);
    const hit = this.hitTestGrid(this.scrollGridId, xPx, yPx);
    this.lastScrollHit = hit;
    for (const action of actions) {
      this.onMouseInput('wheel', action, '', hit.gridId, hit.row, hit.col);
    }
  };

  private startInertiaIfNeeded(now: number): void {
    if (now - this.lastMoveAt > VELOCITY_WINDOW_MS || this.velocitySamples.length === 0) {
      return;
    }
    const recent = this.velocitySamples.filter((s) => now - s.t <= VELOCITY_WINDOW_MS);
    if (recent.length === 0) {
      return;
    }
    let sumDx = 0;
    let sumDy = 0;
    for (const s of recent) {
      sumDx += s.dx;
      sumDy += s.dy;
    }
    const spanMs = Math.max(12, now - recent[0].t);
    let vx = sumDx / spanMs;
    let vy = sumDy / spanMs;
    const speed = Math.hypot(vx, vy);
    if (speed < INERTIA_MIN_VELOCITY_PX_MS) {
      return;
    }
    if (speed > INERTIA_MAX_VELOCITY_PX_MS) {
      const scale = INERTIA_MAX_VELOCITY_PX_MS / speed;
      vx *= scale;
      vy *= scale;
    }

    this.inertiaVx = vx;
    this.inertiaVy = vy;
    this.inertiaLastAt = now;

    const step = (frameNow: number): void => {
      this.inertiaHandle = null;
      if (this.disposed || this.isPaused?.() || this.pointers.size > 0) {
        return;
      }
      const ts = frameNow > 0 ? frameNow : Date.now();
      const dt = Math.min(32, Math.max(1, ts - this.inertiaLastAt));
      this.inertiaLastAt = ts;

      this.emitWheelSteps(this.inertiaVy * dt, this.inertiaVx * dt, this.lastScrollHit);

      const decay = Math.exp(-dt / INERTIA_DECAY_TAU_MS);
      this.inertiaVx *= decay;
      this.inertiaVy *= decay;

      if (Math.hypot(this.inertiaVx, this.inertiaVy) >= INERTIA_STOP_VELOCITY_PX_MS) {
        this.inertiaHandle = this.scheduleFrame(step);
      } else {
        this.inertiaVx = 0;
        this.inertiaVy = 0;
      }
    };

    this.inertiaHandle = this.scheduleFrame(step);
  }

  private handlePointerUp = (e: PointerEvent): void => {
    if (this.disposed || e.pointerType !== 'touch') {
      return;
    }
    if (this.isPaused?.()) {
      this.pointers.delete(e.pointerId);
      tryReleasePointerCapture(this.canvas, e.pointerId);
      this.clearLongPressTimer();
      this.cancelInertia();
      if (this.pointers.size === 0) {
        this.state = 'idle';
        this.primaryPointerId = null;
      }
      return;
    }
    const hadPointer = this.pointers.delete(e.pointerId);
    tryReleasePointerCapture(this.canvas, e.pointerId);
    if (!hadPointer) {
      return;
    }
    const now = Date.now();
    this.lastTouchEndAt = now;

    if (this.state === 'pinch') {
      if (this.pointers.size < 2) {
        this.finishPinch();
      }
      return;
    }

    if (this.state === 'pinch_cooldown') {
      if (this.pointers.size === 0) {
        this.state = 'idle';
        this.primaryPointerId = null;
      }
      return;
    }

    if (e.pointerId === this.primaryPointerId) {
      this.clearLongPressTimer();
      const finishedState = this.state;
      this.primaryPointerId = null;
      this.state = 'idle';

      if (finishedState === 'pending') {
        if (this.onTapDismissOverlays?.()) {
          return;
        }
        this.onFocusEditor?.();
        const { xPx, yPx } = this.metricsCache.toCanvasPx(e.clientX, e.clientY);
        const hit = this.hitTest(xPx, yPx);
        this.onMouseInput('left', 'press', '', hit.gridId, hit.row, hit.col);
        this.onMouseInput('left', 'release', '', hit.gridId, hit.row, hit.col);
        return;
      }

      if (finishedState === 'scroll') {
        this.startInertiaIfNeeded(now);
      }
    }
  };

  private handlePointerCancel = (e: PointerEvent): void => {
    if (this.disposed || e.pointerType !== 'touch') {
      return;
    }
    const hadPointer = this.pointers.delete(e.pointerId);
    tryReleasePointerCapture(this.canvas, e.pointerId);
    if (!hadPointer) {
      return;
    }
    this.clearLongPressTimer();
    this.cancelInertia();
    this.wheel.reset();
    this.velocitySamples = [];
    if (this.state === 'pinch') {
      if (this.pointers.size < 2) {
        this.finishPinch();
      }
      return;
    }
    if (this.pointers.size === 0) {
      this.state = 'idle';
      this.primaryPointerId = null;
      this.lastPinchFontSize = null;
      this.lastNotifiedPinchFontSize = null;
    }
  };

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.clearLongPressTimer();
    this.cancelInertia();
    this.pointers.clear();
    this.wheel.reset();
    if (this.ownsMetricsCache) {
      this.metricsCache.dispose();
    }
    this.canvas.removeEventListener('pointerdown', this.handlePointerDown);
    this.canvas.removeEventListener('pointermove', this.handlePointerMove);
    this.canvas.removeEventListener('pointerup', this.handlePointerUp);
    this.canvas.removeEventListener('pointercancel', this.handlePointerCancel);
    this.canvas.removeEventListener('gesturestart', this.preventBrowserTouchGesture);
    this.canvas.removeEventListener('gesturechange', this.preventBrowserTouchGesture);
  }
}
