/**
 * Touch-friendly host file browser for `/mobile/` with virtualized rows, `rg` search,
 * recent files, accessible action menus, and non-replacing file management.
 */
import {
  baseName,
  breadcrumbSegments,
  canDuplicateEntry,
  duplicateCandidateName,
  effectiveMtimeMs,
  filterEntriesByName,
  filterVisibleEntries,
  formatMtimeShort,
  isBrokenSymlink,
  isDirectoryEntry,
  isHiddenName,
  isRealDirectoryEntry,
  isSymlinkEntry,
  joinPath,
  loadRecentFiles,
  loadShowHidden,
  loadSortMode,
  MAX_SEARCH_RESULTS,
  normalizeAbsolutePath,
  parentDir,
  recordRecentFile,
  removeRecentFilesUnder,
  renameRecentFiles,
  saveLastDir,
  saveShowHidden,
  saveSortMode,
  type SortMode,
  validateEntryName,
} from './browserStore';
import { clearDraftsUnderPrefix, moveDraftsUnderPrefix } from './draft';
import {
  HostFsError,
  type FileSearchHandle,
  type HostFs,
  type HostFsDirEntry,
} from './hostFs';

const ROW_HEIGHT = 52;
const OVERSCAN = 8;
const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_PX = 10;

type DisplayRow =
  | { kind: 'entry'; entry: HostFsDirEntry; path: string; subtitle: string }
  | { kind: 'search'; relPath: string; name: string; path: string; subtitle: string };

type DialogMode =
  | { kind: 'new-file' }
  | { kind: 'new-folder' }
  | { kind: 'rename'; entry: HostFsDirEntry; path: string }
  | { kind: 'move'; entry: HostFsDirEntry; path: string }
  | { kind: 'duplicate'; entry: HostFsDirEntry; path: string }
  | { kind: 'delete'; entry: HostFsDirEntry; path: string };

export interface FileBrowserCallbacks {
  onNavigateDir: (dir: string) => void;
  onOpenFile: (filePath: string) => void;
  onScrollChange: (dir: string, scrollTop: number) => void;
  onEntryRenamed: (oldPath: string, newPath: string) => void;
  onEntryDeleted: (targetPath: string) => void;
  onOpenSettings: () => void;
  onShowHiddenChange: (showHidden: boolean) => void;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function requireEl<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

function formatFsError(err: unknown, context?: { action?: string; name?: string }): string {
  if (err instanceof HostFsError) {
    if (err.errno === 'ENOTEMPTY' && context?.name) {
      return `Folder "${context.name}" is not empty and cannot be deleted.`;
    }
    if (err.errno === 'EEXIST') {
      return 'An entry with that name already exists. Nothing was changed.';
    }
    if (err.errno === 'EXDEV') {
      return 'Cannot move across filesystems (EXDEV).';
    }
    if (err.errno === 'EFBIG') {
      return 'File exceeds the daemon maximum write size (EFBIG).';
    }
    return `${err.message} (${err.errno})`;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

export class MobileFileBrowser {
  private readonly root = requireEl<HTMLDivElement>('mobile-browser');
  private readonly breadcrumbsEl = requireEl<HTMLElement>('mb-breadcrumbs');
  private readonly searchInput = requireEl<HTMLInputElement>('mb-search');
  private readonly sortBtn = requireEl<HTMLButtonElement>('mb-sort-btn');
  private readonly hiddenBtn = requireEl<HTMLButtonElement>('mb-hidden-btn');
  private readonly newFileBtn = requireEl<HTMLButtonElement>('mb-new-file-btn');
  private readonly newFolderBtn = requireEl<HTMLButtonElement>('mb-new-folder-btn');
  private readonly settingsBtn = requireEl<HTMLButtonElement>('mb-settings-btn');
  private readonly noticeEl = requireEl<HTMLDivElement>('mb-notice');
  private readonly scroller = requireEl<HTMLDivElement>('mb-scroll');
  private readonly recentsEl = requireEl<HTMLElement>('mb-recents');
  private readonly recentsListEl = requireEl<HTMLDivElement>('mb-recents-list');
  private readonly listEmptyEl = requireEl<HTMLDivElement>('mb-empty');
  private readonly listSpacer = requireEl<HTMLDivElement>('mb-list');

  private readonly menuBackdrop = requireEl<HTMLDivElement>('mb-menu-backdrop');
  private readonly menuTitleEl = requireEl<HTMLDivElement>('mb-menu-title');
  private readonly menuItemsEl = requireEl<HTMLDivElement>('mb-menu-items');
  private readonly menuCloseBtn = requireEl<HTMLButtonElement>('mb-menu-close');

  private readonly dialogBackdrop = requireEl<HTMLDivElement>('mb-dialog-backdrop');
  private readonly dialogForm = requireEl<HTMLFormElement>('mb-dialog');
  private readonly dialogTitleEl = requireEl<HTMLHeadingElement>('mb-dialog-title');
  private readonly dialogDescEl = requireEl<HTMLParagraphElement>('mb-dialog-desc');
  private readonly dialogLabelEl = requireEl<HTMLLabelElement>('mb-dialog-label');
  private readonly dialogInputEl = requireEl<HTMLInputElement>('mb-dialog-input');
  private readonly dialogErrorEl = requireEl<HTMLDivElement>('mb-dialog-error');
  private readonly dialogCancelBtn = requireEl<HTMLButtonElement>('mb-dialog-cancel');
  private readonly dialogConfirmBtn = requireEl<HTMLButtonElement>('mb-dialog-confirm');

  private currentDir = '/';
  private rawEntries: HostFsDirEntry[] = [];
  private displayRows: DisplayRow[] = [];
  private searchResults: DisplayRow[] = [];
  private sortMode: SortMode = loadSortMode();
  private showHidden = loadShowHidden();
  private recentFiles: string[] = loadRecentFiles();
  private searchQuery = '';
  private rgAvailable = true;
  private searchHandle: FileSearchHandle | null = null;
  private searchGen = 0;
  private loadGen = 0;
  private readError: string | null = null;
  private searchError: string | null = null;
  private startupNotice: string | null = null;
  private searchTruncated = false;
  private searching = false;
  private searchInterrupted = false;

  private renderRaf: number | null = null;
  private scrollSaveRaf: number | null = null;
  private menuTarget: { entry: HostFsDirEntry; path: string } | null = null;
  private activeDialog: DialogMode | null = null;
  private lastFocusedBeforeOverlay: HTMLElement | null = null;
  private longPressTimer: number | null = null;
  private longPressStart: { x: number; y: number } | null = null;
  private suppressNextClick = false;
  private visible = false;

  constructor(
    private readonly hostFs: HostFs,
    private readonly callbacks: FileBrowserCallbacks,
  ) {
    this.bindEvents();
    this.updateControlLabels();
  }

  getCurrentDir(): string {
    return this.currentDir;
  }

  getScrollTop(): number {
    return this.scroller.scrollTop;
  }

  getShowHidden(): boolean {
    return this.showHidden;
  }

  setShowHidden(show: boolean): void {
    if (this.showHidden === show) return;
    this.showHidden = show;
    saveShowHidden(show);
    this.updateControlLabels();
    this.callbacks.onShowHiddenChange(show);
    if (this.searchQuery.trim().length > 0) {
      this.startSearch(this.searchQuery);
    } else {
      this.rebuildRows();
      this.renderWindow();
    }
  }

  setStartupNotice(message: string | null): void {
    this.startupNotice = message;
    this.updateNotice();
  }

  show(): void {
    this.visible = true;
    this.root.hidden = false;
    this.recentFiles = loadRecentFiles();
    this.renderRecents();
    this.scheduleRender();
  }

  hide(): void {
    this.visible = false;
    this.searchInterrupted = this.searching;
    this.cancelSearch();
    this.closeMenu();
    this.closeDialog();
    this.root.hidden = true;
  }

  /** Starts again a search that `hide` stopped. */
  resumeSearch(): void {
    if (this.searchInterrupted && this.searchQuery.trim()) this.startSearch(this.searchQuery);
    this.searchInterrupted = false;
  }

  notifyFileOpened(filePath: string): void {
    this.recentFiles = recordRecentFile(filePath);
    if (this.visible) {
      this.renderRecents();
    }
  }

  async openDir(dirPath: string, options: { scrollTop?: number; clearSearch?: boolean } = {}): Promise<void> {
    const norm = normalizeAbsolutePath(dirPath);
    const dirChanged = norm !== this.currentDir;
    this.currentDir = norm;
    saveLastDir(norm);
    this.renderBreadcrumbs();
    this.recentFiles = loadRecentFiles();
    this.renderRecents();

    if (options.clearSearch !== false && (dirChanged || this.searchQuery)) {
      this.searchQuery = '';
      this.searchInput.value = '';
      this.searchError = null;
      this.cancelSearch();
    }

    const gen = ++this.loadGen;
    this.readError = null;
    this.updateNotice();

    try {
      const entries = await this.hostFs.readdir(norm);
      if (gen !== this.loadGen) return;
      this.rawEntries = entries;
      this.readError = null;
    } catch (err) {
      if (gen !== this.loadGen) return;
      this.rawEntries = [];
      this.readError = `Cannot read "${norm}": ${formatFsError(err)}`;
    }

    this.rebuildRows();
    this.updateNotice();

    const targetScroll = options.scrollTop ?? 0;
    this.scroller.scrollTop = targetScroll;
    this.renderWindow();
    if (targetScroll > 0) {
      requestAnimationFrame(() => {
        if (gen !== this.loadGen || !this.visible) return;
        this.scroller.scrollTop = targetScroll;
        this.renderWindow();
      });
    }
  }

  async refresh(): Promise<void> {
    const scrollTop = this.scroller.scrollTop;
    await this.openDir(this.currentDir, { scrollTop, clearSearch: false });
  }

  private bindEvents(): void {
    this.searchInput.addEventListener('input', () => {
      this.handleSearchInput(this.searchInput.value);
    });

    this.sortBtn.addEventListener('click', () => {
      this.sortMode = this.sortMode === 'name' ? 'mtime' : 'name';
      saveSortMode(this.sortMode);
      this.updateControlLabels();
      this.rebuildRows();
      this.renderWindow();
    });

    this.hiddenBtn.addEventListener('click', () => {
      this.setShowHidden(!this.showHidden);
    });

    for (const [btn, kind] of [
      [this.newFileBtn, 'new-file'],
      [this.newFolderBtn, 'new-folder'],
    ] as const) {
      btn.addEventListener('click', () => {
        this.lastFocusedBeforeOverlay = btn;
        this.openDialog({ kind });
      });
    }
    this.settingsBtn.addEventListener('click', () => this.callbacks.onOpenSettings());

    this.scroller.addEventListener(
      'scroll',
      () => {
        this.cancelLongPress();
        this.scheduleRender();
        if (this.scrollSaveRaf === null) {
          this.scrollSaveRaf = requestAnimationFrame(() => {
            this.scrollSaveRaf = null;
            if (this.visible && !this.searchQuery.trim()) {
              this.callbacks.onScrollChange(this.currentDir, this.scroller.scrollTop);
            }
          });
        }
      },
      { passive: true },
    );

    this.menuBackdrop.addEventListener('click', (e) => {
      if (e.target === this.menuBackdrop) this.closeMenu();
    });
    this.menuCloseBtn.addEventListener('click', () => this.closeMenu());

    this.dialogBackdrop.addEventListener('click', (e) => {
      if (e.target === this.dialogBackdrop) this.closeDialog();
    });
    this.dialogCancelBtn.addEventListener('click', () => this.closeDialog());
    this.dialogForm.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.submitDialog();
    });

    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!this.dialogBackdrop.hidden) {
        e.preventDefault();
        this.closeDialog();
      } else if (!this.menuBackdrop.hidden) {
        e.preventDefault();
        this.closeMenu();
      }
    });

    window.addEventListener('resize', () => {
      if (this.visible) this.scheduleRender();
    });
  }

  private updateControlLabels(): void {
    const sortLabel = this.sortMode === 'name' ? 'Sort: Name' : 'Sort: Modified';
    this.sortBtn.setAttribute('aria-label', sortLabel);
    this.sortBtn.title = sortLabel;
    this.sortBtn.setAttribute('aria-pressed', this.sortMode === 'mtime' ? 'true' : 'false');
    const hiddenLabel = this.showHidden ? 'Hidden: On' : 'Hidden: Off';
    this.hiddenBtn.setAttribute('aria-label', hiddenLabel);
    this.hiddenBtn.title = hiddenLabel;
    this.hiddenBtn.setAttribute('aria-pressed', this.showHidden ? 'true' : 'false');
  }

  private renderBreadcrumbs(): void {
    this.breadcrumbsEl.replaceChildren();
    const segments = breadcrumbSegments(this.currentDir);
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      const btn = el('button', 'mb-crumb', seg.label);
      btn.type = 'button';
      if (i === segments.length - 1) {
        btn.setAttribute('aria-current', 'page');
        btn.dataset.current = 'true';
      }
      btn.addEventListener('click', () => {
        if (seg.path === this.currentDir && !this.searchQuery) return;
        this.callbacks.onNavigateDir(seg.path);
      });
      this.breadcrumbsEl.appendChild(btn);
      if (i < segments.length - 1 && seg.label !== '/') {
        const sep = el('span', 'mb-crumb-sep', '/');
        sep.setAttribute('aria-hidden', 'true');
        this.breadcrumbsEl.appendChild(sep);
      }
    }
    this.breadcrumbsEl.scrollLeft = this.breadcrumbsEl.scrollWidth;
  }

  private renderRecents(): void {
    const show = this.searchQuery.trim().length === 0 && this.recentFiles.length > 0;
    this.recentsEl.hidden = !show;
    if (!show) {
      this.recentsListEl.replaceChildren();
      return;
    }
    const items = this.recentFiles.slice(0, 5);
    this.recentsListEl.replaceChildren();
    for (const filePath of items) {
      const btn = el('button', 'mb-recent-btn');
      btn.type = 'button';
      btn.appendChild(el('span', 'mb-recent-name', baseName(filePath)));
      btn.appendChild(el('span', 'mb-recent-dir', parentDir(filePath)));
      btn.addEventListener('click', () => {
        this.callbacks.onOpenFile(filePath);
      });
      this.recentsListEl.appendChild(btn);
    }
  }

  private handleSearchInput(raw: string): void {
    this.searchQuery = raw;
    this.renderRecents();
    const trimmed = raw.trim();
    if (!trimmed) {
      this.cancelSearch();
      this.searchResults = [];
      this.searchTruncated = false;
      this.searchError = null;
      this.rebuildRows();
      this.updateNotice();
      this.renderWindow();
      return;
    }
    this.startSearch(trimmed);
  }

  private cancelSearch(): void {
    this.searchGen += 1;
    this.searching = false;
    if (this.searchHandle) {
      const handle = this.searchHandle;
      this.searchHandle = null;
      handle.cancel();
    }
  }

  private startSearch(query: string): void {
    this.cancelSearch();
    const needle = query.trim().toLowerCase();
    this.searchResults = [];
    this.searchTruncated = false;
    this.searchError = null;

    if (!this.rgAvailable) {
      this.rebuildRows();
      this.updateNotice();
      this.scroller.scrollTop = 0;
      this.renderWindow();
      return;
    }

    const gen = this.searchGen;
    this.searching = true;
    this.displayRows = [];
    this.updateNotice();
    this.scroller.scrollTop = 0;
    this.renderWindow();

    this.searchHandle = this.hostFs.searchFiles(
      this.currentDir,
      { hidden: this.showHidden },
      {
        onPath: (relPath) => {
          if (gen !== this.searchGen) return false;
          if (!relPath.toLowerCase().includes(needle)) return true;
          if (this.searchResults.length >= MAX_SEARCH_RESULTS) {
            this.searchTruncated = true;
            this.searching = false;
            this.searchHandle = null;
            this.displayRows = this.searchResults;
            this.updateNotice();
            this.scheduleRender();
            return false;
          }
          const fullPath = joinPath(this.currentDir, relPath);
          const slashIdx = relPath.lastIndexOf('/');
          const name = slashIdx >= 0 ? relPath.slice(slashIdx + 1) : relPath;
          const subtitle = slashIdx >= 0 ? relPath.slice(0, slashIdx) : '';
          this.searchResults.push({ kind: 'search', relPath, name, path: fullPath, subtitle });
          this.displayRows = this.searchResults;
          this.scheduleRender();
          return true;
        },
        onComplete: () => {
          if (gen !== this.searchGen) return;
          this.searchHandle = null;
          this.searching = false;
          this.displayRows = this.searchResults;
          this.updateNotice();
          this.renderWindow();
        },
        onRgUnavailable: () => {
          if (gen !== this.searchGen) return;
          this.searchHandle = null;
          this.searching = false;
          this.rgAvailable = false;
          this.rebuildRows();
          this.updateNotice();
          this.renderWindow();
        },
        onError: (err) => {
          if (gen !== this.searchGen) return;
          this.searchHandle = null;
          this.searching = false;
          this.searchError = `Search failed: ${err.message}`;
          this.updateNotice();
          this.renderWindow();
        },
      },
    );
  }

  private rebuildRows(): void {
    const query = this.searchQuery.trim();
    if (query) {
      if (!this.rgAvailable) {
        const filtered = filterEntriesByName(
          this.rawEntries,
          query,
          this.showHidden,
          this.sortMode,
        );
        this.displayRows = filtered.map((entry) => this.entryToRow(entry));
        return;
      }
      this.displayRows = this.searchResults;
      return;
    }
    const visible = filterVisibleEntries(this.rawEntries, this.showHidden, this.sortMode);
    this.displayRows = visible.map((entry) => this.entryToRow(entry));
  }

  private entryToRow(entry: HostFsDirEntry): DisplayRow {
    const fullPath = joinPath(this.currentDir, entry.name);
    const parts: string[] = [];
    if (isBrokenSymlink(entry)) {
      parts.push(entry.link_target ? `broken → ${entry.link_target}` : 'broken link');
    } else if (isSymlinkEntry(entry) && entry.link_target) {
      parts.push(`→ ${entry.link_target}`);
    }
    if (this.sortMode === 'mtime') {
      const formatted = formatMtimeShort(effectiveMtimeMs(entry));
      if (formatted) parts.push(formatted);
    }
    return { kind: 'entry', entry, path: fullPath, subtitle: parts.join(' · ') };
  }

  private updateNotice(): void {
    const messages: string[] = [];
    let isError = false;
    if (this.startupNotice) {
      messages.push(this.startupNotice);
    }
    if (this.readError) {
      messages.push(this.readError);
      isError = true;
    }
    if (this.searchError) {
      messages.push(this.searchError);
      isError = true;
    }
    if (this.searchQuery.trim() && !this.rgAvailable) {
      messages.push('ripgrep (rg) is not available on the host. Filtering this folder only.');
    }
    if (this.searchTruncated) {
      messages.push(`Showing first ${MAX_SEARCH_RESULTS} matches. Refine your search for more.`);
    }
    if (messages.length === 0) {
      this.noticeEl.hidden = true;
      this.noticeEl.textContent = '';
      this.noticeEl.dataset.error = 'false';
      return;
    }
    this.noticeEl.hidden = false;
    this.noticeEl.dataset.error = isError ? 'true' : 'false';
    this.noticeEl.textContent = messages.join(' ');
  }

  private scheduleRender(): void {
    if (this.renderRaf !== null) return;
    this.renderRaf = requestAnimationFrame(() => {
      this.renderRaf = null;
      this.renderWindow();
    });
  }

  private renderWindow(): void {
    const total = this.displayRows.length;
    this.listSpacer.style.height = `${total * ROW_HEIGHT}px`;

    if (total === 0) {
      this.listSpacer.replaceChildren();
      this.listEmptyEl.hidden = false;
      if (this.readError || this.searchError) {
        this.listEmptyEl.textContent = '';
        this.listEmptyEl.hidden = true;
      } else if (this.searching) {
        this.listEmptyEl.textContent = 'Searching…';
      } else if (this.searchQuery.trim()) {
        this.listEmptyEl.textContent = 'No matching files.';
      } else {
        this.listEmptyEl.textContent = 'This folder is empty.';
      }
      return;
    }
    this.listEmptyEl.hidden = true;

    const listOffset = this.listSpacer.offsetTop;
    const viewTop = Math.max(0, this.scroller.scrollTop - listOffset);
    const viewHeight = this.scroller.clientHeight || window.innerHeight || 844;
    const startIdx = Math.max(0, Math.floor(viewTop / ROW_HEIGHT) - OVERSCAN);
    const endIdx = Math.min(total, Math.ceil((viewTop + viewHeight) / ROW_HEIGHT) + OVERSCAN);

    const frag = document.createDocumentFragment();
    for (let i = startIdx; i < endIdx; i += 1) {
      const row = this.displayRows[i];
      const node = this.createRowElement(row, i, total);
      frag.appendChild(node);
    }
    this.listSpacer.replaceChildren(frag);
  }

  private createRowElement(row: DisplayRow, index: number, total: number): HTMLDivElement {
    const wrap = el('div', 'mb-row');
    wrap.setAttribute('role', 'listitem');
    wrap.setAttribute('aria-setsize', String(total));
    wrap.setAttribute('aria-posinset', String(index + 1));
    wrap.style.transform = `translateY(${index * ROW_HEIGHT}px)`;

    const mainBtn = el('button', 'mb-row-main');
    mainBtn.type = 'button';

    if (row.kind === 'entry') {
      const { entry } = row;
      const isDir = isDirectoryEntry(entry);
      const broken = isBrokenSymlink(entry);
      const hidden = isHiddenName(entry.name);
      if (hidden) wrap.dataset.hidden = 'true';
      if (broken) wrap.dataset.broken = 'true';

      const icon = el('span', 'mb-row-icon', broken ? '!' : isDir ? '/' : '•');
      icon.setAttribute('aria-hidden', 'true');
      if (isDir) icon.dataset.kind = 'dir';
      if (broken) icon.dataset.kind = 'broken';

      const textWrap = el('span', 'mb-row-text');
      textWrap.appendChild(el('span', 'mb-row-name', entry.name));
      if (row.subtitle) {
        textWrap.appendChild(el('span', 'mb-row-sub', row.subtitle));
      }

      mainBtn.append(icon, textWrap);
      mainBtn.addEventListener('click', () => {
        if (this.suppressNextClick) {
          this.suppressNextClick = false;
          return;
        }
        if (broken) {
          this.openMenu(entry, row.path, mainBtn);
          return;
        }
        if (isDir) {
          this.callbacks.onNavigateDir(row.path);
        } else {
          this.callbacks.onOpenFile(row.path);
        }
      });

      this.bindLongPress(mainBtn, entry, row.path);
      wrap.appendChild(mainBtn);

      const actionsBtn = el('button', 'mb-row-actions', '⋯');
      actionsBtn.type = 'button';
      actionsBtn.setAttribute('aria-label', `Actions for ${entry.name}`);
      actionsBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.openMenu(entry, row.path, actionsBtn);
      });
      wrap.appendChild(actionsBtn);
    } else {
      const icon = el('span', 'mb-row-icon', '•');
      icon.setAttribute('aria-hidden', 'true');
      const textWrap = el('span', 'mb-row-text');
      textWrap.appendChild(el('span', 'mb-row-name', row.name));
      if (row.subtitle) {
        textWrap.appendChild(el('span', 'mb-row-sub', row.subtitle));
      }
      mainBtn.append(icon, textWrap);
      mainBtn.addEventListener('click', () => {
        this.callbacks.onOpenFile(row.path);
      });
      wrap.appendChild(mainBtn);
    }

    return wrap;
  }

  private bindLongPress(target: HTMLElement, entry: HostFsDirEntry, entryPath: string): void {
    target.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      this.cancelLongPress();
      this.suppressNextClick = false;
      this.longPressStart = { x: e.clientX, y: e.clientY };
      this.longPressTimer = window.setTimeout(() => {
        this.longPressTimer = null;
        this.suppressNextClick = true;
        this.openMenu(entry, entryPath, target);
      }, LONG_PRESS_MS);
    });
    target.addEventListener('pointermove', (e) => {
      if (!this.longPressStart || this.longPressTimer === null) return;
      const dx = e.clientX - this.longPressStart.x;
      const dy = e.clientY - this.longPressStart.y;
      if (Math.hypot(dx, dy) > LONG_PRESS_MOVE_PX) {
        this.cancelLongPress();
      }
    });
    target.addEventListener('pointerup', () => this.cancelLongPress());
    target.addEventListener('pointercancel', () => this.cancelLongPress());
    target.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      this.cancelLongPress();
      this.openMenu(entry, entryPath, target);
    });
  }

  private cancelLongPress(): void {
    if (this.longPressTimer !== null) {
      window.clearTimeout(this.longPressTimer);
      this.longPressTimer = null;
    }
    this.longPressStart = null;
  }

  private openMenu(entry: HostFsDirEntry, entryPath: string, opener: HTMLElement): void {
    this.lastFocusedBeforeOverlay = opener;
    this.menuTarget = { entry, path: entryPath };
    this.menuTitleEl.textContent = entry.name;
    this.menuItemsEl.replaceChildren();

    const addItem = (label: string, onSelect: () => void, danger = false): HTMLButtonElement => {
      const btn = el('button', danger ? 'mb-menu-item danger' : 'mb-menu-item', label);
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.addEventListener('click', () => {
        const target = this.menuTarget;
        this.closeMenu(false);
        if (target) onSelect();
      });
      this.menuItemsEl.appendChild(btn);
      return btn;
    };

    const first = addItem('Rename', () => this.openDialog({ kind: 'rename', entry, path: entryPath }));
    addItem('Move', () => this.openDialog({ kind: 'move', entry, path: entryPath }));
    if (canDuplicateEntry(entry)) {
      addItem('Duplicate', () => this.openDialog({ kind: 'duplicate', entry, path: entryPath }));
    }
    addItem('Delete', () => this.openDialog({ kind: 'delete', entry, path: entryPath }), true);

    this.menuBackdrop.hidden = false;
    first.focus();
  }

  private closeMenu(restoreFocus = true): void {
    if (this.menuBackdrop.hidden) return;
    this.menuBackdrop.hidden = true;
    this.menuTarget = null;
    this.suppressNextClick = false;
    if (restoreFocus) {
      this.lastFocusedBeforeOverlay?.focus();
      this.lastFocusedBeforeOverlay = null;
    }
  }

  private openDialog(mode: DialogMode): void {
    this.activeDialog = mode;
    this.dialogErrorEl.hidden = true;
    this.dialogErrorEl.textContent = '';
    this.dialogConfirmBtn.disabled = false;
    this.dialogConfirmBtn.classList.remove('danger');

    if (mode.kind === 'new-file') {
      this.dialogTitleEl.textContent = 'New file';
      this.dialogDescEl.hidden = true;
      this.dialogLabelEl.hidden = false;
      this.dialogInputEl.hidden = false;
      this.dialogLabelEl.textContent = 'File name';
      this.dialogInputEl.value = '';
      this.dialogInputEl.placeholder = 'notes.md';
      this.dialogConfirmBtn.textContent = 'Create';
    } else if (mode.kind === 'new-folder') {
      this.dialogTitleEl.textContent = 'New folder';
      this.dialogDescEl.hidden = true;
      this.dialogLabelEl.hidden = false;
      this.dialogInputEl.hidden = false;
      this.dialogLabelEl.textContent = 'Folder name';
      this.dialogInputEl.value = '';
      this.dialogInputEl.placeholder = 'folder';
      this.dialogConfirmBtn.textContent = 'Create';
    } else if (mode.kind === 'rename') {
      this.dialogTitleEl.textContent = `Rename "${mode.entry.name}"`;
      this.dialogDescEl.hidden = true;
      this.dialogLabelEl.hidden = false;
      this.dialogInputEl.hidden = false;
      this.dialogLabelEl.textContent = 'New name';
      this.dialogInputEl.value = mode.entry.name;
      this.dialogInputEl.placeholder = '';
      this.dialogConfirmBtn.textContent = 'Rename';
    } else if (mode.kind === 'move') {
      this.dialogTitleEl.textContent = `Move "${mode.entry.name}"`;
      this.dialogDescEl.hidden = false;
      this.dialogDescEl.textContent = 'Enter the destination folder path.';
      this.dialogLabelEl.hidden = false;
      this.dialogInputEl.hidden = false;
      this.dialogLabelEl.textContent = 'Destination folder';
      this.dialogInputEl.value = parentDir(mode.path);
      this.dialogInputEl.placeholder = '/path/to/folder';
      this.dialogConfirmBtn.textContent = 'Move';
    } else if (mode.kind === 'duplicate') {
      this.dialogTitleEl.textContent = `Duplicate "${mode.entry.name}"`;
      this.dialogDescEl.hidden = true;
      this.dialogLabelEl.hidden = false;
      this.dialogInputEl.hidden = false;
      this.dialogLabelEl.textContent = 'Copy name';
      this.dialogInputEl.value = duplicateCandidateName(mode.entry.name);
      this.dialogInputEl.placeholder = '';
      this.dialogConfirmBtn.textContent = 'Duplicate';
    } else {
      const isDir = isRealDirectoryEntry(mode.entry);
      this.dialogTitleEl.textContent = isDir
        ? `Delete folder "${mode.entry.name}"?`
        : `Delete "${mode.entry.name}"?`;
      this.dialogDescEl.hidden = false;
      this.dialogDescEl.textContent = isDir
        ? 'Only empty folders can be deleted.'
        : 'This removes the entry from the host filesystem.';
      this.dialogLabelEl.hidden = true;
      this.dialogInputEl.hidden = true;
      this.dialogConfirmBtn.textContent = 'Delete';
      this.dialogConfirmBtn.classList.add('danger');
    }

    this.dialogBackdrop.hidden = false;
    if (!this.dialogInputEl.hidden) {
      this.dialogInputEl.focus();
      this.dialogInputEl.select();
    } else {
      this.dialogCancelBtn.focus();
    }
  }

  private closeDialog(): void {
    if (this.dialogBackdrop.hidden) return;
    this.dialogBackdrop.hidden = true;
    this.activeDialog = null;
    this.lastFocusedBeforeOverlay?.focus();
    this.lastFocusedBeforeOverlay = null;
  }

  private showDialogError(message: string): void {
    this.dialogErrorEl.hidden = false;
    this.dialogErrorEl.textContent = message;
    this.dialogConfirmBtn.disabled = false;
  }

  private async submitDialog(): Promise<void> {
    const mode = this.activeDialog;
    if (!mode) return;
    this.dialogConfirmBtn.disabled = true;
    this.dialogErrorEl.hidden = true;

    try {
      if (mode.kind === 'new-file') {
        const name = this.dialogInputEl.value.trim();
        const invalid = validateEntryName(name);
        if (invalid) return this.showDialogError(invalid);
        await this.hostFs.mknod(joinPath(this.currentDir, name), 0o100_644);
      } else if (mode.kind === 'new-folder') {
        const name = this.dialogInputEl.value.trim();
        const invalid = validateEntryName(name);
        if (invalid) return this.showDialogError(invalid);
        await this.hostFs.mkdir(joinPath(this.currentDir, name), 0o755);
      } else if (mode.kind === 'rename') {
        const name = this.dialogInputEl.value.trim();
        const invalid = validateEntryName(name);
        if (invalid) return this.showDialogError(invalid);
        const newPath = joinPath(parentDir(mode.path), name);
        if (newPath === mode.path) {
          return this.showDialogError('New name is the same as the current name.');
        }
        await this.hostFs.rename(mode.path, newPath, { noReplace: true });
        moveDraftsUnderPrefix(mode.path, newPath);
        this.recentFiles = renameRecentFiles(mode.path, newPath);
        this.callbacks.onEntryRenamed(mode.path, newPath);
      } else if (mode.kind === 'move') {
        const rawDest = this.dialogInputEl.value.trim();
        if (!rawDest) return this.showDialogError('Destination folder cannot be empty.');
        if (rawDest.includes('\0')) {
          return this.showDialogError('Destination folder cannot contain null characters.');
        }
        const destDir = rawDest.startsWith('/')
          ? normalizeAbsolutePath(rawDest)
          : normalizeAbsolutePath(joinPath(this.currentDir, rawDest));
        const newPath = joinPath(destDir, mode.entry.name);
        if (newPath === mode.path) {
          return this.showDialogError('Already in that folder.');
        }
        await this.hostFs.rename(mode.path, newPath, { noReplace: true });
        moveDraftsUnderPrefix(mode.path, newPath);
        this.recentFiles = renameRecentFiles(mode.path, newPath);
        this.callbacks.onEntryRenamed(mode.path, newPath);
      } else if (mode.kind === 'duplicate') {
        const name = this.dialogInputEl.value.trim();
        const invalid = validateEntryName(name);
        if (invalid) return this.showDialogError(invalid);
        const destPath = joinPath(parentDir(mode.path), name);
        await this.hostFs.duplicateFile(mode.path, destPath);
      } else {
        if (isRealDirectoryEntry(mode.entry)) {
          await this.hostFs.rmdir(mode.path);
        } else {
          await this.hostFs.unlink(mode.path);
        }
        this.recentFiles = removeRecentFilesUnder(mode.path);
        clearDraftsUnderPrefix(mode.path);
        this.callbacks.onEntryDeleted(mode.path);
      }

      // The dialog can be cancelled, and another one opened, during a slow request.
      if (this.activeDialog === mode) this.closeDialog();
      await this.refresh();
    } catch (err) {
      if (this.activeDialog !== mode) return;
      this.showDialogError(
        formatFsError(err, {
          action: mode.kind,
          name: 'entry' in mode ? mode.entry.name : undefined,
        }),
      );
    }
  }
}
