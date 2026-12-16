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

/**
 * Converts browser viewport `clientX`/`clientY` coordinates into physical canvas pixels.
 */
export function clientCoordsToCanvasPx(
  canvas: HTMLCanvasElement,
  clientX: number,
  clientY: number,
): { xPx: number; yPx: number } {
  const rect = canvas.getBoundingClientRect();
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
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
