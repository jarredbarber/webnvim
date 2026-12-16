import type { MouseButton } from '../net';

export interface MouseModifierLike {
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

export type WheelDirection = 'up' | 'down' | 'left' | 'right';

/**
 * Encodes browser modifier keys into Neovim `nvim_input_mouse` modifier format (`S`, `C`, `A`, `D`).
 */
export function encodeMouseModifiers(e: MouseModifierLike): string {
  let out = '';
  if (e.shiftKey) out += 'S';
  if (e.ctrlKey) out += 'C';
  if (e.altKey) out += 'A';
  if (e.metaKey) out += 'D';
  return out;
}

/**
 * Maps `PointerEvent.button` / `MouseEvent.button` to Neovim `nvim_input_mouse` button names.
 */
export function mapPointerButton(button: number): MouseButton | null {
  switch (button) {
    case 0:
      return 'left';
    case 1:
      return 'middle';
    case 2:
      return 'right';
    case 3:
      return 'x1';
    case 4:
      return 'x2';
    default:
      return null;
  }
}

export interface CanvasRectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface CachedCanvasMetrics extends CanvasRectLike {
  dpr: number;
}

function readDevicePixelRatio(): number {
  return typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
}

/**
 * Caches canvas bounding rect (`left`, `top`, `width`, `height`) and DPR scale across
 * `ResizeObserver`, viewport `resize`/`scroll`, and explicit renderer metric updates so
 * pointer/wheel hot paths never force synchronous layout via `getBoundingClientRect()`.
 */
export class CanvasMetricsCache {
  private readonly canvas: HTMLCanvasElement;
  private metrics: CachedCanvasMetrics | null = null;
  private dirty = false;
  private resizeObserver: ResizeObserver | null = null;
  private readonly boundVisualViewport: VisualViewport | null;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.refresh();

    if (
      typeof ResizeObserver === 'function' &&
      typeof Element !== 'undefined' &&
      canvas instanceof Element
    ) {
      this.resizeObserver = new ResizeObserver(() => {
        if (!this.disposed) {
          this.refresh();
        }
      });
      this.resizeObserver.observe(canvas);
    }

    this.boundVisualViewport =
      typeof window !== 'undefined' ? window.visualViewport ?? null : null;
    this.boundVisualViewport?.addEventListener('resize', this.handleViewportChange);
    this.boundVisualViewport?.addEventListener('scroll', this.handleViewportChange);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', this.handleViewportChange, { passive: true });
      window.addEventListener('scroll', this.handleViewportChange, {
        passive: true,
        capture: true,
      });
    }
  }

  private handleViewportChange = (): void => {
    if (this.disposed) return;
    this.invalidate();
  };

  /**
   * Marks cached metrics stale so the next lookup refreshes once without forcing
   * synchronous layout inside scroll/viewport handlers.
   */
  invalidate(): void {
    this.dirty = true;
  }

  /**
   * Updates the cache from an already-measured rect (e.g. `measureAndResizeCanvas`)
   * without triggering another `getBoundingClientRect()`.
   */
  update(rect: CanvasRectLike, dpr = readDevicePixelRatio()): void {
    this.dirty = false;
    if (rect.width > 0 && rect.height > 0) {
      this.metrics = {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        dpr,
      };
    } else {
      this.metrics = null;
    }
  }

  /**
   * Reads `canvas.getBoundingClientRect()` and updates the cached metrics if non-empty.
   */
  refresh(): CachedCanvasMetrics | null {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = readDevicePixelRatio();
    this.update(rect, dpr);
    return this.metrics;
  }

  toCanvasPx(clientX: number, clientY: number): { xPx: number; yPx: number } {
    let m = this.metrics;
    if (!m || this.dirty || m.width <= 0 || m.height <= 0) {
      m = this.refresh();
    }
    if (!m || m.width <= 0 || m.height <= 0) {
      const dpr = readDevicePixelRatio();
      return { xPx: clientX * dpr, yPx: clientY * dpr };
    }
    const scaleX = this.canvas.width / m.width;
    const scaleY = this.canvas.height / m.height;
    return {
      xPx: (clientX - m.left) * scaleX,
      yPx: (clientY - m.top) * scaleY,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.boundVisualViewport?.removeEventListener('resize', this.handleViewportChange);
    this.boundVisualViewport?.removeEventListener('scroll', this.handleViewportChange);
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', this.handleViewportChange);
      window.removeEventListener('scroll', this.handleViewportChange, { capture: true });
    }
    this.metrics = null;
  }
}

/**
 * Converts browser viewport `clientX`/`clientY` coordinates into physical canvas pixels.
 * Uses the provided `CanvasMetricsCache` when available to avoid synchronous layout reads.
 */
export function clientCoordsToCanvasPx(
  canvas: HTMLCanvasElement,
  clientX: number,
  clientY: number,
  cache?: CanvasMetricsCache,
): { xPx: number; yPx: number } {
  if (cache) {
    return cache.toCanvasPx(clientX, clientY);
  }
  const rect = canvas.getBoundingClientRect();
  const dpr = readDevicePixelRatio();
  const scaleX = rect.width > 0 ? canvas.width / rect.width : dpr;
  const scaleY = rect.height > 0 ? canvas.height / rect.height : dpr;
  return {
    xPx: (clientX - rect.left) * scaleX,
    yPx: (clientY - rect.top) * scaleY,
  };
}

/**
 * Accumulates fractional trackpad/wheel pixel deltas and emits discrete Neovim wheel actions.
 */
export class WheelAccumulator {
  private readonly stepPx: number;
  private accumY = 0;
  private accumX = 0;

  constructor(stepPx = 48) {
    this.stepPx = Math.max(8, stepPx);
  }

  consume(deltaY: number, deltaX: number, deltaMode: number): WheelDirection[] {
    if (deltaY === 0 && deltaX === 0) {
      return [];
    }
    const scale = deltaMode === 1 ? this.stepPx / 3 : deltaMode === 2 ? this.stepPx * 4 : 1;
    const dy = deltaY * scale;
    const dx = deltaX * scale;

    if (dy !== 0 && this.accumY !== 0 && Math.sign(dy) !== Math.sign(this.accumY)) {
      this.accumY = 0;
    }
    if (dx !== 0 && this.accumX !== 0 && Math.sign(dx) !== Math.sign(this.accumX)) {
      this.accumX = 0;
    }

    this.accumY += dy;
    this.accumX += dx;

    const steps: WheelDirection[] = [];
    const maxStepsPerAxis = 12;

    let countY = 0;
    while (Math.abs(this.accumY) >= this.stepPx && countY < maxStepsPerAxis) {
      if (this.accumY > 0) {
        steps.push('down');
        this.accumY -= this.stepPx;
      } else {
        steps.push('up');
        this.accumY += this.stepPx;
      }
      countY += 1;
    }
    if (countY >= maxStepsPerAxis) {
      this.accumY = 0;
    }

    let countX = 0;
    while (Math.abs(this.accumX) >= this.stepPx && countX < maxStepsPerAxis) {
      if (this.accumX > 0) {
        steps.push('right');
        this.accumX -= this.stepPx;
      } else {
        steps.push('left');
        this.accumX += this.stepPx;
      }
      countX += 1;
    }
    if (countX >= maxStepsPerAxis) {
      this.accumX = 0;
    }

    return steps;
  }

  reset(): void {
    this.accumX = 0;
    this.accumY = 0;
  }
}

/**
 * Safely captures a pointer on an element, ignoring synthetic test events without an active pointerId.
 */
export function trySetPointerCapture(target: Element, pointerId: number): void {
  try {
    target.setPointerCapture?.(pointerId);
  } catch {
    // Synthetic events in tests may lack an active browser pointerId
  }
}

/**
 * Safely releases a captured pointer on an element if currently captured.
 */
export function tryReleasePointerCapture(target: Element, pointerId: number): void {
  try {
    if (target.hasPointerCapture?.(pointerId)) {
      target.releasePointerCapture(pointerId);
    }
  } catch {
    // Ignore synthetic pointerId cleanup
  }
}
