/**
 * Full-screen Markdown preview controller for `/mobile/`.
 * Reuses `PreviewPane` and `resolvePreviewLink` while routing all host reads through `HostFs`.
 */
import type { PreviewColors } from '../net/protocol';
import type { PreviewAssetReader } from '../ui/previewDocument';
import { resolvePreviewLink } from '../ui/previewLink';
import { PreviewPane, type PreviewHeaderHandle } from '../ui/previewPane';
import { HostFsError, type HostFs } from './hostFs';
import { decodeHostFile, isDirectoryMode, MAX_MOBILE_FILE_BYTES } from './text';

const PREVIEW_DARK_COLORS: PreviewColors = {
  dark: true,
  bg: 0x1e1e2e,
  fg: 0xcdd6f4,
  heading: 0x89b4fa,
  link: 0x89b4fa,
  code_bg: 0x181825,
  border: 0x45475a,
  muted: 0xa6adc8,
};

const PREVIEW_LIGHT_COLORS: PreviewColors = {
  dark: false,
  bg: 0xeff1f5,
  fg: 0x4c4f69,
  heading: 0x1e66f5,
  link: 0x1e66f5,
  code_bg: 0xe6e9ef,
  border: 0xbcc0cc,
  muted: 0x6c6f85,
};

interface PreviewEntry {
  path: string;
  text: string;
  scrollLine: number | null;
  initialCursorLine: number;
}

export interface MobilePreviewCallbacks {
  hostFs: HostFs;
  anchor: Element;
  buttonSlot: Element;
  focusEditor: () => void;
  blurEditor: () => void;
  getEditorFilePath: () => string;
  getEditorText: () => string;
  getEditorLine: () => number;
  scrollEditorToLine: (zeroBasedLine: number) => void;
  openInEditor: (filePath: string) => Promise<boolean>;
  onVisibilityChange: (open: boolean) => void;
}

export class MobilePreviewController {
  private readonly button: HTMLButtonElement;
  private readonly pane: PreviewPane;
  private readonly lightQuery: MediaQueryList;
  private readonly assetReader: PreviewAssetReader;

  private stack: PreviewEntry[] = [];
  private loadGeneration = 0;
  private paneEl: HTMLElement | null = null;
  private noticeEl: HTMLDivElement | null = null;
  private disposed = false;

  constructor(private readonly callbacks: MobilePreviewCallbacks) {
    this.lightQuery = window.matchMedia('(prefers-color-scheme: light)');
    this.lightQuery.addEventListener('change', this.onColorSchemeChange);

    this.button = document.createElement('button');
    this.button.id = 'mobile-preview-btn';
    this.button.type = 'button';
    this.button.textContent = 'Preview';
    this.button.hidden = true;
    this.button.addEventListener('click', () => this.open());
    this.callbacks.buttonSlot.append(this.button);

    this.assetReader = {
      stat: async (filePath, follow) => {
        try {
          const stat = await this.callbacks.hostFs.stat(filePath, follow);
          return { mode: stat.mode, size: stat.size };
        } catch {
          return null;
        }
      },
      read: async (filePath, limit) => {
        try {
          return await this.callbacks.hostFs.read(filePath, 0, limit);
        } catch {
          return null;
        }
      },
    };

    this.pane = new PreviewPane({
      anchor: this.callbacks.anchor,
      focusEditor: () => this.callbacks.focusEditor(),
      onClose: () => this.back(),
      onFollowLink: (fromPath, rawLink) => {
        void this.followLink(fromPath, rawLink);
      },
      onScrollLine: (line) => {
        const current = this.currentEntry();
        if (current) current.scrollLine = line;
      },
      assetReader: this.assetReader,
      paneClassName: 'mobile-preview-pane',
      renderHeader: ({ onClose }) => this.buildHeader(onClose),
    });
  }

  setVisible(visible: boolean): void {
    this.button.hidden = !visible;
  }

  isOpen(): boolean {
    return this.stack.length > 0;
  }

  open(): void {
    if (this.disposed) return;
    const editorPath = this.callbacks.getEditorFilePath();
    if (!editorPath) return;
    const cursorLine = this.callbacks.getEditorLine();
    const text = this.callbacks.getEditorText();
    this.callbacks.blurEditor();
    this.loadGeneration += 1;
    this.stack = [{ path: editorPath, text, scrollLine: null, initialCursorLine: cursorLine }];
    this.callbacks.onVisibilityChange(true);
    this.renderCurrent(cursorLine);
  }

  close(): void {
    if (!this.isOpen()) return;
    this.loadGeneration += 1;
    this.stack = [];
    this.paneEl = null;
    this.noticeEl = null;
    this.pane.update({ open: false });
    this.callbacks.onVisibilityChange(false);
  }

  dispose(): void {
    this.disposed = true;
    this.loadGeneration += 1;
    this.stack = [];
    this.lightQuery.removeEventListener('change', this.onColorSchemeChange);
    this.pane.dispose();
    this.button.remove();
    this.paneEl = null;
    this.noticeEl = null;
  }

  private currentEntry(): PreviewEntry | null {
    return this.stack.length > 0 ? this.stack[this.stack.length - 1] : null;
  }

  private currentColors(): PreviewColors {
    return this.lightQuery.matches ? PREVIEW_LIGHT_COLORS : PREVIEW_DARK_COLORS;
  }

  private syncThemeAttr(): void {
    if (this.paneEl) {
      this.paneEl.dataset.theme = this.lightQuery.matches ? 'light' : 'dark';
    }
  }

  private readonly onColorSchemeChange = (): void => {
    this.syncThemeAttr();
    const current = this.currentEntry();
    if (!current || this.disposed) return;
    const cursorLine =
      current.scrollLine !== null ? current.scrollLine + 1 : current.initialCursorLine;
    this.renderCurrent(cursorLine);
  };

  private renderCurrent(cursorLine: number): void {
    const current = this.currentEntry();
    if (!current) return;
    const text =
      current.path === this.callbacks.getEditorFilePath()
        ? this.callbacks.getEditorText()
        : current.text;
    current.text = text;
    this.setNotice('');
    this.pane.update({
      open: true,
      path: current.path,
      text,
      cursorLine,
      colors: this.currentColors(),
    });
    this.syncThemeAttr();
  }

  private closeToEditor(scrollLine: number | null): void {
    this.loadGeneration += 1;
    this.stack = [];
    this.paneEl = null;
    this.noticeEl = null;
    this.pane.update({ open: false });
    this.callbacks.onVisibilityChange(false);
    if (scrollLine !== null) {
      this.callbacks.scrollEditorToLine(scrollLine);
    }
    this.callbacks.focusEditor();
  }

  private back(): void {
    this.loadGeneration += 1;
    if (this.stack.length <= 1) {
      const scrollLine = this.stack[0]?.scrollLine ?? null;
      this.closeToEditor(scrollLine);
      return;
    }
    this.stack.pop();
    const prev = this.currentEntry()!;
    const cursorLine = prev.scrollLine !== null ? prev.scrollLine + 1 : prev.initialCursorLine;
    this.renderCurrent(cursorLine);
  }

  private async editCurrent(): Promise<void> {
    const generation = ++this.loadGeneration;
    const current = this.currentEntry();
    if (!current) return;
    if (current.path === this.callbacks.getEditorFilePath()) {
      this.closeToEditor(current.scrollLine);
      return;
    }
    const ok = await this.callbacks.openInEditor(current.path);
    if (generation !== this.loadGeneration || this.disposed) return;
    if (!ok) {
      this.setNotice(`Cannot open ${current.path} in editor.`);
      return;
    }
    this.closeToEditor(current.scrollLine);
  }

  private async followLink(fromPath: string, rawLink: string): Promise<void> {
    if (!this.isOpen() || this.disposed) return;
    const targetPath = resolvePreviewLink(fromPath, rawLink);
    if (!targetPath) return;

    const generation = ++this.loadGeneration;
    const isStale = (): boolean => generation !== this.loadGeneration || !this.isOpen() || this.disposed;

    if (targetPath === this.callbacks.getEditorFilePath()) {
      this.stack.push({
        path: targetPath,
        text: this.callbacks.getEditorText(),
        scrollLine: null,
        initialCursorLine: 1,
      });
      this.renderCurrent(1);
      return;
    }

    try {
      const stat = await this.callbacks.hostFs.stat(targetPath);
      if (isStale()) return;
      if (isDirectoryMode(stat.mode)) {
        this.setNotice('Cannot preview a directory.');
        return;
      }
      if (stat.size > MAX_MOBILE_FILE_BYTES) {
        this.setNotice('Files larger than 1 MiB cannot be previewed on mobile.');
        return;
      }
      const bytes = await this.callbacks.hostFs.read(targetPath, 0, MAX_MOBILE_FILE_BYTES + 1);
      if (isStale()) return;
      const decoded = decodeHostFile(bytes);
      if (!decoded.ok) {
        this.setNotice(decoded.error);
        return;
      }
      this.stack.push({
        path: targetPath,
        text: decoded.file.text,
        scrollLine: null,
        initialCursorLine: 1,
      });
      this.renderCurrent(1);
    } catch (err) {
      if (isStale()) return;
      const detail = err instanceof HostFsError ? `${err.message} (${err.errno})` : String(err);
      this.setNotice(`Cannot open ${targetPath}: ${detail}`);
    }
  }

  private setNotice(message: string): void {
    if (!this.noticeEl) return;
    this.noticeEl.textContent = message;
    this.noticeEl.hidden = message.length === 0;
  }

  private buildHeader(onClose: () => void): PreviewHeaderHandle {
    const wrapper = document.createElement('div');
    wrapper.className = 'mobile-preview-chrome';

    const header = document.createElement('div');
    header.className = 'mobile-preview-header';

    const backBtn = document.createElement('button');
    backBtn.id = 'mobile-preview-back-btn';
    backBtn.type = 'button';
    backBtn.className = 'mobile-preview-btn';
    backBtn.textContent = 'Back';
    backBtn.addEventListener('click', onClose);

    const pathLabel = document.createElement('span');
    pathLabel.id = 'mobile-preview-path';
    pathLabel.className = 'mobile-preview-path';

    const editBtn = document.createElement('button');
    editBtn.id = 'mobile-preview-edit-btn';
    editBtn.type = 'button';
    editBtn.className = 'mobile-preview-btn primary';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => {
      void this.editCurrent();
    });

    const notice = document.createElement('div');
    notice.id = 'mobile-preview-notice';
    notice.className = 'mobile-preview-notice';
    notice.setAttribute('role', 'alert');
    notice.hidden = true;
    this.noticeEl = notice;

    header.append(backBtn, pathLabel, editBtn);
    wrapper.append(header, notice);

    queueMicrotask(() => {
      this.paneEl = wrapper.closest('.mobile-preview-pane');
      this.syncThemeAttr();
    });

    return {
      element: wrapper,
      setPath: (path: string) => {
        pathLabel.textContent = pathLabel.title = path;
      },
    };
  }
}
