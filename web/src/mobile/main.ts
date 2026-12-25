import {
  defaultKeymap,
  history,
  historyKeymap,
  redo,
  redoDepth,
  undo,
  undoDepth,
} from '@codemirror/commands';
import { markdown, markdownKeymap } from '@codemirror/lang-markdown';
import { LanguageDescription } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  keymap,
  lineNumbers,
} from '@codemirror/view';

import { loadLastDir, normalizeAbsolutePath, parentDir, remapPathForRename } from './browserStore';
import { clearDraft, loadDraft, saveDraft } from './draft';
import { MobileFileBrowser } from './fileBrowser';
import { createHostFs, HostFsError } from './hostFs';
import { MobilePreviewController } from './preview';
import {
  loadMobileSettings,
  resolveMobileTheme,
  saveMobileSettings,
  type MobileSettings,
  type ResolvedMobileTheme,
} from './settingsStore';
import { MobileSettingsView } from './settingsView';
import {
  bytesEqual,
  copyCandidatePath,
  decodeHostFile,
  encodeHostFile,
  isDirectoryMode,
  isMarkdownFile,
  isProseFile,
  isReadOnlyMode,
  MAX_MOBILE_FILE_BYTES,
} from './text';
import { mobileEditorFontSize, mobileEditorTheme, themeMetaColor } from './theme';

type EditorStatus = 'saved' | 'saving' | 'offline' | 'conflict';

const AUTOSAVE_DEBOUNCE_MS = 500;

function requireEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

type HistoryState =
  | { view: 'browser'; dir: string; scrollTop: number }
  | { view: 'editor'; file: string }
  | { view: 'settings' };

function mobileUrl(params: { dir?: string; file?: string }): string {
  const qs = new URLSearchParams();
  if (params.file) qs.set('file', params.file);
  else if (params.dir) qs.set('dir', params.dir);
  const query = qs.toString();
  return query ? `${window.location.pathname}?${query}` : window.location.pathname;
}

class MobileEditorApp {
  private readonly hostFs = createHostFs();
  private readonly shell = requireEl<HTMLDivElement>('mobile-app');
  private readonly headerEl = requireEl<HTMLElement>('mobile-header');
  private readonly backBtn = requireEl<HTMLButtonElement>('mobile-back-btn');
  private readonly pathEl = requireEl<HTMLDivElement>('mobile-path');
  private readonly readOnlyEl = requireEl<HTMLSpanElement>('mobile-readonly');
  private readonly statusEl = requireEl<HTMLSpanElement>('mobile-status');
  private readonly conflictEl = requireEl<HTMLDivElement>('mobile-conflict');
  private readonly conflictTextEl = requireEl<HTMLParagraphElement>('mobile-conflict-text');
  private readonly reloadBtn = requireEl<HTMLButtonElement>('mobile-reload-btn');
  private readonly copyBtn = requireEl<HTMLButtonElement>('mobile-copy-btn');
  private readonly noticeEl = requireEl<HTMLDivElement>('mobile-notice');
  private readonly noticeTextEl = requireEl<HTMLSpanElement>('mobile-notice-text');
  private readonly noticeDismissBtn = requireEl<HTMLButtonElement>('mobile-notice-dismiss');
  private readonly messageEl = requireEl<HTMLDivElement>('mobile-message');
  private readonly editorHost = requireEl<HTMLDivElement>('mobile-editor');
  private readonly keyRow = requireEl<HTMLDivElement>('mobile-key-row');
  private readonly undoBtn = requireEl<HTMLButtonElement>('mobile-undo-btn');
  private readonly redoBtn = requireEl<HTMLButtonElement>('mobile-redo-btn');
  private readonly previewSlot = requireEl<HTMLDivElement>('mobile-key-row-slot');

  private readonly languageCompartment = new Compartment();
  private readonly themeCompartment = new Compartment();
  private readonly fontSizeCompartment = new Compartment();
  private readonly lineWrapCompartment = new Compartment();
  private readonly contentAttrsCompartment = new Compartment();
  private readonly scrollByDir = new Map<string, number>();
  private readonly browser: MobileFileBrowser;
  private readonly settingsView: MobileSettingsView;
  private readonly lightQuery: MediaQueryList;
  private readonly themeMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');

  private settings: MobileSettings = loadMobileSettings();
  private preview: MobilePreviewController | null = null;
  private mode: 'browser' | 'editor' | 'settings' = 'browser';
  private hasBrowserInHistory = false;
  private sessionGen = 0;
  private view: EditorView | null = null;
  private savedScrollTop = 0;
  private filePath = '';
  private readOnly = false;
  private hasBom = false;
  private eol: '\n' | '\r\n' = '\n';
  private baseMtimeMs = 0;

  private latestSeq = 0;
  private savedSeq = 0;
  private saveTimer: number | null = null;
  private savePromise: Promise<void> | null = null;
  private inFlight = false;
  private pendingSave = false;
  /** Writes not yet answered, by path. They can outlive the session that started them. */
  private readonly writing = new Map<string, Promise<void>>();
  private conflicted = false;
  private suppressingDocChange = false;

  constructor() {
    this.lightQuery = window.matchMedia('(prefers-color-scheme: light)');
    this.lightQuery.addEventListener('change', () => {
      if (this.settings.theme === 'system') {
        this.applyTheme();
      }
    });

    this.browser = new MobileFileBrowser(this.hostFs, {
      onNavigateDir: (dir) => {
        this.browser.setStartupNotice(null);
        this.navigateToDir(dir);
      },
      onOpenFile: (file) => this.navigateToFile(file),
      onScrollChange: (dir, scrollTop) => this.recordBrowserScroll(dir, scrollTop),
      onEntryRenamed: (oldPath, newPath) => this.handleEntryRenamed(oldPath, newPath),
      onEntryDeleted: () => undefined,
      onOpenSettings: () => this.openSettings(),
      onShowHiddenChange: (showHidden) => this.settingsView.syncShowHidden(showHidden),
    });

    this.settingsView = new MobileSettingsView({
      getSettings: () => this.settings,
      getShowHidden: () => this.browser.getShowHidden(),
      getCurrentDir: () => this.browser.getCurrentDir(),
      onUpdateSettings: (patch) => this.updateSettings(patch),
      onSetShowHidden: (show) => this.browser.setShowHidden(show),
      onClose: () => window.history.back(),
    });
  }

  private resolveCurrentTheme(): ResolvedMobileTheme {
    return resolveMobileTheme(this.settings.theme, this.lightQuery.matches);
  }

  private applyTheme(): void {
    const resolved = this.resolveCurrentTheme();
    document.documentElement.dataset.theme = resolved;
    document.documentElement.style.colorScheme = resolved;
    if (this.themeMeta) {
      this.themeMeta.content = themeMetaColor(resolved);
    }
    this.view?.dispatch({
      effects: this.themeCompartment.reconfigure(mobileEditorTheme(resolved)),
    });
    this.preview?.syncTheme();
  }

  private editorContentAttrs(): Record<string, string> {
    const enableProse = isProseFile(this.filePath) && this.settings.autocorrect;
    return enableProse
      ? { autocorrect: 'on', autocapitalize: 'sentences', spellcheck: 'true' }
      : { autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false' };
  }

  private updateSettings(patch: Partial<MobileSettings>): void {
    const prev = this.settings;
    this.settings = saveMobileSettings({ ...this.settings, ...patch });

    if (this.settings.theme !== prev.theme) {
      this.applyTheme();
    }
    if (this.settings.fontSize !== prev.fontSize && this.view) {
      this.view.dispatch({
        effects: this.fontSizeCompartment.reconfigure(mobileEditorFontSize(this.settings.fontSize)),
      });
    }
    if (this.settings.lineWrap !== prev.lineWrap && this.view) {
      this.view.dispatch({
        effects: this.lineWrapCompartment.reconfigure(
          this.settings.lineWrap ? EditorView.lineWrapping : [],
        ),
      });
    }
    if (this.settings.autocorrect !== prev.autocorrect && this.view) {
      this.view.dispatch({
        effects: this.contentAttrsCompartment.reconfigure(
          EditorView.contentAttributes.of(this.editorContentAttrs()),
        ),
      });
    }
  }

  private openSettings(): void {
    this.saveCurrentBrowserScroll();
    window.history.pushState({ view: 'settings' } satisfies HistoryState, '');
    this.showSettings();
  }

  private showSettings(): void {
    this.leaveEditor();
    this.mode = 'settings';
    this.browser.hide();
    this.headerEl.hidden = true;
    this.messageEl.hidden = true;
    this.editorHost.hidden = true;
    this.keyRow.hidden = true;
    this.conflictEl.hidden = true;
    this.settingsView.show();
    document.title = 'Settings - webnvim mobile';
  }

  private closeSettings(): void {
    this.settingsView.hide();
    this.mode = 'browser';
    this.browser.show();
    this.browser.resumeSearch();
    document.title = 'Files - webnvim mobile';
  }

  start(): void {
    this.applyTheme();
    this.bindViewport();
    this.bindEvents();
    this.preview = new MobilePreviewController({
      hostFs: this.hostFs,
      anchor: this.editorHost,
      buttonSlot: this.previewSlot,
      focusEditor: () => this.view?.focus(),
      blurEditor: () => {
        this.savedScrollTop = this.view?.scrollDOM.scrollTop ?? 0;
        this.view?.contentDOM.blur();
      },
      getEditorFilePath: () => this.filePath,
      getEditorText: () => (this.view ? this.docText(this.view.state) : ''),
      getEditorLine: () => this.getEditorLine(),
      getTheme: () => this.resolveCurrentTheme(),
      scrollEditorToLine: (line) => this.scrollEditorToLine(line),
      openInEditor: (targetPath, isStale) => this.switchFile(targetPath, isStale),
      onVisibilityChange: (open) => {
        this.editorHost.hidden = open;
        if (!open && this.view) {
          this.view.scrollDOM.scrollTop = this.savedScrollTop;
        }
      },
    });

    const params = new URLSearchParams(window.location.search);
    const file = params.get('file')?.trim() ?? '';
    if (file) {
      if (!file.startsWith('/')) {
        this.headerEl.hidden = false;
        this.browser.hide();
        this.showMessage('File path must be absolute.', true);
        return;
      }
      window.history.replaceState({ view: 'editor', file } satisfies HistoryState, '', mobileUrl({ file }));
      this.enterEditor(file);
      return;
    }

    const dirParam = params.get('dir')?.trim() ?? '';
    if (dirParam) {
      const dir = dirParam.startsWith('/') ? normalizeAbsolutePath(dirParam) : '/';
      this.hasBrowserInHistory = true;
      window.history.replaceState(
        { view: 'browser', dir, scrollTop: 0 } satisfies HistoryState,
        '',
        mobileUrl({ dir }),
      );
      this.enterBrowser(dir, 0);
      return;
    }

    void this.openInitialBrowser();
  }

  private async resolveWorkspaceFallbackDir(): Promise<string> {
    try {
      const info = await this.hostFs.health();
      if (info.workspace_root && info.workspace_root.startsWith('/')) {
        return normalizeAbsolutePath(info.workspace_root);
      }
      if (info.home_dir && info.home_dir.startsWith('/')) {
        return normalizeAbsolutePath(info.home_dir);
      }
    } catch {
      // Fall back to /
    }
    return '/';
  }

  private async openInitialBrowser(): Promise<void> {
    let target: string | null = null;
    let startupNotice: string | null = null;

    if (this.settings.startFolderMode === 'fixed' && this.settings.startFolderPath.startsWith('/')) {
      const configured = this.settings.startFolderPath;
      try {
        const stat = await this.hostFs.stat(configured, true);
        if (isDirectoryMode(stat.mode)) {
          target = configured;
        } else {
          const fallback = await this.resolveWorkspaceFallbackDir();
          target = fallback;
          startupNotice = `Start folder "${configured}" is not a folder. Opened "${fallback}" instead.`;
        }
      } catch {
        const fallback = await this.resolveWorkspaceFallbackDir();
        target = fallback;
        startupNotice = `Start folder "${configured}" could not be found. Opened "${fallback}" instead.`;
      }
    } else {
      target = loadLastDir() ?? (await this.resolveWorkspaceFallbackDir());
    }

    this.hasBrowserInHistory = true;
    window.history.replaceState(
      { view: 'browser', dir: target, scrollTop: 0 } satisfies HistoryState,
      '',
      mobileUrl({ dir: target }),
    );
    this.browser.setStartupNotice(startupNotice);
    this.enterBrowser(target, 0);
  }

  private recordBrowserScroll(dir: string, scrollTop: number): void {
    this.scrollByDir.set(dir, scrollTop);
    const state = window.history.state as HistoryState | null;
    if (state?.view === 'browser' && state.dir === dir) {
      window.history.replaceState(
        { view: 'browser', dir, scrollTop } satisfies HistoryState,
        '',
        window.location.href,
      );
    }
  }

  private saveCurrentBrowserScroll(): void {
    if (this.mode !== 'browser') return;
    this.recordBrowserScroll(this.browser.getCurrentDir(), this.browser.getScrollTop());
  }

  private navigateToDir(dir: string): void {
    const norm = normalizeAbsolutePath(dir);
    this.saveCurrentBrowserScroll();
    this.hasBrowserInHistory = true;
    window.history.pushState(
      { view: 'browser', dir: norm, scrollTop: 0 } satisfies HistoryState,
      '',
      mobileUrl({ dir: norm }),
    );
    this.enterBrowser(norm, 0);
  }

  private navigateToFile(filePath: string): void {
    const norm = normalizeAbsolutePath(filePath);
    this.saveCurrentBrowserScroll();
    this.hasBrowserInHistory = true;
    window.history.pushState(
      { view: 'editor', file: norm } satisfies HistoryState,
      '',
      mobileUrl({ file: norm }),
    );
    this.enterEditor(norm);
  }

  private enterBrowser(dir: string, scrollTop: number): void {
    this.leaveEditor();
    this.settingsView.hide();
    this.mode = 'browser';
    this.headerEl.hidden = true;
    this.messageEl.hidden = true;
    this.editorHost.hidden = true;
    this.keyRow.hidden = true;
    this.conflictEl.hidden = true;
    this.browser.show();
    document.title = 'Files - webnvim mobile';
    void this.browser.openDir(dir, { scrollTop });
  }

  private enterEditor(file: string): void {
    this.leaveEditor();
    this.settingsView.hide();
    this.mode = 'editor';
    this.browser.hide();
    this.headerEl.hidden = false;
    this.filePath = file;
    this.setEditorHeader(file);
    this.messageEl.hidden = false;
    this.messageEl.dataset.error = 'false';
    this.messageEl.textContent = 'Loading…';
    void this.openFile(this.sessionGen);
  }

  private setEditorHeader(file: string): void {
    this.pathEl.textContent = file;
    this.pathEl.title = file;
    document.title = `${file.split('/').pop() ?? file} - webnvim mobile`;
  }

  private handleEntryRenamed(oldPath: string, newPath: string): void {
    if (!this.filePath) return;
    const remapped = remapPathForRename(this.filePath, oldPath, newPath);
    if (!remapped) return;
    this.filePath = remapped;
    if (this.mode === 'editor') {
      this.setEditorHeader(remapped);
      window.history.replaceState(
        { view: 'editor', file: remapped } satisfies HistoryState,
        '',
        mobileUrl({ file: remapped }),
      );
    }
  }

  private leaveEditor(): void {
    if (this.view && !this.readOnly && !this.conflicted && this.isDirty()) {
      this.clearSaveTimer();
      void this.flushSave(this.filePath, this.sessionGen);
    }
    this.preview?.close();
    this.preview?.setVisible(false);
    this.sessionGen += 1;
    this.clearSaveTimer();
    if (this.view) {
      this.view.destroy();
      this.view = null;
    }
    this.savePromise = null;
    this.inFlight = false;
    this.pendingSave = false;
    this.conflicted = false;
    this.latestSeq = 0;
    this.savedSeq = 0;
    this.readOnlyEl.hidden = true;
    this.statusEl.hidden = true;
    this.conflictEl.hidden = true;
    this.hideNotice();
    this.editorHost.hidden = true;
    this.keyRow.hidden = true;
  }

  private bindViewport(): void {
    const fit = (): void => {
      const vp = window.visualViewport;
      if (!vp) return;
      this.shell.style.height = `${vp.height}px`;
      this.shell.style.top = `${vp.offsetTop}px`;
    };
    window.visualViewport?.addEventListener('resize', fit);
    window.visualViewport?.addEventListener('scroll', fit);
    fit();
  }

  private bindEvents(): void {
    const keepFocus = (e: Event): void => e.preventDefault();
    this.keyRow.addEventListener('pointerdown', keepFocus);
    this.keyRow.addEventListener('mousedown', keepFocus);

    this.undoBtn.addEventListener('click', () => {
      if (!this.view || this.readOnly) return;
      undo(this.view);
      this.updateHistoryButtons();
    });
    this.redoBtn.addEventListener('click', () => {
      if (!this.view || this.readOnly) return;
      redo(this.view);
      this.updateHistoryButtons();
    });

    this.backBtn.addEventListener('click', () => {
      if (this.hasBrowserInHistory) {
        window.history.back();
      } else {
        this.navigateToDir(this.filePath ? parentDir(this.filePath) : '/');
      }
    });

    window.addEventListener('popstate', (e) => {
      const state = e.state as HistoryState | null;
      if (state?.view === 'settings') {
        this.showSettings();
        return;
      }
      const params = new URLSearchParams(window.location.search);
      const file = state?.view === 'editor' ? state.file : params.get('file')?.trim() ?? '';
      if (file && file.startsWith('/')) {
        this.enterEditor(file);
        return;
      }
      const rawDir = state?.view === 'browser' ? state.dir : params.get('dir')?.trim() ?? '';
      const dir = rawDir && rawDir.startsWith('/') ? normalizeAbsolutePath(rawDir) : loadLastDir() ?? '/';
      const scrollTop =
        state?.view === 'browser' && typeof state.scrollTop === 'number'
          ? state.scrollTop
          : this.scrollByDir.get(dir) ?? 0;
      this.hasBrowserInHistory = true;
      // Back from Settings keeps the list and its search as they were.
      if (this.mode === 'settings' && dir === this.browser.getCurrentDir()) {
        this.closeSettings();
        return;
      }
      this.enterBrowser(dir, scrollTop);
    });

    this.reloadBtn.addEventListener('click', () => void this.reloadHostVersion());
    this.copyBtn.addEventListener('click', () => void this.keepAsCopy());
    this.noticeDismissBtn.addEventListener('click', () => this.hideNotice());

    const flushIfActive = (): void => {
      if (!this.view || this.readOnly || this.conflicted || !this.isDirty()) return;
      this.clearSaveTimer();
      void this.flushSave(this.filePath, this.sessionGen);
    };
    window.addEventListener('pagehide', () => {
      flushIfActive();
      this.hostFs.closeConnections();
    });
    window.addEventListener('online', flushIfActive);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushIfActive();
    });
  }

  private showMessage(text: string, isError: boolean): void {
    this.editorHost.hidden = true;
    this.keyRow.hidden = true;
    this.statusEl.hidden = true;
    this.conflictEl.hidden = true;
    this.messageEl.hidden = false;
    this.messageEl.textContent = text;
    this.messageEl.dataset.error = isError ? 'true' : 'false';
  }

  private setStatus(status: EditorStatus): void {
    this.statusEl.hidden = false;
    this.statusEl.dataset.status = status;
    this.statusEl.textContent = status;
  }

  private showConflict(message: string, canReload: boolean): void {
    this.conflicted = true;
    this.pendingSave = false;
    this.clearSaveTimer();
    this.setStatus('conflict');
    this.conflictTextEl.textContent = message;
    this.reloadBtn.disabled = !canReload;
    this.conflictEl.hidden = false;
  }

  private hideConflict(): void {
    this.conflicted = false;
    this.conflictEl.hidden = true;
    this.reloadBtn.disabled = false;
  }

  private showNotice(text: string): void {
    this.noticeTextEl.textContent = text;
    this.noticeEl.hidden = false;
  }

  private hideNotice(): void {
    this.noticeTextEl.textContent = '';
    this.noticeEl.hidden = true;
  }

  private clearSaveTimer(): void {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }

  private isDirty(): boolean {
    return this.latestSeq !== this.savedSeq;
  }

  private docText(state: EditorState): string {
    return state.doc.sliceString(0, state.doc.length, this.eol);
  }

  private updateHistoryButtons(): void {
    if (!this.view) {
      this.undoBtn.disabled = true;
      this.redoBtn.disabled = true;
      return;
    }
    this.undoBtn.disabled = undoDepth(this.view.state) === 0;
    this.redoBtn.disabled = redoDepth(this.view.state) === 0;
  }

  private getEditorLine(): number {
    if (!this.view) return 1;
    const { scrollDOM } = this.view;
    const topBlock = this.view.lineBlockAtHeight(scrollDOM.scrollTop);
    const bottomBlock = this.view.lineBlockAtHeight(scrollDOM.scrollTop + scrollDOM.clientHeight);
    const head = this.view.state.selection.main.head;
    if (head >= topBlock.from && head <= bottomBlock.to) {
      return this.view.state.doc.lineAt(head).number;
    }
    return this.view.state.doc.lineAt(topBlock.from).number;
  }

  private scrollEditorToLine(zeroBasedLine: number): void {
    if (!this.view) return;
    const lineNumber = Math.max(1, Math.min(this.view.state.doc.lines, zeroBasedLine + 1));
    const line = this.view.state.doc.line(lineNumber);
    this.view.dispatch({
      selection: { anchor: line.from },
      effects: EditorView.scrollIntoView(line.from, { y: 'start' }),
    });
    this.savedScrollTop = this.view.scrollDOM.scrollTop;
  }

  private async loadFileData(filePath: string): Promise<
    | { ok: true; stat: { mode: number; mtime_ms: number }; bytes: Uint8Array; decoded: { text: string; hasBom: boolean; eol: '\n' | '\r\n' } }
    | { ok: false; error: string }
  > {
    try {
      // A write of this path from an earlier session must land first.
      await this.writing.get(filePath);
      // Stat before read so an edit between the two requests surfaces as a conflict.
      const stat = await this.hostFs.stat(filePath);
      if (isDirectoryMode(stat.mode)) {
        return { ok: false, error: 'Directories cannot be opened in the editor.' };
      }
      if (stat.size > MAX_MOBILE_FILE_BYTES) {
        return { ok: false, error: 'Files larger than 1 MiB cannot be opened on mobile.' };
      }
      const bytes = await this.hostFs.read(filePath, 0, MAX_MOBILE_FILE_BYTES + 1);
      const decoded = decodeHostFile(bytes);
      if (!decoded.ok) {
        return { ok: false, error: decoded.error };
      }
      return { ok: true, stat, bytes, decoded: decoded.file };
    } catch (err) {
      return { ok: false, error: formatError(err) };
    }
  }

  private applyLoadedFile(
    filePath: string,
    loaded: { stat: { mode: number; mtime_ms: number }; bytes: Uint8Array; decoded: { text: string; hasBom: boolean; eol: '\n' | '\r\n' } },
  ): void {
    this.sessionGen += 1;
    const gen = this.sessionGen;
    this.filePath = filePath;
    this.setEditorHeader(filePath);
    this.browser.notifyFileOpened(filePath);
    this.hideConflict();
    this.hideNotice();
    this.clearSaveTimer();
    this.inFlight = false;
    this.pendingSave = false;
    this.savePromise = null;
    this.readOnly = isReadOnlyMode(loaded.stat.mode);
    this.readOnlyEl.hidden = !this.readOnly;

    const draft = this.readOnly ? null : loadDraft(filePath);
    const draftBytes = draft ? encodeHostFile(draft.text, draft.hasBom) : null;
    const restoreDraft = draft !== null && draftBytes !== null && !bytesEqual(draftBytes, loaded.bytes);

    if (draft && !restoreDraft) {
      clearDraft(filePath);
    }

    if (restoreDraft && draft) {
      this.hasBom = draft.hasBom;
      this.eol = draft.eol;
      this.baseMtimeMs = draft.mtimeMs;
      this.latestSeq = 1;
      this.savedSeq = 0;
      this.mountEditor(draft.text);
      this.setStatus('saving');
      void this.flushSave(this.filePath, gen);
    } else {
      this.hasBom = loaded.decoded.hasBom;
      this.eol = loaded.decoded.eol;
      this.baseMtimeMs = loaded.stat.mtime_ms;
      this.latestSeq = 0;
      this.savedSeq = 0;
      this.mountEditor(loaded.decoded.text);
      this.setStatus('saved');
    }
  }

  private async openFile(gen: number): Promise<void> {
    const loaded = await this.loadFileData(this.filePath);
    if (gen !== this.sessionGen) return;
    if (!loaded.ok) {
      this.showMessage(loaded.error, true);
      return;
    }
    this.applyLoadedFile(this.filePath, loaded);
  }

  private async switchFile(targetPath: string, isStale?: () => boolean): Promise<boolean> {
    const outgoingPath = this.filePath;
    const gen = this.sessionGen;
    const aborted = (): boolean => gen !== this.sessionGen || (isStale?.() ?? false);
    if (this.view && !this.readOnly && this.isDirty()) {
      // Persist latest local edits synchronously before flushing so offline/conflicted drafts stay safe.
      saveDraft(this.filePath, {
        text: this.docText(this.view.state),
        hasBom: this.hasBom,
        eol: this.eol,
        mtimeMs: this.baseMtimeMs,
        updatedAt: Date.now(),
      });
      this.clearSaveTimer();
      if (!this.conflicted) {
        await this.flushAllPendingSaves();
        if (aborted()) return false;
      }
    }
    const outgoingConflicted = this.conflicted;
    const outgoingUnsaved = !this.readOnly && this.view !== null && this.isDirty();
    const loaded = await this.loadFileData(targetPath);
    if (aborted()) return false;
    if (!loaded.ok) return false;
    this.applyLoadedFile(targetPath, loaded);
    if (outgoingConflicted) {
      this.showNotice(
        `Conflict on ${outgoingPath}. Your unsaved draft was preserved locally.`,
      );
    } else if (outgoingUnsaved) {
      this.showNotice(`Could not save ${outgoingPath}. Your unsaved draft was preserved locally.`);
    }
    window.history.replaceState(
      { view: 'editor', file: targetPath } satisfies HistoryState,
      '',
      mobileUrl({ file: targetPath }),
    );
    return true;
  }

  private async flushAllPendingSaves(): Promise<void> {
    if (!this.inFlight && !this.conflicted && this.isDirty()) {
      await this.flushSave(this.filePath, this.sessionGen);
    }
    while (this.inFlight || (this.pendingSave && !this.conflicted)) {
      if (this.inFlight && this.savePromise) {
        await this.savePromise;
      } else {
        this.pendingSave = false;
        await this.flushSave(this.filePath, this.sessionGen);
      }
    }
  }

  private mountEditor(initialText: string): void {
    const md = isMarkdownFile(this.filePath);
    const prose = isProseFile(this.filePath);
    const resolvedTheme = this.resolveCurrentTheme();

    const extensions: Extension[] = [
      this.themeCompartment.of(mobileEditorTheme(resolvedTheme)),
      this.fontSizeCompartment.of(mobileEditorFontSize(this.settings.fontSize)),
      this.lineWrapCompartment.of(this.settings.lineWrap ? EditorView.lineWrapping : []),
      drawSelection(),
      highlightActiveLine(),
      history(),
      this.contentAttrsCompartment.of(EditorView.contentAttributes.of(this.editorContentAttrs())),
      this.languageCompartment.of(md ? markdown({ codeLanguages: languages }) : []),
      keymap.of([...(md ? markdownKeymap : []), ...defaultKeymap, ...historyKeymap]),
      EditorState.readOnly.of(this.readOnly),
      EditorView.editable.of(!this.readOnly),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          this.updateHistoryButtons();
          if (!this.suppressingDocChange && !this.readOnly) {
            this.onUserEdit(this.docText(update.state));
          }
        }
      }),
    ];
    if (!prose) {
      extensions.push(lineNumbers());
    }

    this.savedScrollTop = 0;
    this.view?.destroy();
    const state = EditorState.create({ doc: initialText, extensions });
    this.view = new EditorView({ state, parent: this.editorHost });

    this.messageEl.hidden = true;
    this.editorHost.hidden = false;
    this.undoBtn.hidden = this.readOnly;
    this.redoBtn.hidden = this.readOnly;
    this.keyRow.hidden = this.readOnly && !md;
    this.preview?.setVisible(md);
    this.updateHistoryButtons();

    if (!md) {
      void this.loadCodeLanguage();
    }
  }

  private async loadCodeLanguage(): Promise<void> {
    const desc = LanguageDescription.matchFilename(languages, this.filePath);
    if (!desc || !this.view) return;
    const gen = this.sessionGen;
    try {
      const support = await desc.load();
      if (gen !== this.sessionGen) return;
      this.view?.dispatch({
        effects: this.languageCompartment.reconfigure(support),
      });
    } catch {
      // Fall back to plain text if language chunk fails to load.
    }
  }

  private onUserEdit(text: string): void {
    this.latestSeq += 1;
    saveDraft(this.filePath, {
      text,
      hasBom: this.hasBom,
      eol: this.eol,
      mtimeMs: this.baseMtimeMs,
      updatedAt: Date.now(),
    });
    if (this.conflicted) return;
    this.clearSaveTimer();
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.flushSave(this.filePath, this.sessionGen);
    }, AUTOSAVE_DEBOUNCE_MS);
  }

  private async flushSave(filePath: string, gen: number): Promise<void> {
    if (this.inFlight) {
      this.pendingSave = true;
      await this.savePromise;
      return;
    }
    if (!this.view || this.readOnly || this.conflicted || !this.isDirty()) return;

    const savingSeq = this.latestSeq;
    const savingText = this.docText(this.view.state);
    const savingBytes = encodeHostFile(savingText, this.hasBom);
    const expectMtimeMs = this.baseMtimeMs;

    this.inFlight = true;
    this.setStatus('saving');

    const run = (async () => {
      try {
        const result = await this.hostFs.write(filePath, savingBytes, { expectMtimeMs });
        if (gen !== this.sessionGen) {
          await this.flushDetachedDraft(filePath, savingBytes, expectMtimeMs, result.mtime_ms);
          return;
        }
        this.acceptConfirmedSave(savingSeq, result.mtime_ms);
      } catch (err) {
        if (gen !== this.sessionGen) return;
        if (err instanceof HostFsError && err.errno === 'ESTALE') {
          await this.handleStaleWrite(savingSeq, savingBytes, gen);
        } else if (err instanceof HostFsError && (err.errno === 'EACCES' || err.errno === 'EROFS')) {
          this.showConflict(`Cannot save: ${err.message}`, true);
        } else {
          this.setStatus('offline');
        }
      } finally {
        if (gen === this.sessionGen) {
          this.inFlight = false;
          if (this.pendingSave && !this.conflicted) {
            this.pendingSave = false;
            void this.flushSave(this.filePath, gen);
          }
        }
      }
    })();
    this.savePromise = run;
    this.writing.set(filePath, run);
    await run;
    if (this.writing.get(filePath) === run) this.writing.delete(filePath);
  }

  /** The editor left `filePath` while a write was in flight: sends what was typed after it. */
  private async flushDetachedDraft(
    filePath: string,
    sent: Uint8Array,
    baseMtimeMs: number,
    newMtimeMs: number,
  ): Promise<void> {
    const draft = loadDraft(filePath);
    if (!draft) return;
    const bytes = encodeHostFile(draft.text, draft.hasBom);
    if (!bytesEqual(bytes, sent)) {
      if (draft.mtimeMs !== baseMtimeMs) return;
      // Rebase first, so that a failed write does not show as a conflict later.
      saveDraft(filePath, { ...draft, mtimeMs: newMtimeMs });
      await this.hostFs.write(filePath, bytes, { expectMtimeMs: newMtimeMs });
      if (loadDraft(filePath)?.text !== draft.text) return;
    }
    clearDraft(filePath);
  }

  private acceptConfirmedSave(savingSeq: number, newMtimeMs: number): void {
    this.baseMtimeMs = newMtimeMs;
    this.savedSeq = savingSeq;
    if (this.latestSeq === savingSeq) {
      clearDraft(this.filePath);
      this.setStatus('saved');
    } else if (this.view) {
      // Keep newer local edits in the draft, anchored to the newly confirmed mtime.
      saveDraft(this.filePath, {
        text: this.docText(this.view.state),
        hasBom: this.hasBom,
        eol: this.eol,
        mtimeMs: newMtimeMs,
        updatedAt: Date.now(),
      });
      this.pendingSave = true;
    }
  }

  private async handleStaleWrite(
    savingSeq: number,
    savingBytes: Uint8Array,
    gen: number,
  ): Promise<void> {
    try {
      const hostStat = await this.hostFs.stat(this.filePath);
      if (gen !== this.sessionGen) return;
      if (hostStat.size <= MAX_MOBILE_FILE_BYTES) {
        const hostBytes = await this.hostFs.read(this.filePath, 0, MAX_MOBILE_FILE_BYTES + 1);
        if (gen !== this.sessionGen) return;
        if (bytesEqual(hostBytes, savingBytes)) {
          // An earlier save reached the host and only its reply was lost.
          this.acceptConfirmedSave(savingSeq, hostStat.mtime_ms);
          return;
        }
      }
      this.showConflict(
        'This file changed on the host. Autosave is paused to protect both versions.',
        true,
      );
    } catch (reReadErr) {
      if (gen !== this.sessionGen) return;
      if (reReadErr instanceof HostFsError && reReadErr.errno === 'ENOENT') {
        this.showConflict(
          'This file was deleted on the host. Autosave is paused.',
          false,
        );
      } else {
        this.setStatus('offline');
      }
    }
  }

  private async reloadHostVersion(): Promise<void> {
    if (!this.view) return;
    const { view, filePath, sessionGen: gen } = this;
    this.reloadBtn.disabled = true;
    try {
      const stat = await this.hostFs.stat(filePath);
      if (gen !== this.sessionGen) return;
      if (isDirectoryMode(stat.mode)) {
        this.showMessage('Path is now a directory.', true);
        return;
      }
      if (stat.size > MAX_MOBILE_FILE_BYTES) {
        this.showMessage('Host file is now larger than 1 MiB.', true);
        return;
      }
      const bytes = await this.hostFs.read(filePath, 0, MAX_MOBILE_FILE_BYTES + 1);
      if (gen !== this.sessionGen) return;
      const decoded = decodeHostFile(bytes);
      if (!decoded.ok) {
        this.showMessage(decoded.error, true);
        return;
      }

      this.hasBom = decoded.file.hasBom;
      this.eol = decoded.file.eol;
      this.baseMtimeMs = stat.mtime_ms;
      this.suppressingDocChange = true;
      try {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: decoded.file.text },
        });
      } finally {
        this.suppressingDocChange = false;
      }
      this.savedSeq = this.latestSeq;
      clearDraft(filePath);
      this.hideConflict();
      this.setStatus('saved');
    } catch (err) {
      if (gen !== this.sessionGen) return;
      this.conflictTextEl.textContent = `Could not reload host version: ${formatError(err)}`;
      this.reloadBtn.disabled = false;
    }
  }

  private async keepAsCopy(): Promise<void> {
    if (!this.view) return;
    const { filePath, sessionGen: gen } = this;
    this.copyBtn.disabled = true;
    try {
      const bytes = encodeHostFile(this.docText(this.view.state), this.hasBom);
      const copyPath = await this.hostFs.saveUniqueCopy(filePath, bytes, (attempt) =>
        copyCandidatePath(filePath, attempt),
      );
      if (gen !== this.sessionGen) return;
      this.conflictTextEl.textContent = `Saved your version to ${copyPath}. Original host edit was kept.`;
    } catch (err) {
      if (gen !== this.sessionGen) return;
      this.conflictTextEl.textContent = `Could not save copy: ${formatError(err)}`;
    } finally {
      this.copyBtn.disabled = false;
    }
  }
}

function formatError(err: unknown): string {
  if (err instanceof HostFsError) return `${err.message} (${err.errno})`;
  if (err instanceof Error) return err.message;
  return String(err);
}

new MobileEditorApp().start();
