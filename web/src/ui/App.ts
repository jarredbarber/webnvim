import initWasm, { WebNvimCore, type InitOutput } from '../wasm-pkg/webnvim_wasm';
import {
  CanvasMetricsCache,
  KeyboardController,
  MouseController,
  TouchController,
  createEditorInputElement,
} from '../input';
import {
  ClipboardBridge,
  NOTIFY_BUF_SYNC,
  NOTIFY_SPLIT_ZOOM,
  RpcClient,
  createSession,
  listSessions,
  openInSession,
  parseSplitZoomPayload,
  sessionWsUrl,
} from '../net';
import { ImageManager, normalizeDpr, WebGL2Renderer } from '../renderer';
import { AccessoryBar } from './AccessoryBar';
import { EditorSheetControls, type EditorSurfaceMode } from './EditorSheetControls';
import { mountFileBrowserView } from './FileBrowserView';
import { createFileNavigator, type FileNavigatorHandle } from './FileNavigator';
import { mountLandingView } from './LandingView';
import { TouchContextMenu, type TouchMenuAction } from './TouchContextMenu';
import type { TouchEditor, TouchEditorDebugState } from './TouchEditor';
import { DeviceModeController, type DeviceLayoutState, type DeviceMode } from './deviceMode';
import {
  AppRouter,
  buildFilesRoute,
  buildSettingsRoute,
  isPlainPrimaryClick,
  type ViewHandle,
} from './router';
import { mountSettingsForm, mountSettingsView } from './SettingsView';
import {
  DEFAULT_LINE_HEIGHT,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  clampFontSize,
  getDeviceSettings,
  saveDeviceSettings,
  subscribeDeviceSettings,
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
  sessionId: () => string;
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
  cellWidth: () => number;
  cellHeight: () => number;
  deviceMode: () => DeviceMode;
  isSplitZoomed: () => boolean;
  setBackdropBlur: (enabled: boolean) => void;
  isBackdropBlurEnabled: () => boolean;
  animationState: () => WebNvimAnimationState;
  latencyStats: () => WebNvimLatencyStats;
  localEchoEnabled: () => boolean;
  localEchoUnderline: () => boolean;
  pendingPredictionCount: () => number;
  editorSurfaceMode: () => EditorSurfaceMode;
  setEditorSurfaceMode: (mode: EditorSurfaceMode) => Promise<void>;
  touchEditorState: () => TouchEditorDebugState;
}

declare global {
  interface Window {
    __webnvim?: WebNvimDebugApi;
  }
}

export const DEFAULT_RESYNC_SETTLE_DELAY_MS = 150;
export const PREDICTION_EXPIRY_SLACK_MS = 20;
export const PREDICTION_EXPIRY_MIN_DELAY_MS = 10;
export const STALLED_FRAME_THRESHOLD_SECS = 2.0;
export const STALLED_FRAME_SETTLE_DT_SECS = 1.0;

/**
 * Computes the timeout delay for the next prediction expiry check from the
 * remaining milliseconds until the oldest pending op expires.
 */
export function computePredictionExpiryDelayMs(remainingMs: number): number {
  return Math.max(PREDICTION_EXPIRY_MIN_DELAY_MS, Math.ceil(remainingMs)) + PREDICTION_EXPIRY_SLACK_MS;
}

/**
 * Schedules prediction expiry timers against the oldest pending prediction's
 * deadline without resetting the deadline when newer keystrokes arrive.
 */
export class PredictionExpiryScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private deadlineMs: number | null = null;

  constructor(
    private readonly hooks: {
      isDisposed: () => boolean;
      pendingCount: () => number;
      nextExpiryMs: (nowMs: number) => number;
      expire: (nowMs: number) => boolean;
      onExpired: () => void;
      now?: () => number;
      scheduleTimer?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
      cancelTimer?: (handle: ReturnType<typeof setTimeout>) => void;
    },
  ) {}

  clear(): void {
    if (this.timer !== null) {
      (this.hooks.cancelTimer ?? clearTimeout)(this.timer);
      this.timer = null;
    }
    this.deadlineMs = null;
  }

  activeDeadlineMs(): number | null {
    return this.deadlineMs;
  }

  schedule(nowMs = (this.hooks.now ?? (() => performance.now()))()): void {
    if (this.hooks.isDisposed() || this.hooks.pendingCount() === 0) {
      this.clear();
      return;
    }
    const remainingMs = this.hooks.nextExpiryMs(nowMs);
    const delayMs = computePredictionExpiryDelayMs(remainingMs);
    const nextDeadlineMs = nowMs + delayMs;
    if (this.timer !== null && this.deadlineMs !== null && this.deadlineMs <= nextDeadlineMs) {
      return;
    }
    this.clear();
    this.deadlineMs = nextDeadlineMs;
    const scheduleTimer = this.hooks.scheduleTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.timer = scheduleTimer(() => {
      this.timer = null;
      this.deadlineMs = null;
      if (this.hooks.isDisposed()) return;
      const fireNowMs = (this.hooks.now ?? (() => performance.now()))();
      if (this.hooks.expire(fireNowMs)) {
        this.hooks.onExpired();
      }
      if (this.hooks.pendingCount() > 0) {
        this.schedule(fireNowMs);
      }
    }, delayMs);
  }
}

const WASM_URL = new URL('../wasm-pkg/webnvim_wasm_bg.wasm', import.meta.url);
let cachedWasmExports: InitOutput | null = null;

/**
 * Computes the simulation step (in seconds) for an animation frame.
 * Normal frame intervals clamp to [0.0001, 0.10]s; stalled gaps > 2.0s
 * (backgrounded tab or saturated software renderer) pass 1.0s so active
 * springs settle instead of replaying in 0.05s slow motion.
 */
export function computeAnimationStepDt(nowMs: number, lastFrameTimeMs: number): number {
  const rawDt = (nowMs - lastFrameTimeMs) / 1000;
  if (!Number.isFinite(rawDt)) return 0.0001;
  if (rawDt > STALLED_FRAME_THRESHOLD_SECS) return STALLED_FRAME_SETTLE_DT_SECS;
  return Math.min(0.10, Math.max(0.0001, rawDt));
}

/**
 * Computes the initial Frame 1 simulation step (in seconds) when a redraw
 * activates an animation from idle, clamped to [0.0001, 0.05]s.
 */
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

/**
 * Tracks input-to-redraw latency across Neovim redraw flushes, draining queued
 * timestamps on each flush so coalesced input bursts never leave stale timestamps.
 */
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
  onModeChange?: (mode: string) => void;
  navigate?: (path: string) => void;
}

const FOCUSABLE_DIALOG_SELECTOR =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

function getFocusableDialogElements(dialog: HTMLElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_DIALOG_SELECTOR)).filter(
    (el) => !el.hidden && el.closest('[hidden]') === null && el.getClientRects().length > 0,
  );
}

function trapDialogKeyDown(
  event: KeyboardEvent,
  dialog: HTMLElement,
  onEscape: () => void,
): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    onEscape();
    return;
  }
  if (event.key === 'Tab') {
    const focusables = getFocusableDialogElements(dialog);
    if (focusables.length === 0) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (event.shiftKey) {
      if (!active || active === dialog || active === first || !dialog.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (!active || active === last || !dialog.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  }
}

export async function mountEditorView(
  root: HTMLElement,
  sessionId: string,
  options?: MountEditorOptions,
): Promise<ViewHandle> {
  const navigate =
    options?.navigate ??
    ((nextPath: string) => {
      window.location.assign(nextPath);
    });
  let disposed = false;
  let resourcesTornDown = false;
  let drawerOpen = false;
  let settingsModalOpen = false;
  let missingSessionShown = false;
  let fileNavigator: FileNavigatorHandle | null = null;
  let settingsFormHandle: ViewHandle | null = null;
  let editorInput: HTMLTextAreaElement | null = null;
  let keyboard: KeyboardController | null = null;
  let accessoryBar: AccessoryBar | null = null;
  let touchMenu: TouchContextMenu | null = null;
  let touchEditor: TouchEditor | null = null;
  let editorSurfaceMode: EditorSurfaceMode = 'canvas';
  let surfaceTransitionChain: Promise<void> = Promise.resolve();

  const shell = document.createElement('div');
  shell.className = 'editor-shell';
  shell.dataset.editorSurface = editorSurfaceMode;
  const deviceModeController = new DeviceModeController();
  const applyDeviceLayoutAttrs = (layout: DeviceLayoutState): void => {
    shell.dataset.deviceMode = layout.mode;
    shell.dataset.viewportSegments = String(layout.segmentCount);
    shell.dataset.hinge = layout.hinge;
  };
  applyDeviceLayoutAttrs(deviceModeController.getState());

  const canvas = document.createElement('canvas');
  canvas.id = 'editor-canvas';
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', 'Neovim editor canvas');

  const touchHost = document.createElement('div');
  touchHost.id = 'touch-editor-host';
  touchHost.className = 'touch-editor-host';
  touchHost.hidden = true;
  touchHost.inert = true;

  const navBar = document.createElement('nav');
  navBar.className = 'editor-nav';
  navBar.setAttribute('aria-label', 'Editor navigation');

  const editorModeToggleBtn = document.createElement('button');
  editorModeToggleBtn.type = 'button';
  editorModeToggleBtn.id = 'editor-mode-toggle-btn';
  editorModeToggleBtn.className = 'editor-nav-link editor-nav-btn';
  editorModeToggleBtn.textContent = 'Touch';
  editorModeToggleBtn.setAttribute('aria-pressed', 'false');
  editorModeToggleBtn.setAttribute('aria-label', 'Switch to Touch editor mode');

  const filesDrawerBtn = document.createElement('button');
  filesDrawerBtn.type = 'button';
  filesDrawerBtn.id = 'editor-files-drawer-btn';
  filesDrawerBtn.className = 'editor-nav-link editor-nav-btn';
  filesDrawerBtn.textContent = 'Files';
  filesDrawerBtn.setAttribute('aria-expanded', 'false');
  filesDrawerBtn.setAttribute('aria-controls', 'editor-file-drawer');

  const sessionsLink = document.createElement('a');
  sessionsLink.href = '/';
  sessionsLink.dataset.link = 'true';
  sessionsLink.id = 'nav-sessions-link';
  sessionsLink.className = 'editor-nav-link';
  sessionsLink.textContent = 'Sessions';

  const settingsLink = document.createElement('a');
  settingsLink.href = buildSettingsRoute(sessionId);
  settingsLink.dataset.link = 'true';
  settingsLink.id = 'nav-settings-link';
  settingsLink.className = 'editor-nav-link';
  settingsLink.textContent = 'Settings';

  navBar.append(editorModeToggleBtn, filesDrawerBtn, sessionsLink, settingsLink);

  const sheetPill = document.createElement('button');
  sheetPill.type = 'button';
  sheetPill.id = 'editor-sheet-pill';
  sheetPill.className = 'editor-sheet-pill';
  sheetPill.setAttribute('aria-label', 'Open workspace menu');
  sheetPill.setAttribute('aria-expanded', 'false');
  sheetPill.setAttribute('aria-controls', 'editor-file-drawer');
  sheetPill.hidden = true;

  const sheetPillDot = document.createElement('span');
  sheetPillDot.className = 'editor-sheet-pill-dot';
  sheetPillDot.setAttribute('aria-hidden', 'true');

  const sheetPillLabel = document.createElement('span');
  sheetPillLabel.textContent = 'Menu';
  sheetPill.append(sheetPillDot, sheetPillLabel);

  const drawerBackdrop = document.createElement('div');
  drawerBackdrop.id = 'editor-file-drawer-backdrop';
  drawerBackdrop.className = 'editor-drawer-backdrop';
  drawerBackdrop.hidden = true;

  const drawerPanel = document.createElement('aside');
  drawerPanel.id = 'editor-file-drawer';
  drawerPanel.className = 'editor-drawer';
  drawerPanel.setAttribute('role', 'dialog');
  drawerPanel.setAttribute('aria-modal', 'true');
  drawerPanel.setAttribute('aria-label', 'Workspace files, controls, and buffers');
  drawerPanel.tabIndex = -1;
  drawerPanel.hidden = true;

  const drawerHandle = document.createElement('div');
  drawerHandle.className = 'editor-drawer-handle';
  drawerHandle.setAttribute('aria-hidden', 'true');

  const drawerHeader = document.createElement('div');
  drawerHeader.className = 'editor-drawer-header';

  const drawerTitle = document.createElement('h2');
  drawerTitle.className = 'editor-drawer-title';
  drawerTitle.textContent = 'Workspace';

  const drawerHeaderActions = document.createElement('div');
  drawerHeaderActions.className = 'editor-drawer-header-actions';

  const fullBrowserLink = document.createElement('a');
  fullBrowserLink.id = 'drawer-full-files-link';
  fullBrowserLink.href = buildFilesRoute('', sessionId);
  fullBrowserLink.dataset.link = 'true';
  fullBrowserLink.className = 'btn-secondary editor-drawer-link';
  fullBrowserLink.textContent = 'Full View';

  const drawerCloseBtn = document.createElement('button');
  drawerCloseBtn.type = 'button';
  drawerCloseBtn.id = 'editor-file-drawer-close';
  drawerCloseBtn.className = 'btn-secondary editor-drawer-close';
  drawerCloseBtn.setAttribute('aria-label', 'Close file drawer');
  drawerCloseBtn.textContent = 'Close';

  drawerHeaderActions.append(fullBrowserLink, drawerCloseBtn);
  drawerHeader.append(drawerTitle, drawerHeaderActions);

  const drawerBody = document.createElement('div');
  drawerBody.className = 'editor-drawer-body';
  drawerPanel.append(drawerHandle, drawerHeader, drawerBody);

  const settingsModalBackdrop = document.createElement('div');
  settingsModalBackdrop.id = 'editor-settings-modal-backdrop';
  settingsModalBackdrop.className = 'editor-modal-backdrop';
  settingsModalBackdrop.hidden = true;

  const settingsModal = document.createElement('section');
  settingsModal.id = 'editor-settings-modal';
  settingsModal.className = 'editor-settings-modal';
  settingsModal.setAttribute('role', 'dialog');
  settingsModal.setAttribute('aria-modal', 'true');
  settingsModal.setAttribute('aria-labelledby', 'editor-settings-modal-title');
  settingsModal.tabIndex = -1;
  settingsModal.hidden = true;
  settingsModal.inert = true;

  const settingsModalHeader = document.createElement('div');
  settingsModalHeader.className = 'editor-modal-header';

  const settingsModalTitle = document.createElement('h2');
  settingsModalTitle.id = 'editor-settings-modal-title';
  settingsModalTitle.className = 'editor-modal-title';
  settingsModalTitle.textContent = 'Settings';

  const settingsModalCloseBtn = document.createElement('button');
  settingsModalCloseBtn.type = 'button';
  settingsModalCloseBtn.id = 'editor-settings-modal-close';
  settingsModalCloseBtn.className = 'btn-secondary editor-modal-close';
  settingsModalCloseBtn.setAttribute('aria-label', 'Close settings');
  settingsModalCloseBtn.textContent = 'Close';

  settingsModalHeader.append(settingsModalTitle, settingsModalCloseBtn);

  const settingsModalBody = document.createElement('div');
  settingsModalBody.className = 'editor-modal-body settings-form-host';
  settingsModal.append(settingsModalHeader, settingsModalBody);

  const sessionErrorBox = document.createElement('div');
  sessionErrorBox.id = 'session-error';
  sessionErrorBox.className = 'session-error-overlay';
  sessionErrorBox.setAttribute('role', 'alert');
  sessionErrorBox.hidden = true;

  const sessionErrorCard = document.createElement('div');
  sessionErrorCard.className = 'session-error-card';

  const sessionErrorTitle = document.createElement('h2');
  sessionErrorTitle.textContent = 'Session Unavailable';

  const sessionErrorMsg = document.createElement('p');
  sessionErrorMsg.id = 'session-error-message';
  sessionErrorMsg.textContent = `Session "${sessionId}" was not found or has expired.`;

  const sessionErrorHomeLink = document.createElement('a');
  sessionErrorHomeLink.id = 'session-error-home-link';
  sessionErrorHomeLink.href = '/';
  sessionErrorHomeLink.dataset.link = 'true';
  sessionErrorHomeLink.className = 'btn-primary';
  sessionErrorHomeLink.textContent = 'Back to Sessions';

  sessionErrorCard.append(sessionErrorTitle, sessionErrorMsg, sessionErrorHomeLink);
  sessionErrorBox.append(sessionErrorCard);

  shell.append(
    canvas,
    touchHost,
    navBar,
    sheetPill,
    drawerBackdrop,
    drawerPanel,
    settingsModalBackdrop,
    settingsModal,
    sessionErrorBox,
  );
  root.replaceChildren(shell);

  const syncBackgroundInert = (): void => {
    const overlayOpen = drawerOpen || settingsModalOpen || missingSessionShown;
    const isTouch = editorSurfaceMode === 'touch';
    canvas.inert = overlayOpen || isTouch;
    if (isTouch) {
      canvas.setAttribute('aria-hidden', 'true');
    } else {
      canvas.removeAttribute('aria-hidden');
    }
    touchHost.inert = overlayOpen || !isTouch;
    navBar.inert = overlayOpen;
    sheetPill.inert = overlayOpen;
    if (editorInput) {
      editorInput.inert = overlayOpen || isTouch;
    }
  };

  const focusActiveEditor = (): void => {
    if (disposed || missingSessionShown || drawerOpen || settingsModalOpen) {
      return;
    }
    if (editorSurfaceMode === 'touch') {
      touchEditor?.focus();
    } else {
      keyboard?.focus();
    }
  };

  const syncTouchHostViewport = (): void => {
    if (disposed || editorSurfaceMode !== 'touch') {
      touchHost.style.position = '';
      touchHost.style.top = '';
      touchHost.style.left = '';
      touchHost.style.width = '';
      touchHost.style.height = '';
      return;
    }
    const vv = window.visualViewport ?? null;
    if (
      vv &&
      (Math.abs(window.innerHeight - vv.height) > 1 ||
        Math.abs(vv.offsetTop) > 1 ||
        Math.abs(vv.offsetLeft) > 1)
    ) {
      touchHost.style.position = 'fixed';
      touchHost.style.top = `${vv.offsetTop}px`;
      touchHost.style.left = `${vv.offsetLeft}px`;
      touchHost.style.width = `${vv.width}px`;
      touchHost.style.height = `${vv.height}px`;
      return;
    }
    touchHost.style.position = '';
    touchHost.style.top = '';
    touchHost.style.left = '';
    touchHost.style.width = '';
    touchHost.style.height = '';
  };

  const syncSheetPillVisibility = (barVisible?: boolean): void => {
    const keyboardVisible = barVisible ?? accessoryBar?.isVisible() ?? false;
    const showPill =
      !disposed &&
      !missingSessionShown &&
      !drawerOpen &&
      !settingsModalOpen &&
      deviceModeController.getMode() === 'phone' &&
      !keyboardVisible;
    sheetPill.hidden = !showPill;
  };

  const syncPhoneDrawerViewport = (): void => {
    if (disposed || !drawerOpen || deviceModeController.getMode() !== 'phone') {
      drawerPanel.style.top = '';
      drawerPanel.style.bottom = '';
      drawerPanel.style.left = '';
      drawerPanel.style.right = '';
      drawerPanel.style.width = '';
      drawerPanel.style.height = '';
      drawerPanel.style.maxHeight = '';
      return;
    }
    const vv = window.visualViewport ?? null;
    const vvLeft = vv ? vv.offsetLeft : 0;
    const vvTop = vv ? vv.offsetTop : 0;
    const vvWidth = vv ? vv.width : window.innerWidth;
    const vvHeight = vv ? vv.height : window.innerHeight;
    const sheetHeight = Math.max(0, Math.min(Math.round(vvHeight * 0.86), 720));
    const sheetTop = vvTop + vvHeight - sheetHeight;
    drawerPanel.style.top = `${sheetTop}px`;
    drawerPanel.style.bottom = 'auto';
    drawerPanel.style.left = `${vvLeft}px`;
    drawerPanel.style.right = 'auto';
    drawerPanel.style.width = `${vvWidth}px`;
    drawerPanel.style.height = `${sheetHeight}px`;
    drawerPanel.style.maxHeight = `${vvHeight}px`;
    const active = document.activeElement;
    if (active instanceof HTMLElement && drawerBody.contains(active)) {
      active.scrollIntoView({ block: 'nearest' });
    }
  };

  const closeDrawer = (refocusEditor = true): void => {
    if (!drawerOpen) return;
    drawerOpen = false;
    drawerPanel.hidden = true;
    drawerBackdrop.hidden = true;
    drawerPanel.style.transform = '';
    syncPhoneDrawerViewport();
    syncBackgroundInert();
    filesDrawerBtn.setAttribute('aria-expanded', 'false');
    sheetPill.setAttribute('aria-expanded', 'false');
    syncSheetPillVisibility();
    if (refocusEditor && !disposed && !missingSessionShown) {
      focusActiveEditor();
    }
    accessoryBar?.syncViewport();
  };

  const onWindowModalKeyDown = (event: KeyboardEvent): void => {
    if (!settingsModalOpen) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeSettingsModal(true);
    }
  };

  const closeSettingsModal = (refocusEditor = true): void => {
    if (!settingsModalOpen) return;
    settingsModalOpen = false;
    window.removeEventListener('keydown', onWindowModalKeyDown);
    settingsFormHandle?.dispose();
    settingsFormHandle = null;
    settingsModalBody.replaceChildren();
    settingsModal.hidden = true;
    settingsModal.inert = true;
    settingsModalBackdrop.hidden = true;
    syncBackgroundInert();
    syncSheetPillVisibility();
    if (refocusEditor && !disposed && !missingSessionShown) {
      focusActiveEditor();
    }
    accessoryBar?.syncViewport();
  };

  const openSettingsModal = (): void => {
    if (disposed || missingSessionShown || settingsModalOpen) return;
    touchMenu?.hide();
    if (drawerOpen) {
      closeDrawer(false);
    }
    settingsModalOpen = true;
    syncBackgroundInert();
    settingsFormHandle?.dispose();
    settingsFormHandle = mountSettingsForm(settingsModalBody);
    settingsModal.inert = false;
    settingsModalBackdrop.hidden = false;
    settingsModal.hidden = false;
    syncSheetPillVisibility();
    accessoryBar?.syncViewport();
    window.addEventListener('keydown', onWindowModalKeyDown);
    settingsModal.focus();
  };

  const onSettingsModalKeyDown = (event: KeyboardEvent): void => {
    if (!settingsModalOpen) return;
    trapDialogKeyDown(event, settingsModal, () => {
      closeSettingsModal(true);
    });
  };

  settingsLink.addEventListener('click', (event) => {
    if (!isPlainPrimaryClick(event)) {
      return;
    }
    event.preventDefault();
    openSettingsModal();
  });
  settingsModalCloseBtn.addEventListener('click', () => closeSettingsModal(true));
  settingsModalBackdrop.addEventListener('click', () => closeSettingsModal(true));
  settingsModal.addEventListener('keydown', onSettingsModalKeyDown);

  const cleanupEarlyShell = (): void => {
    disposed = true;
    closeSettingsModal(false);
    settingsModal.removeEventListener('keydown', onSettingsModalKeyDown);
    window.removeEventListener('keydown', onWindowModalKeyDown);
    deviceModeController.dispose();
  };

  const presentMissingSessionOverlay = (): void => {
    missingSessionShown = true;
    editorSurfaceMode = 'canvas';
    shell.dataset.editorSurface = 'canvas';
    touchHost.hidden = true;
    touchEditor?.dispose();
    touchEditor = null;
    closeSettingsModal(false);
    drawerOpen = false;
    drawerPanel.hidden = true;
    drawerPanel.inert = true;
    drawerBackdrop.hidden = true;
    sheetPill.hidden = true;
    canvas.blur();
    canvas.tabIndex = -1;
    syncBackgroundInert();
    sessionErrorBox.hidden = false;
    sessionErrorHomeLink.focus();
  };

  const wasmFetchController = cachedWasmExports ? null : new AbortController();
  const wasmResponsePromise = wasmFetchController
    ? fetch(WASM_URL, { signal: wasmFetchController.signal }).catch(() => null)
    : null;

  const initialSessions = await listSessions().catch(() => null);
  if (disposed || !shell.isConnected) {
    wasmFetchController?.abort();
    cleanupEarlyShell();
    return { dispose: () => {} };
  }

  // Check session existence up front so missing/reaped sessions render an immediate error
  // without instantiating WASM or allocating WebGL2, WebSocket, ResizeObserver, #editor-input, AccessoryBar, or input controllers.
  const sessionExists =
    initialSessions === null || initialSessions.some((s) => s.id === sessionId);
  if (!sessionExists) {
    wasmFetchController?.abort();
    cleanupEarlyShell();
    presentMissingSessionOverlay();
    return {
      dispose: cleanupEarlyShell,
    };
  }

  editorInput = createEditorInputElement();
  navBar.before(editorInput);
  syncBackgroundInert();

  let activeSettings = getDeviceSettings();
  let activeFontSize = activeSettings.fontSize;

  const clipboardBridge = new ClipboardBridge({
    isClipboardSyncEnabled: () => activeSettings.clipboardSync,
  });

  const wasmExports =
    cachedWasmExports ??
    (await (async () => {
      const resp = wasmResponsePromise ? await wasmResponsePromise : null;
      const out = await (resp?.ok ? initWasm({ module_or_path: resp }) : initWasm());
      cachedWasmExports = out;
      return out;
    })());
  if (disposed || !shell.isConnected) {
    cleanupEarlyShell();
    return { dispose: () => {} };
  }

  const dpr = normalizeDpr(window.devicePixelRatio);
  const core = new WebNvimCore(activeFontSize, DEFAULT_LINE_HEIGHT, dpr);
  let renderer: WebGL2Renderer;
  try {
    renderer = new WebGL2Renderer(canvas, wasmExports.memory);
  } catch (err) {
    deviceModeController.dispose();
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
  let connected = false;
  let splitZoomed = false;
  let sheetControls: EditorSheetControls | null = null;
  const resync = new MultigridResyncController();

  const syncEditorModeUi = (): void => {
    const isTouch = editorSurfaceMode === 'touch';
    shell.dataset.editorSurface = editorSurfaceMode;
    editorModeToggleBtn.textContent = isTouch ? 'Canvas' : 'Touch';
    editorModeToggleBtn.setAttribute('aria-pressed', isTouch ? 'true' : 'false');
    editorModeToggleBtn.setAttribute(
      'aria-label',
      isTouch ? 'Switch to Canvas editor mode' : 'Switch to Touch editor mode',
    );
    editorModeToggleBtn.classList.toggle('is-active', isTouch);
    sheetControls?.setEditorSurfaceMode(editorSurfaceMode);
  };
  const canvasMetrics = new CanvasMetricsCache(canvas);
  const modeListeners = new Set<(mode: string) => void>();
  if (options?.onModeChange) {
    modeListeners.add(options.onModeChange);
  }

  const notifyModeChange = (mode: string): void => {
    for (const listener of modeListeners) {
      listener(mode);
    }
  };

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

  const predictionExpiry = new PredictionExpiryScheduler({
    isDisposed: () => disposed,
    pendingCount: () => core.pending_prediction_count(),
    nextExpiryMs: (nowMs) => core.next_prediction_expiry_ms(nowMs),
    expire: (nowMs) => core.expire_predictions(nowMs),
    onExpired: () => {
      scheduleRender();
    },
  });

  const clearPredictionExpiry = (): void => {
    predictionExpiry.clear();
  };

  const schedulePredictionExpiry = (nowMs?: number): void => {
    predictionExpiry.schedule(nowMs);
  };

  const syncAnimationPrefs = (): void => {
    if (disposed) return;
    const reducedMotion = reducedMotionQuery?.matches ?? false;
    core.set_animation_prefs(
      activeSettings.smoothScroll && !reducedMotion,
      activeSettings.cursorAnimation && !reducedMotion,
    );
    scheduleRender();
  };

  const syncLocalEchoPrefs = (): void => {
    if (disposed) return;
    core.set_local_echo_prefs(activeSettings.localEcho, activeSettings.localEchoUnderline);
    if (core.pending_prediction_count() === 0) {
      clearPredictionExpiry();
    }
    scheduleRender();
  };

  const imageManager = new ImageManager({
    sessionId,
    onChange: scheduleRender,
    getTargetRasterScale: () => window.devicePixelRatio || 1,
  });

  const applyCanvasMetrics = (notifyResize: boolean): void => {
    if (disposed) return;
    const next = renderer.measureAndResizeCanvas(core, activeFontSize, DEFAULT_LINE_HEIGHT);
    canvasMetrics.update(next.rect);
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
  canvasMetrics.update(dims.rect);
  lastCols = dims.cols;
  lastRows = dims.rows;
  syncAnimationPrefs();
  syncLocalEchoPrefs();

  let verifyingSession = false;

  const showMissingSessionError = (): void => {
    if (disposed || missingSessionShown) return;
    missingSessionShown = true;
    connected = false;
    teardownSessionResources();
    editorInput?.blur();
    if (editorInput) {
      editorInput.tabIndex = -1;
    }
    presentMissingSessionOverlay();
  };

  const verifySessionExistsOrShowError = (): void => {
    if (disposed || missingSessionShown || verifyingSession) return;
    verifyingSession = true;
    void listSessions()
      .then((sessions) => {
        if (disposed || missingSessionShown) return;
        if (!sessions.some((s) => s.id === sessionId)) {
          showMissingSessionError();
        }
      })
      .catch(() => {
        // Transient network outage; let RpcClient auto-reconnect silently.
      })
      .finally(() => {
        verifyingSession = false;
      });
  };

  const setConnectedState = (nextConnected: boolean): void => {
    connected = nextConnected;
    sheetPillDot.classList.toggle('is-connected', nextConnected);
    sheetControls?.setConnected(nextConnected);
  };

  const setSplitZoomedState = (nextZoomed: boolean): void => {
    splitZoomed = nextZoomed;
    sheetControls?.setSplitZoomed(nextZoomed);
  };

  const updateFontSize = (nextSize: number, persist: boolean): void => {
    const clamped = clampFontSize(Math.round(nextSize));
    if (persist) {
      try {
        saveDeviceSettings({ ...activeSettings, fontSize: clamped });
      } catch {
        // Ignore validation error if bounds unexpectedly reject
      }
      return;
    }
    if (clamped !== activeFontSize) {
      activeFontSize = clamped;
      sheetControls?.setFontSize(clamped);
      touchEditor?.setFontSize(clamped);
      applyCanvasMetrics(true);
    }
  };

  const rpc = new RpcClient({
    url: sessionWsUrl(sessionId),
    onOpen: () => {
      if (disposed || missingSessionShown) return;
      sessionErrorBox.hidden = true;
      latencyTracker.clearPending();
      clearPredictionExpiry();
      const gen = resync.onOpen();
      const currentDims = renderer.measureAndResizeCanvas(
        core,
        activeFontSize,
        DEFAULT_LINE_HEIGHT,
      );
      canvasMetrics.update(currentDims.rect);
      lastCols = currentDims.cols;
      lastRows = currentDims.rows;
      core.prepare_reattach();
      void rpc
        .attachUi(lastCols, lastRows)
        .then(() => {
          if (!disposed && resync.isCurrentGeneration(gen) && rpc.isOpen()) {
            setConnectedState(true);
            if (editorSurfaceMode === 'touch') {
              touchEditor?.handleReconnect();
            }
            void rpc
              .sendRequest('nvim_exec_lua', [
                "return type(vim.g.mapleader) == 'string' and vim.g.mapleader ~= '' and vim.g.mapleader or nil",
                [],
              ])
              .then((leader) => {
                if (!disposed && typeof leader === 'string' && leader.length > 0) {
                  accessoryBar?.setLeaderKeys(leader === ' ' ? '<Space>' : leader);
                }
              })
              .catch(() => {
                // Ignore if socket closes before leader query completes
              });
            void rpc
              .sendRequest('nvim_exec_lua', [
                "local ok, sz = pcall(require, 'webnvim.split_zoom'); return ok and sz.state() or nil",
                [],
              ])
              .then((zoomState) => {
                if (disposed || !zoomState || typeof zoomState !== 'object') return;
                const parsed = parseSplitZoomPayload([zoomState]);
                if (parsed) {
                  setSplitZoomedState(parsed.zoomed);
                }
              })
              .catch(() => {
                // Ignore if socket closes before split_zoom state query completes
              });
          }
        })
        .catch(() => {
          if (resync.isCurrentGeneration(gen)) {
            setConnectedState(false);
          }
        });
    },
    onBinaryFrame: (bytes) => {
      if (disposed || resync.isResyncInFlight()) return;
      const wasmStartMs = performance.now();
      const flushed = core.process_rpc_frame_at(bytes, wasmStartMs);
      const wasmEndMs = performance.now();
      const nextModeId = core.mode_id();
      if (nextModeId !== lastModeId) {
        lastModeId = nextModeId;
        notifyModeChange(core.mode_name());
      }
      if (flushed) {
        latencyTracker.recordRedrawFlush(wasmStartMs, wasmEndMs);
        if (core.pending_prediction_count() === 0) {
          clearPredictionExpiry();
        }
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
            core.prepare_reattach();
            resync.clearInFlightForReattach(gen);
            await rpc.attachUi(lastCols, lastRows);
            if (
              !disposed &&
              resync.isCurrentGeneration(gen) &&
              rpc.isOpen() &&
              core.needs_multigrid_resync()
            ) {
              // Multi-UI fallback: another attached UI kept ext_multigrid active in Neovim.
              await rpc.tryResize(tmpCols, lastRows);
              if (disposed || !resync.isCurrentGeneration(gen) || !rpc.isOpen()) return;
              await rpc.tryResize(lastCols, lastRows);
              if (disposed || !resync.isCurrentGeneration(gen) || !rpc.isOpen()) return;
              await rpc.sendRequest('nvim_exec_lua', [
                'for _, w in ipairs(vim.api.nvim_list_wins()) do local o = vim.wo[w].number; vim.wo[w].number = not o; vim.cmd("redraw"); vim.wo[w].number = o end; vim.cmd("redraw")',
                [],
              ]);
            }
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
      if (method === NOTIFY_BUF_SYNC) {
        touchEditor?.handleNotification(method, params);
        return;
      }
      if (method === NOTIFY_SPLIT_ZOOM) {
        const parsed = parseSplitZoomPayload(params);
        if (parsed) {
          setSplitZoomedState(parsed.zoomed);
        }
        return;
      }
      if (imageManager.handleNotification(method, params)) {
        return;
      }
      void clipboardBridge.handleNotification(method, params);
    },
    onRequest: (_msgid, method, _params, reply) => {
      if (disposed) {
        reply('editor disposed', null);
        return;
      }
      void clipboardBridge.handleRequest(method).then((result) => {
        if (disposed) return;
        if (result !== null) {
          reply(null, result);
        } else {
          reply(`unhandled rpc request: ${method}`, null);
        }
      });
    },
    onClose: () => {
      resync.onClose();
      latencyTracker.clearPending();
      clearPredictionExpiry();
      setConnectedState(false);
      if (!disposed) {
        verifySessionExistsOrShowError();
      }
    },
  });

  const openDrawer = (): void => {
    if (disposed || missingSessionShown) return;
    touchMenu?.hide();
    if (settingsModalOpen) {
      closeSettingsModal(false);
    }
    if (!sheetControls) {
      sheetControls = new EditorSheetControls({
        sessionId,
        initialFontSize: activeFontSize,
        initialConnected: connected && rpc.isOpen(),
        initialSplitZoomed: splitZoomed,
        initialEditorSurfaceMode: editorSurfaceMode,
        onFontSizeChange: (nextSize) => {
          updateFontSize(nextSize, true);
        },
        onReconnect: () => {
          rpc.reconnectNow();
        },
        onToggleEditorSurfaceMode: () => {
          const nextMode: EditorSurfaceMode = editorSurfaceMode === 'touch' ? 'canvas' : 'touch';
          closeDrawer(false);
          void setEditorSurfaceMode(nextMode);
        },
        onToggleSplitZoom: () => {
          if (!rpc.isOpen()) return;
          void rpc
            .sendRequest('nvim_exec_lua', [
              "return require('webnvim.split_zoom').toggle()",
              [],
            ])
            .then((res) => {
              if (disposed || !res || typeof res !== 'object') return;
              const parsed = parseSplitZoomPayload([res]);
              if (parsed) {
                setSplitZoomedState(parsed.zoomed);
              }
            })
            .catch(() => {
              // Ignore if socket closes while split zoom toggles
            });
        },
        onSelectSession: (nextId) => {
          closeDrawer(false);
          navigate(`/s/${encodeURIComponent(nextId)}`);
        },
        onOpenSettings: () => {
          closeDrawer(false);
          openSettingsModal();
        },
        onNavigate: () => {
          closeDrawer(false);
        },
      });
      drawerBody.append(sheetControls.element);
    } else {
      sheetControls.setConnected(connected && rpc.isOpen());
      sheetControls.setSplitZoomed(splitZoomed);
      sheetControls.setEditorSurfaceMode(editorSurfaceMode);
      sheetControls.setFontSize(activeFontSize);
    }
    sheetControls.refreshSessions();

    if (!fileNavigator) {
      fileNavigator = createFileNavigator({
        mode: 'drawer',
        targetSessionId: sessionId,
        onPathChange: (nextPath) => {
          fullBrowserLink.href = buildFilesRoute(nextPath, sessionId);
        },
        onOpenNewSession: async (relPath, workspaceRoot) => {
          const created = await createSession({
            file: relPath,
            cwd: workspaceRoot || undefined,
          });
          closeDrawer(false);
          navigate(`/s/${encodeURIComponent(created.id)}`);
        },
        onEditInSession: async (relPath) => {
          await openInSession(sessionId, { path: relPath });
          if (editorSurfaceMode === 'touch') {
            await touchEditor?.switchToCurrentBuffer();
          }
          closeDrawer(true);
        },
        onSwitchBuffer: async (bufnr) => {
          await openInSession(sessionId, { bufnr });
          if (editorSurfaceMode === 'touch') {
            await touchEditor?.switchToCurrentBuffer();
          }
          closeDrawer(true);
        },
      });
      drawerBody.append(fileNavigator.element);
    } else {
      fileNavigator.refresh();
    }
    drawerOpen = true;
    drawerPanel.style.transform = '';
    drawerPanel.inert = false;
    syncBackgroundInert();
    drawerBackdrop.hidden = false;
    drawerPanel.hidden = false;
    syncPhoneDrawerViewport();
    filesDrawerBtn.setAttribute('aria-expanded', 'true');
    sheetPill.setAttribute('aria-expanded', 'true');
    syncSheetPillVisibility();
    accessoryBar?.syncViewport();
    drawerPanel.focus();
  };

  filesDrawerBtn.addEventListener('click', () => {
    if (drawerOpen) {
      closeDrawer(true);
    } else {
      openDrawer();
    }
  });
  sheetPill.addEventListener('click', () => {
    if (drawerOpen) {
      closeDrawer(true);
    } else {
      openDrawer();
    }
  });
  drawerCloseBtn.addEventListener('click', () => closeDrawer(true));
  drawerBackdrop.addEventListener('click', () => closeDrawer(true));

  const onDrawerKeyDown = (event: KeyboardEvent): void => {
    if (!drawerOpen) return;
    trapDialogKeyDown(event, drawerPanel, () => {
      closeDrawer(true);
    });
  };
  drawerPanel.addEventListener('keydown', onDrawerKeyDown);
  window.visualViewport?.addEventListener('resize', syncPhoneDrawerViewport);
  window.visualViewport?.addEventListener('scroll', syncPhoneDrawerViewport);
  window.addEventListener('resize', syncPhoneDrawerViewport);
  window.visualViewport?.addEventListener('resize', syncTouchHostViewport);
  window.visualViewport?.addEventListener('scroll', syncTouchHostViewport);
  window.addEventListener('resize', syncTouchHostViewport);

  let sheetSwipePointerId: number | null = null;
  let sheetSwipeStartY = 0;
  let sheetSwipeDeltaY = 0;
  const onSheetSwipeDown = (event: PointerEvent): void => {
    if (!drawerOpen || deviceModeController.getMode() !== 'phone') return;
    if ((event.target as Element | null)?.closest('a, button, select, input')) return;
    sheetSwipePointerId = event.pointerId;
    sheetSwipeStartY = event.clientY;
    sheetSwipeDeltaY = 0;
  };
  const onSheetSwipeMove = (event: PointerEvent): void => {
    if (sheetSwipePointerId !== event.pointerId) return;
    sheetSwipeDeltaY = Math.max(0, event.clientY - sheetSwipeStartY);
    if (sheetSwipeDeltaY > 4) {
      drawerPanel.style.transform = `translateY(${sheetSwipeDeltaY}px)`;
    }
  };
  const onSheetSwipeEnd = (event: PointerEvent): void => {
    if (sheetSwipePointerId !== event.pointerId) return;
    const delta = sheetSwipeDeltaY;
    sheetSwipePointerId = null;
    sheetSwipeDeltaY = 0;
    drawerPanel.style.transform = '';
    if (delta > 64) {
      closeDrawer(true);
    }
  };
  drawerHandle.addEventListener('pointerdown', onSheetSwipeDown);
  drawerHeader.addEventListener('pointerdown', onSheetSwipeDown);
  window.addEventListener('pointermove', onSheetSwipeMove);
  window.addEventListener('pointerup', onSheetSwipeEnd);
  window.addEventListener('pointercancel', onSheetSwipeEnd);

  const sendTrackedInput = (keys: string): void => {
    const isOpen = rpc.isOpen();
    if (isOpen) {
      latencyTracker.recordInput(performance.now());
    }
    rpc.sendInput(keys);
    const nowMs = performance.now();
    if (isOpen && core.predict_input(keys, nowMs)) {
      scheduleRender();
      schedulePredictionExpiry(nowMs);
    }
  };

  keyboard = new KeyboardController({
    target: window,
    inputElement: editorInput,
    isPaused: () => drawerOpen || settingsModalOpen || editorSurfaceMode === 'touch',
    onInput: (keys) => {
      sendTrackedInput(keys);
    },
  });

  accessoryBar = new AccessoryBar({
    shell,
    keyboard,
    initialMode: core.mode_name(),
    initialSettings: activeSettings,
    isSuppressed: () =>
      drawerOpen || settingsModalOpen || missingSessionShown || editorSurfaceMode === 'touch',
    onOpenSheet: () => {
      if (drawerOpen) {
        closeDrawer(true);
      } else {
        openDrawer();
      }
    },
    onVisibilityChange: (visible) => {
      syncSheetPillVisibility(visible);
    },
    onViewportSync: () => {
      canvasMetrics.invalidate();
    },
  });
  syncSheetPillVisibility(accessoryBar.isVisible());
  modeListeners.add((mode) => {
    accessoryBar?.setMode(mode);
  });

  const enterVisualMode = (key: 'v' | 'V'): void => {
    void rpc
      .sendRequest('nvim_exec_lua', [
        `local m = vim.fn.mode(); if m == '${key}' then return end; if m ~= 'n' and m ~= 'nt' and m ~= 'v' and m ~= 'V' and m ~= string.char(22) then vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes('<C-\\\\><C-n>', true, false, true), 'n', false) end; vim.api.nvim_feedkeys('${key}', 'n', false)`,
        [],
      ])
      .catch(() => {});
  };

  const handleTouchMenuAction = (action: TouchMenuAction): void => {
    if (disposed || !rpc.isOpen()) return;
    const curMode = core.mode_name();
    switch (action) {
      case 'copy':
        if (curMode === 'visual') {
          sendTrackedInput('"+y');
        } else if (curMode === 'normal') {
          sendTrackedInput('"+yy');
        } else {
          sendTrackedInput('<C-\\><C-n>"+yy');
        }
        break;
      case 'paste':
        sendTrackedInput(curMode.startsWith('insert') ? '<C-r>+' : '"+p');
        break;
      case 'visual':
        enterVisualMode('v');
        break;
      case 'line-visual':
        enterVisualMode('V');
        break;
      case 'lsp-hover':
        void rpc
          .sendRequest('nvim_exec_lua', [
            "if vim.fn.mode():match('[vV\\x16]') then vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes('<Esc>', true, false, true), 'nx', false) end; pcall(vim.lsp.buf.hover)",
            [],
          ])
          .catch(() => {});
        break;
      case 'lsp-definition':
        void rpc
          .sendRequest('nvim_exec_lua', [
            "if vim.fn.mode():match('[vV\\x16]') then vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes('<Esc>', true, false, true), 'nx', false) end; pcall(vim.lsp.buf.definition)",
            [],
          ])
          .catch(() => {});
        break;
      case 'lsp-code-action':
        void rpc
          .sendRequest('nvim_exec_lua', ['pcall(vim.lsp.buf.code_action)', []])
          .catch(() => {});
        break;
      case 'dismiss':
        break;
    }
  };

  touchMenu = new TouchContextMenu({
    shell,
    onAction: handleTouchMenuAction,
    getBottomObstructionPx: () => accessoryBar?.getVisibleHeight() ?? 0,
  });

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

  const touch = new TouchController({
    canvas,
    metricsCache: canvasMetrics,
    isPaused: () =>
      drawerOpen || settingsModalOpen || missingSessionShown || editorSurfaceMode === 'touch',
    hitTest: hitTestCoords,
    hitTestGrid: hitTestGridCoords,
    getFontSize: () => activeFontSize,
    minFontSize: MIN_FONT_SIZE,
    maxFontSize: MAX_FONT_SIZE,
    onFontSizeChange: (nextSize, persist) => {
      updateFontSize(nextSize, persist);
    },
    onFocusEditor: () => {
      keyboard?.focus();
    },
    onMouseInput: (button, action, modifier, grid, row, col) => {
      rpc.sendMouseInput(button, action, modifier, grid, row, col);
    },
    onTapDismissOverlays: () => {
      if (touchMenu?.isOpen()) {
        touchMenu.hide();
        return true;
      }
      return false;
    },
    onLongPress: ({ clientX, clientY, hit }) => {
      if (disposed || missingSessionShown) return;
      rpc.sendMouseInput('left', 'press', '', hit.gridId, hit.row, hit.col);
      rpc.sendMouseInput('left', 'release', '', hit.gridId, hit.row, hit.col);
      if (core.mode_name() === 'normal') {
        sendTrackedInput('v');
      }
      touchMenu?.show(clientX, clientY);
    },
  });

  const mouse = new MouseController({
    canvas,
    metricsCache: canvasMetrics,
    isPaused: () =>
      drawerOpen || settingsModalOpen || missingSessionShown || editorSurfaceMode === 'touch',
    hitTest: hitTestCoords,
    hitTestGrid: hitTestGridCoords,
    shouldIgnoreClick: () => touch.wasRecentlyTouched(),
    onFocusEditor: () => {
      keyboard?.focus();
    },
    onMouseInput: (button, action, modifier, grid, row, col) => {
      rpc.sendMouseInput(button, action, modifier, grid, row, col);
    },
  });

  const unsubscribeDeviceMode = deviceModeController.subscribe((layout) => {
    applyDeviceLayoutAttrs(layout);
    syncPhoneDrawerViewport();
    syncSheetPillVisibility();
    accessoryBar?.syncViewport();
    applyCanvasMetrics(true);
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
    activeSettings = next;
    if (next.fontSize !== prevFontSize) {
      activeFontSize = next.fontSize;
      sheetControls?.setFontSize(activeFontSize);
      touchEditor?.setFontSize(activeFontSize);
      applyCanvasMetrics(true);
    }
    syncAnimationPrefs();
    syncLocalEchoPrefs();
  });

  const setEditorSurfaceMode = (nextMode: EditorSurfaceMode): Promise<void> => {
    const run = async (): Promise<void> => {
      if (disposed || missingSessionShown || editorSurfaceMode === nextMode) {
        return;
      }
      if (nextMode === 'touch') {
        touchMenu?.hide();
        editorSurfaceMode = 'touch';
        syncEditorModeUi();
        syncBackgroundInert();
        editorInput?.blur();
        canvas.blur();
        accessoryBar?.syncViewport();
        touchHost.hidden = false;
        syncTouchHostViewport();

        if (!touchEditor) {
          const { TouchEditor: TouchEditorCtor } = await import('./TouchEditor');
          if (disposed || missingSessionShown || editorSurfaceMode !== 'touch') {
            return;
          }
          touchEditor = new TouchEditorCtor({
            host: touchHost,
            rpc,
            fontSize: activeFontSize,
          });
        } else {
          touchEditor.setFontSize(activeFontSize);
        }

        await touchEditor.activate(0);
        if (!disposed && !missingSessionShown && editorSurfaceMode === 'touch') {
          focusActiveEditor();
        }
        return;
      }

      if (touchEditor) {
        await touchEditor.deactivate();
      }
      if (disposed || missingSessionShown) {
        return;
      }
      editorSurfaceMode = 'canvas';
      touchHost.hidden = true;
      syncTouchHostViewport();
      syncEditorModeUi();
      syncBackgroundInert();
      accessoryBar?.syncViewport();
      applyCanvasMetrics(true);
      focusActiveEditor();
    };

    const next = surfaceTransitionChain.then(run, run);
    surfaceTransitionChain = next.catch(() => {});
    return next;
  };

  editorModeToggleBtn.addEventListener('click', () => {
    void setEditorSurfaceMode(editorSurfaceMode === 'touch' ? 'canvas' : 'touch');
  });

  const teardownSessionResources = (): void => {
    if (resourcesTornDown) return;
    resourcesTornDown = true;
    clearPredictionExpiry();
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    reducedMotionQuery?.removeEventListener('change', onReducedMotionChange);
    unsubscribeDevice();
    unsubscribeDeviceMode();
    deviceModeController.dispose();
    window.removeEventListener('beforeunload', dispose);
    window.removeEventListener('pointermove', onSheetSwipeMove);
    window.removeEventListener('pointerup', onSheetSwipeEnd);
    window.removeEventListener('pointercancel', onSheetSwipeEnd);
    window.visualViewport?.removeEventListener('resize', syncPhoneDrawerViewport);
    window.visualViewport?.removeEventListener('scroll', syncPhoneDrawerViewport);
    window.removeEventListener('resize', syncPhoneDrawerViewport);
    window.visualViewport?.removeEventListener('resize', syncTouchHostViewport);
    window.visualViewport?.removeEventListener('scroll', syncTouchHostViewport);
    window.removeEventListener('resize', syncTouchHostViewport);
    drawerHandle.removeEventListener('pointerdown', onSheetSwipeDown);
    drawerHeader.removeEventListener('pointerdown', onSheetSwipeDown);
    drawerPanel.removeEventListener('keydown', onDrawerKeyDown);
    settingsModal.removeEventListener('keydown', onSettingsModalKeyDown);
    window.removeEventListener('keydown', onWindowModalKeyDown);
    closeSettingsModal(false);
    fileNavigator?.dispose();
    sheetControls?.dispose();
    resizeObserver.disconnect();
    modeListeners.clear();
    accessoryBar?.dispose();
    touchMenu?.dispose();
    touchEditor?.dispose();
    touchEditor = null;
    touch.dispose();
    mouse.dispose();
    canvasMetrics.dispose();
    keyboard?.dispose();
    rpc.close();
    resync.dispose();
    delete window.__webnvim;
    imageManager.dispose();
    renderer.dispose();
    core.free();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    teardownSessionResources();
  };

  window.addEventListener('beforeunload', dispose);

  window.__webnvim = {
    isConnected: () => connected && rpc.isOpen(),
    sessionId: () => sessionId,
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
    cellWidth: () => core.cell_width(),
    cellHeight: () => core.cell_height(),
    deviceMode: () => deviceModeController.getMode(),
    isSplitZoomed: () => splitZoomed,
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
    localEchoEnabled: () => core.local_echo_enabled(),
    localEchoUnderline: () => core.local_echo_underline(),
    pendingPredictionCount: () => core.pending_prediction_count(),
    editorSurfaceMode: () => editorSurfaceMode,
    setEditorSurfaceMode,
    touchEditorState: () =>
      touchEditor?.getState() ?? {
        active: false,
        synced: false,
        bufnr: null,
        changedtick: 0,
        clientId: '',
        editSeq: 0,
        text: '',
        pendingEditCount: 0,
        inFlight: false,
      },
  };

  if (!drawerOpen && !settingsModalOpen) {
    keyboard.focus();
  }
  rpc.connect();
  scheduleRender();

  return { dispose };
}

export function mountWebNvim(root: HTMLElement): AppRouter {
  const router = new AppRouter(root, async (route, mountRoot, navigate) => {
    if (route.kind === 'settings') {
      return mountSettingsView(mountRoot, { sessionId: route.sessionId });
    }
    if (route.kind === 'files') {
      return mountFileBrowserView(mountRoot, {
        initialPath: route.path,
        targetSessionId: route.sessionId,
        navigate,
      });
    }
    if (route.kind === 'preview') {
      const { mountPreviewView } = await import('./PreviewView');
      return mountPreviewView(mountRoot, route.filePath);
    }
    if (route.kind === 'editor') {
      return mountEditorView(mountRoot, route.sessionId, { navigate });
    }
    return mountLandingView(mountRoot);
  });
  router.start();
  return router;
}
