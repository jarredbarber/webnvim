import { listSessions, type SessionInfo } from '../net';
import { buildSettingsRoute, isPlainPrimaryClick } from './router';
import { MAX_FONT_SIZE, MIN_FONT_SIZE, clampFontSize } from './settingsStore';

const SESSION_LIST_SWR_TTL_MS = 2000;

export type EditorSurfaceMode = 'canvas' | 'touch';

export interface EditorSheetControlsOptions {
  sessionId: string;
  initialFontSize: number;
  initialConnected: boolean;
  initialSplitZoomed: boolean;
  initialEditorSurfaceMode?: EditorSurfaceMode;
  onFontSizeChange: (nextSize: number) => void;
  onReconnect: () => void;
  onToggleSplitZoom: () => void;
  onToggleEditorSurfaceMode?: () => void;
  onSelectSession: (nextSessionId: string) => void;
  onOpenSettings?: () => void;
  onNavigate?: () => void;
}

/**
 * Compact thumb-friendly controls inside the editor bottom sheet / tablet side drawer:
 * connection status & reconnect, active-split zoom toggle, font size stepper, and session switcher.
 */
export class EditorSheetControls {
  readonly element: HTMLElement;

  private readonly sessionId: string;
  private readonly onFontSizeChange: (nextSize: number) => void;
  private readonly onSelectSession: (nextSessionId: string) => void;

  private readonly statusBadge: HTMLSpanElement;
  private readonly reconnectBtn: HTMLButtonElement;
  private readonly splitZoomBtn: HTMLButtonElement;
  private readonly editorModeBtn: HTMLButtonElement;
  private readonly fontDecBtn: HTMLButtonElement;
  private readonly fontReadout: HTMLSpanElement;
  private readonly fontIncBtn: HTMLButtonElement;
  private readonly sessionSelect: HTMLSelectElement;

  private fontSize: number;
  private disposed = false;
  private sessionFetchSeq = 0;
  private lastSessionsFetchedAt = 0;

  constructor(options: EditorSheetControlsOptions) {
    this.sessionId = options.sessionId;
    this.fontSize = options.initialFontSize;
    this.onFontSizeChange = options.onFontSizeChange;
    this.onSelectSession = options.onSelectSession;

    this.element = document.createElement('section');
    this.element.id = 'editor-sheet-controls';
    this.element.className = 'editor-sheet-controls';
    this.element.setAttribute('aria-label', 'Editor quick controls');

    // Row 1: Connection status + Reconnect + Split Zoom
    const statusRow = document.createElement('div');
    statusRow.className = 'editor-sheet-row';

    this.statusBadge = document.createElement('span');
    this.statusBadge.id = 'sheet-connection-status';
    this.statusBadge.className = 'editor-sheet-status';

    this.reconnectBtn = document.createElement('button');
    this.reconnectBtn.type = 'button';
    this.reconnectBtn.id = 'sheet-reconnect-btn';
    this.reconnectBtn.className = 'btn-secondary editor-sheet-btn';
    this.reconnectBtn.textContent = 'Reconnect';
    this.reconnectBtn.addEventListener('click', () => {
      options.onReconnect();
    });

    this.splitZoomBtn = document.createElement('button');
    this.splitZoomBtn.type = 'button';
    this.splitZoomBtn.id = 'sheet-split-zoom-btn';
    this.splitZoomBtn.className = 'btn-secondary editor-sheet-btn';
    this.splitZoomBtn.addEventListener('click', () => {
      options.onToggleSplitZoom();
    });

    this.editorModeBtn = document.createElement('button');
    this.editorModeBtn.type = 'button';
    this.editorModeBtn.id = 'sheet-editor-mode-btn';
    this.editorModeBtn.className = 'btn-secondary editor-sheet-btn';
    this.editorModeBtn.addEventListener('click', () => {
      options.onToggleEditorSurfaceMode?.();
    });

    statusRow.append(this.statusBadge, this.reconnectBtn, this.splitZoomBtn, this.editorModeBtn);

    // Row 2: Font size controls
    const fontRow = document.createElement('div');
    fontRow.className = 'editor-sheet-row editor-sheet-font-row';

    const fontLabel = document.createElement('span');
    fontLabel.className = 'editor-sheet-label';
    fontLabel.textContent = 'Font Size';

    const fontStepper = document.createElement('div');
    fontStepper.className = 'editor-sheet-stepper';

    this.fontDecBtn = document.createElement('button');
    this.fontDecBtn.type = 'button';
    this.fontDecBtn.id = 'sheet-font-dec-btn';
    this.fontDecBtn.className = 'btn-secondary editor-sheet-step-btn';
    this.fontDecBtn.setAttribute('aria-label', 'Decrease font size');
    this.fontDecBtn.textContent = '-';
    this.fontDecBtn.addEventListener('click', () => {
      this.stepFontSize(-1);
    });

    this.fontReadout = document.createElement('span');
    this.fontReadout.id = 'sheet-font-size-readout';
    this.fontReadout.className = 'editor-sheet-font-readout';
    this.fontReadout.setAttribute('aria-live', 'polite');

    this.fontIncBtn = document.createElement('button');
    this.fontIncBtn.type = 'button';
    this.fontIncBtn.id = 'sheet-font-inc-btn';
    this.fontIncBtn.className = 'btn-secondary editor-sheet-step-btn';
    this.fontIncBtn.setAttribute('aria-label', 'Increase font size');
    this.fontIncBtn.textContent = '+';
    this.fontIncBtn.addEventListener('click', () => {
      this.stepFontSize(1);
    });

    fontStepper.append(this.fontDecBtn, this.fontReadout, this.fontIncBtn);
    fontRow.append(fontLabel, fontStepper);

    // Row 3: Session switcher + links to / and /settings
    const sessionRow = document.createElement('div');
    sessionRow.className = 'editor-sheet-row editor-sheet-session-row';

    const sessionLabel = document.createElement('label');
    sessionLabel.htmlFor = 'sheet-session-select';
    sessionLabel.className = 'editor-sheet-label';
    sessionLabel.textContent = 'Session';

    this.sessionSelect = document.createElement('select');
    this.sessionSelect.id = 'sheet-session-select';
    this.sessionSelect.className = 'editor-sheet-select';
    this.sessionSelect.setAttribute('aria-label', 'Switch Neovim session');
    this.renderSessionOptions([
      {
        id: this.sessionId,
        title: this.sessionId,
        cwd: '',
        mode: 'normal',
        pid: null,
        cols: 80,
        rows: 24,
        pinned: false,
        active: true,
        dirty: false,
        last_active_at: 0,
      },
    ]);
    this.sessionSelect.addEventListener('change', () => {
      const nextId = this.sessionSelect.value;
      if (nextId && nextId !== this.sessionId) {
        this.onSelectSession(nextId);
      }
    });

    const navLinks = document.createElement('div');
    navLinks.className = 'editor-sheet-nav-links';

    const sessionsLink = document.createElement('a');
    sessionsLink.id = 'sheet-sessions-link';
    sessionsLink.href = '/';
    sessionsLink.dataset.link = 'true';
    sessionsLink.className = 'btn-secondary editor-sheet-btn';
    sessionsLink.textContent = 'Sessions';
    sessionsLink.addEventListener('click', () => {
      options.onNavigate?.();
    });

    const settingsLink = document.createElement('a');
    settingsLink.id = 'sheet-settings-link';
    settingsLink.href = buildSettingsRoute(this.sessionId);
    settingsLink.dataset.link = 'true';
    settingsLink.className = 'btn-secondary editor-sheet-btn';
    settingsLink.textContent = 'Settings';
    settingsLink.addEventListener('click', (event) => {
      if (options.onOpenSettings && isPlainPrimaryClick(event)) {
        event.preventDefault();
        options.onOpenSettings();
        return;
      }
      options.onNavigate?.();
    });

    navLinks.append(sessionsLink, settingsLink);
    sessionRow.append(sessionLabel, this.sessionSelect, navLinks);

    this.element.append(statusRow, fontRow, sessionRow);

    this.setConnected(options.initialConnected);
    this.setSplitZoomed(options.initialSplitZoomed);
    this.setEditorSurfaceMode(options.initialEditorSurfaceMode ?? 'canvas');
    this.setFontSize(options.initialFontSize);
  }

  private stepFontSize(delta: number): void {
    const next = clampFontSize(this.fontSize + delta);
    if (next !== this.fontSize) {
      this.onFontSizeChange(next);
    }
  }

  setConnected(connected: boolean): void {
    if (this.disposed) return;
    this.statusBadge.textContent = connected ? 'Connected' : 'Disconnected';
    this.statusBadge.dataset.connected = connected ? 'true' : 'false';
    this.statusBadge.classList.toggle('is-connected', connected);
  }

  setSplitZoomed(zoomed: boolean): void {
    if (this.disposed) return;
    this.splitZoomBtn.setAttribute('aria-pressed', zoomed ? 'true' : 'false');
    this.splitZoomBtn.textContent = zoomed ? 'Restore Splits' : 'Zoom Split';
    this.splitZoomBtn.classList.toggle('is-active', zoomed);
  }

  setEditorSurfaceMode(mode: EditorSurfaceMode): void {
    if (this.disposed) return;
    const isTouch = mode === 'touch';
    this.editorModeBtn.setAttribute('aria-pressed', isTouch ? 'true' : 'false');
    this.editorModeBtn.textContent = isTouch ? 'Canvas Mode' : 'Touch Mode';
    this.editorModeBtn.classList.toggle('is-active', isTouch);
  }

  setFontSize(size: number): void {
    if (this.disposed) return;
    this.fontSize = size;
    this.fontReadout.textContent = `${size}px`;
    this.fontDecBtn.disabled = size <= MIN_FONT_SIZE;
    this.fontIncBtn.disabled = size >= MAX_FONT_SIZE;
  }

  private renderSessionOptions(sessions: readonly SessionInfo[]): void {
    const frag = document.createDocumentFragment();
    let seenCurrent = false;
    for (const s of sessions) {
      if (s.id === this.sessionId) {
        seenCurrent = true;
      }
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = s.title && s.title !== s.id ? `${s.title} (${s.id})` : s.id;
      opt.selected = s.id === this.sessionId;
      frag.append(opt);
    }
    if (!seenCurrent) {
      const opt = document.createElement('option');
      opt.value = this.sessionId;
      opt.textContent = this.sessionId;
      opt.selected = true;
      frag.prepend(opt);
    }
    this.sessionSelect.replaceChildren(frag);
    this.sessionSelect.value = this.sessionId;
  }

  refreshSessions(force = false): void {
    if (this.disposed) return;
    if (
      !force &&
      this.lastSessionsFetchedAt > 0 &&
      Date.now() - this.lastSessionsFetchedAt < SESSION_LIST_SWR_TTL_MS
    ) {
      return;
    }
    const seq = ++this.sessionFetchSeq;
    void listSessions()
      .then((sessions) => {
        if (this.disposed || seq !== this.sessionFetchSeq) return;
        this.lastSessionsFetchedAt = Date.now();
        this.renderSessionOptions(sessions);
      })
      .catch(() => {
        // Keep existing session option when offline
      });
  }

  dispose(): void {
    this.disposed = true;
  }
}
