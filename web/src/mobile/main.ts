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

import { clearDraft, loadDraft, saveDraft } from './draft';
import { createHostFs, HostFsError } from './hostFs';
import { MobilePreviewController } from './preview';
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
import { mobileEditorTheme } from './theme';

type EditorStatus = 'saved' | 'saving' | 'offline' | 'conflict';

const AUTOSAVE_DEBOUNCE_MS = 500;

function requireEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

class MobileEditorApp {
  private readonly hostFs = createHostFs();
  private readonly shell = requireEl<HTMLDivElement>('mobile-app');
  private readonly pathEl = requireEl<HTMLDivElement>('mobile-path');
  private readonly readOnlyEl = requireEl<HTMLSpanElement>('mobile-readonly');
  private readonly statusEl = requireEl<HTMLSpanElement>('mobile-status');
  private readonly conflictEl = requireEl<HTMLDivElement>('mobile-conflict');
  private readonly conflictTextEl = requireEl<HTMLParagraphElement>('mobile-conflict-text');
  private readonly reloadBtn = requireEl<HTMLButtonElement>('mobile-reload-btn');
  private readonly copyBtn = requireEl<HTMLButtonElement>('mobile-copy-btn');
  private readonly messageEl = requireEl<HTMLDivElement>('mobile-message');
  private readonly editorHost = requireEl<HTMLDivElement>('mobile-editor');
  private readonly keyRow = requireEl<HTMLDivElement>('mobile-key-row');
  private readonly undoBtn = requireEl<HTMLButtonElement>('mobile-undo-btn');
  private readonly redoBtn = requireEl<HTMLButtonElement>('mobile-redo-btn');
  private readonly previewSlot = requireEl<HTMLDivElement>('mobile-key-row-slot');

  private readonly languageCompartment = new Compartment();
  private readonly lineSeparatorCompartment = new Compartment();

  private preview: MobilePreviewController | null = null;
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
  private conflicted = false;
  private suppressingDocChange = false;

  start(): void {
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
      scrollEditorToLine: (line) => this.scrollEditorToLine(line),
      openInEditor: (targetPath) => this.switchFile(targetPath),
      onVisibilityChange: (open) => {
        this.editorHost.hidden = open;
        if (!open && this.view) {
          this.view.scrollDOM.scrollTop = this.savedScrollTop;
        }
      },
    });

    const file = new URLSearchParams(window.location.search).get('file')?.trim() ?? '';
    if (!file) {
      this.showMessage('No file specified. Open /mobile/?file=/path/to/file.', true);
      return;
    }
    if (!file.startsWith('/')) {
      this.showMessage('File path must be absolute.', true);
      return;
    }
    this.filePath = file;
    this.pathEl.textContent = file;
    this.pathEl.title = file;
    document.title = `${file.split('/').pop() ?? file} - webnvim mobile`;

    void this.openFile();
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

    this.reloadBtn.addEventListener('click', () => void this.reloadHostVersion());
    this.copyBtn.addEventListener('click', () => void this.keepAsCopy());

    const flushIfActive = (): void => {
      if (!this.view || this.readOnly || this.conflicted || !this.isDirty()) return;
      this.clearSaveTimer();
      void this.flushSave();
    };
    window.addEventListener('pagehide', flushIfActive);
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

  private setFileHeader(file: string): void {
    this.filePath = file;
    this.pathEl.textContent = file;
    this.pathEl.title = file;
    document.title = `${file.split('/').pop() ?? file} - webnvim mobile`;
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
    this.setFileHeader(filePath);
    this.hideConflict();
    this.clearSaveTimer();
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
      void this.flushSave();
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

  private async openFile(): Promise<void> {
    const loaded = await this.loadFileData(this.filePath);
    if (!loaded.ok) {
      this.showMessage(loaded.error, true);
      return;
    }
    this.applyLoadedFile(this.filePath, loaded);
  }

  private async switchFile(targetPath: string): Promise<boolean> {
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
      }
    }
    const loaded = await this.loadFileData(targetPath);
    if (!loaded.ok) return false;
    this.applyLoadedFile(targetPath, loaded);
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.set('file', targetPath);
    window.history.replaceState(null, '', nextUrl);
    return true;
  }

  private async flushAllPendingSaves(): Promise<void> {
    if (!this.inFlight && !this.conflicted && this.isDirty()) {
      await this.flushSave();
    }
    while (this.inFlight || (this.pendingSave && !this.conflicted)) {
      if (this.inFlight && this.savePromise) {
        await this.savePromise;
      } else {
        this.pendingSave = false;
        await this.flushSave();
      }
    }
  }

  private mountEditor(initialText: string): void {
    const md = isMarkdownFile(this.filePath);
    const prose = isProseFile(this.filePath);

    const contentAttrs = prose
      ? { autocorrect: 'on', autocapitalize: 'sentences', spellcheck: 'true' }
      : { autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false' };

    const extensions: Extension[] = [
      mobileEditorTheme,
      EditorView.lineWrapping,
      drawSelection(),
      highlightActiveLine(),
      history(),
      EditorView.contentAttributes.of(contentAttrs),
      this.lineSeparatorCompartment.of(EditorState.lineSeparator.of(this.eol)),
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
    try {
      const support = await desc.load();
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
      void this.flushSave();
    }, AUTOSAVE_DEBOUNCE_MS);
  }

  private async flushSave(): Promise<void> {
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
        const result = await this.hostFs.write(this.filePath, savingBytes, { expectMtimeMs });
        this.acceptConfirmedSave(savingSeq, result.mtime_ms);
      } catch (err) {
        if (err instanceof HostFsError && err.errno === 'ESTALE') {
          await this.handleStaleWrite(savingSeq, savingBytes);
        } else if (err instanceof HostFsError && (err.errno === 'EACCES' || err.errno === 'EROFS')) {
          this.showConflict(`Cannot save: ${err.message}`, true);
        } else {
          this.setStatus('offline');
        }
      } finally {
        this.inFlight = false;
        if (this.pendingSave && !this.conflicted) {
          this.pendingSave = false;
          void this.flushSave();
        }
      }
    })();
    this.savePromise = run;
    await run;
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

  private async handleStaleWrite(savingSeq: number, savingBytes: Uint8Array): Promise<void> {
    try {
      const hostStat = await this.hostFs.stat(this.filePath);
      if (hostStat.size <= MAX_MOBILE_FILE_BYTES) {
        const hostBytes = await this.hostFs.read(this.filePath, 0, MAX_MOBILE_FILE_BYTES + 1);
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
    this.reloadBtn.disabled = true;
    try {
      const stat = await this.hostFs.stat(this.filePath);
      if (isDirectoryMode(stat.mode)) {
        this.showMessage('Path is now a directory.', true);
        return;
      }
      if (stat.size > MAX_MOBILE_FILE_BYTES) {
        this.showMessage('Host file is now larger than 1 MiB.', true);
        return;
      }
      const bytes = await this.hostFs.read(this.filePath, 0, MAX_MOBILE_FILE_BYTES + 1);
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
        this.view.dispatch({
          changes: { from: 0, to: this.view.state.doc.length, insert: decoded.file.text },
          effects: this.lineSeparatorCompartment.reconfigure(
            EditorState.lineSeparator.of(this.eol),
          ),
        });
      } finally {
        this.suppressingDocChange = false;
      }
      this.savedSeq = this.latestSeq;
      clearDraft(this.filePath);
      this.hideConflict();
      this.setStatus('saved');
    } catch (err) {
      this.conflictTextEl.textContent = `Could not reload host version: ${formatError(err)}`;
      this.reloadBtn.disabled = false;
    }
  }

  private async keepAsCopy(): Promise<void> {
    if (!this.view) return;
    this.copyBtn.disabled = true;
    try {
      const bytes = encodeHostFile(this.docText(this.view.state), this.hasBom);
      const copyPath = await this.hostFs.saveUniqueCopy(this.filePath, bytes, (attempt) =>
        copyCandidatePath(this.filePath, attempt),
      );
      this.conflictTextEl.textContent = `Saved your version to ${copyPath}. Original host edit was kept.`;
    } catch (err) {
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
