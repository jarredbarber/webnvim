export type DeviceMode = 'phone' | 'tablet' | 'desktop';
export type HingeOrientation = 'none' | 'horizontal' | 'vertical';

export const PHONE_MAX_WIDTH_PX = 639;
export const TABLET_MAX_WIDTH_PX = 1023;
export const PHONE_LANDSCAPE_MAX_HEIGHT_PX = 499;

export interface DeviceViewportMetrics {
  width: number;
  height: number;
  coarsePointer: boolean;
  anyCoarsePointer: boolean;
  horizontalSegments: number;
  verticalSegments: number;
}

export interface DeviceLayoutState {
  mode: DeviceMode;
  segmentCount: number;
  hinge: HingeOrientation;
  width: number;
  height: number;
}

/**
 * Classifies the active viewport and pointer environment into `phone`, `tablet`, or `desktop`.
 * Folded foldables and phones (< 640px wide, or coarse-pointer landscape phones) map to `phone`;
 * unfolded foldables and tablets (>= 640px and either < 1024px, coarse pointer, or multi-segment)
 * map to `tablet`; large fine-pointer viewports map to `desktop`.
 */
export function classifyDeviceMode(metrics: DeviceViewportMetrics): DeviceMode {
  const hasCoarse = metrics.coarsePointer || metrics.anyCoarsePointer;
  const isDualSegment = metrics.horizontalSegments > 1 || metrics.verticalSegments > 1;

  if (metrics.width <= PHONE_MAX_WIDTH_PX) {
    return 'phone';
  }
  if (metrics.height <= PHONE_LANDSCAPE_MAX_HEIGHT_PX && hasCoarse && !isDualSegment) {
    return 'phone';
  }
  if (metrics.width <= TABLET_MAX_WIDTH_PX || hasCoarse || isDualSegment) {
    return 'tablet';
  }
  return 'desktop';
}

export function readDeviceViewportMetrics(): DeviceViewportMetrics {
  if (typeof window === 'undefined') {
    return {
      width: 1024,
      height: 768,
      coarsePointer: false,
      anyCoarsePointer: false,
      horizontalSegments: 1,
      verticalSegments: 1,
    };
  }

  const width = window.innerWidth;
  const height = window.innerHeight;
  const mm = typeof window.matchMedia === 'function' ? window.matchMedia.bind(window) : null;
  const coarsePointer = mm ? mm('(pointer: coarse)').matches : false;
  const anyCoarsePointer = mm ? mm('(any-pointer: coarse)').matches : false;

  const viewportApi = (window as Window & { viewport?: { segments?: unknown[] } }).viewport;
  const apiSegments = Array.isArray(viewportApi?.segments) ? viewportApi.segments.length : 1;

  const horizontalMedia = mm ? mm('(horizontal-viewport-segments: 2)').matches : false;
  const verticalMedia = mm ? mm('(vertical-viewport-segments: 2)').matches : false;

  const horizontalSegments = horizontalMedia
    ? 2
    : apiSegments >= 2 && width >= height
      ? apiSegments
      : 1;
  const verticalSegments = verticalMedia
    ? 2
    : apiSegments >= 2 && height > width
      ? apiSegments
      : 1;

  return {
    width,
    height,
    coarsePointer,
    anyCoarsePointer,
    horizontalSegments,
    verticalSegments,
  };
}

export function computeDeviceLayoutState(metrics = readDeviceViewportMetrics()): DeviceLayoutState {
  const mode = classifyDeviceMode(metrics);
  let hinge: HingeOrientation = 'none';
  let segmentCount = 1;
  if (metrics.horizontalSegments > 1) {
    hinge = 'vertical';
    segmentCount = metrics.horizontalSegments;
  } else if (metrics.verticalSegments > 1) {
    hinge = 'horizontal';
    segmentCount = metrics.verticalSegments;
  }
  return {
    mode,
    segmentCount,
    hinge,
    width: metrics.width,
    height: metrics.height,
  };
}

/**
 * Live single source of truth for responsive phone / foldable / tablet / desktop layout state.
 */
export class DeviceModeController {
  private state: DeviceLayoutState;
  private disposed = false;
  private readonly listeners = new Set<(state: DeviceLayoutState, prev: DeviceLayoutState) => void>();
  private readonly queries: MediaQueryList[] = [];

  constructor() {
    this.state = computeDeviceLayoutState();
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', this.refresh);
      if (typeof window.matchMedia === 'function') {
        for (const expr of [
          '(pointer: coarse)',
          '(any-pointer: coarse)',
          '(horizontal-viewport-segments: 2)',
          '(vertical-viewport-segments: 2)',
        ]) {
          const mql = window.matchMedia(expr);
          mql.addEventListener?.('change', this.refresh);
          this.queries.push(mql);
        }
      }
    }
  }

  getState(): DeviceLayoutState {
    return this.state;
  }

  getMode(): DeviceMode {
    return this.state.mode;
  }

  subscribe(listener: (state: DeviceLayoutState, prev: DeviceLayoutState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  refresh = (): void => {
    if (this.disposed) return;
    const next = computeDeviceLayoutState();
    if (
      next.mode === this.state.mode &&
      next.segmentCount === this.state.segmentCount &&
      next.hinge === this.state.hinge &&
      next.width === this.state.width &&
      next.height === this.state.height
    ) {
      return;
    }
    const prev = this.state;
    this.state = next;
    for (const listener of this.listeners) {
      listener(next, prev);
    }
  };

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', this.refresh);
    }
    for (const mql of this.queries) {
      mql.removeEventListener?.('change', this.refresh);
    }
    this.queries.length = 0;
  }
}
