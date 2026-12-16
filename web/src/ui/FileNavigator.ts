import {
  ApiError,
  listFiles,
  listSessionBuffers,
  listSessions,
  searchFiles,
  type FileBreadcrumb,
  type FileEntry,
  type FileSearchHit,
  type SessionBufferInfo,
  type SessionInfo,
} from '../net';
import { createAlertBanner } from './formControls';

export type FileNavigatorTab = 'files' | 'buffers' | 'search';

const SWR_CACHE_TTL_MS = 2000;

export interface FileNavigatorOptions {
  mode: 'standalone' | 'drawer';
  initialPath?: string;
  initialTab?: FileNavigatorTab;
  targetSessionId?: string;
  onPathChange?: (nextPath: string, targetSessionId?: string) => void;
  onOpenNewSession: (relPath: string, root: string) => Promise<void>;
  onEditInSession: (relPath: string, root: string, sessionId: string) => Promise<void>;
  onSwitchBuffer: (bufnr: number, sessionId: string) => Promise<void>;
}

export interface FileNavigatorHandle {
  element: HTMLElement;
  setTab: (tab: FileNavigatorTab) => void;
  setPath: (path: string) => void;
  refresh: (force?: boolean) => void;
  dispose: () => void;
}

function getParentPath(relPath: string): string {
  const normalized = relPath.replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx === -1 ? '' : normalized.slice(0, idx);
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return target.matches('input, textarea, select, [contenteditable], [contenteditable="true"]');
}

function formatByteSize(bytes?: number): string {
  if (bytes === undefined) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderHighlightedPath(path: string, positions: readonly number[]): DocumentFragment {
  const frag = document.createDocumentFragment();
  if (positions.length === 0) {
    frag.append(document.createTextNode(path));
    return frag;
  }

  const posSet = new Set(positions);
  const chars = Array.from(path);
  let buffer = '';
  let inMark = false;

  const flush = (): void => {
    if (!buffer) return;
    if (inMark) {
      const mark = document.createElement('mark');
      mark.className = 'file-search-match';
      mark.textContent = buffer;
      frag.append(mark);
    } else {
      frag.append(document.createTextNode(buffer));
    }
    buffer = '';
  };

  for (let i = 0; i < chars.length; i += 1) {
    const isMatch = posSet.has(i);
    if (isMatch !== inMark) {
      flush();
      inMark = isMatch;
    }
    buffer += chars[i];
  }
  flush();
  return frag;
}

export function createFileNavigator(options: FileNavigatorOptions): FileNavigatorHandle {
  let disposed = false;
  let activeTab: FileNavigatorTab = options.initialTab ?? 'files';
  let currentPath = options.initialPath ?? '';
  let currentRoot = '';
  let targetSessionId = options.targetSessionId;
  let availableSessions: SessionInfo[] = [];

  let filesSeq = 0;
  let filesAbort: AbortController | null = null;
  let hasRenderedFiles = false;
  let lastFilesPath = '';
  let lastFilesFetchedAt = 0;

  let buffersSeq = 0;
  let buffersAbort: AbortController | null = null;
  let hasRenderedBuffers = false;
  let lastBuffersSessionId = '';
  let lastBuffersFetchedAt = 0;

  let searchSeq = 0;
  let searchAbort: AbortController | null = null;
  let hasRenderedSearch = false;
  let lastSearchQuery = '';
  let lastSearchFetchedAt = 0;
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  let busy = false;
  const selectedIndexByTab: Record<FileNavigatorTab, number> = {
    files: -1,
    buffers: -1,
    search: -1,
  };

  const container = document.createElement('div');
  container.className = 'file-navigator';
  container.dataset.mode = options.mode;

  // Compact header/toolbar bar integrating tabs, breadcrumbs, and session selector
  const headerBar = document.createElement('div');
  headerBar.className = 'file-header';

  // Tab bar
  const tabList = document.createElement('div');
  tabList.className = 'file-tabs';
  tabList.setAttribute('role', 'tablist');
  tabList.setAttribute('aria-label', 'File navigator views');

  const createTabBtn = (tab: FileNavigatorTab, label: string): HTMLButtonElement => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'file-tab-btn';
    btn.dataset.tab = tab;
    btn.setAttribute('role', 'tab');
    btn.textContent = label;
    btn.addEventListener('mousedown', (event) => event.preventDefault());
    btn.addEventListener('click', () => setTab(tab));
    return btn;
  };

  const filesTabBtn = createTabBtn('files', 'Files');
  const buffersTabBtn = createTabBtn('buffers', 'Buffers');
  const searchTabBtn = createTabBtn('search', 'Search');
  tabList.append(filesTabBtn, buffersTabBtn, searchTabBtn);

  const breadcrumbNav = document.createElement('nav');
  breadcrumbNav.className = 'file-breadcrumbs';
  breadcrumbNav.setAttribute('aria-label', 'Directory breadcrumbs');

  headerBar.append(tabList, breadcrumbNav);

  // Target session selector in standalone mode
  let sessionSelect: HTMLSelectElement | null = null;
  if (options.mode === 'standalone') {
    const sessionBar = document.createElement('div');
    sessionBar.className = 'file-session-bar';

    const sessionLabel = document.createElement('label');
    sessionLabel.htmlFor = 'file-target-session';
    sessionLabel.className = 'file-session-label';
    sessionLabel.textContent = 'session:';

    sessionSelect = document.createElement('select');
    sessionSelect.id = 'file-target-session';
    sessionSelect.className = 'file-session-select';
    sessionSelect.addEventListener('change', () => {
      targetSessionId = sessionSelect?.value || undefined;
      options.onPathChange?.(currentPath, targetSessionId);
      updateSecondaryButtons();
      if (activeTab === 'buffers') {
        void loadBuffers();
      }
    });

    sessionBar.append(sessionLabel, sessionSelect);
    headerBar.append(sessionBar);
  }

  const errorBanner = createAlertBanner({ extraClass: 'file-nav-error' });

  // Files panel
  const filesPanel = document.createElement('div');
  filesPanel.className = 'file-panel';
  filesPanel.dataset.panel = 'files';

  const filesListEl = document.createElement('div');
  filesListEl.className = 'file-entries-list';
  filesPanel.append(filesListEl);

  // Buffers panel
  const buffersPanel = document.createElement('div');
  buffersPanel.className = 'file-panel';
  buffersPanel.dataset.panel = 'buffers';

  const buffersToolbar = document.createElement('div');
  buffersToolbar.className = 'file-panel-toolbar';
  const buffersSummary = document.createElement('span');
  buffersSummary.className = 'file-panel-summary';
  const refreshBuffersBtn = document.createElement('button');
  refreshBuffersBtn.type = 'button';
  refreshBuffersBtn.className = 'btn-secondary file-refresh-btn';
  refreshBuffersBtn.textContent = 'Refresh';
  refreshBuffersBtn.addEventListener('click', () => {
    void loadBuffers(true);
  });
  buffersToolbar.append(buffersSummary, refreshBuffersBtn);

  const buffersListEl = document.createElement('div');
  buffersListEl.className = 'file-entries-list';
  buffersPanel.append(buffersToolbar, buffersListEl);

  // Search panel
  const searchPanel = document.createElement('div');
  searchPanel.className = 'file-panel';
  searchPanel.dataset.panel = 'search';

  const searchBar = document.createElement('div');
  searchBar.className = 'file-search-bar';
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.id = 'file-search-input';
  searchInput.className = 'file-search-input';
  searchInput.placeholder = 'Search workspace files (/)...';
  searchInput.setAttribute('aria-label', 'Search workspace files');
  searchBar.append(searchInput);

  const searchStatus = document.createElement('div');
  searchStatus.className = 'file-panel-summary file-search-status';

  const searchListEl = document.createElement('div');
  searchListEl.className = 'file-entries-list';
  searchPanel.append(searchBar, searchStatus, searchListEl);

  container.append(headerBar, errorBanner.element, filesPanel, buffersPanel, searchPanel);

  const showError = errorBanner.show;
  const clearError = errorBanner.clear;

  const runAction = async (fn: () => Promise<void>): Promise<void> => {
    if (busy || disposed) return;
    busy = true;
    clearError();
    try {
      await fn();
    } catch (err: unknown) {
      if (!disposed) {
        showError(
          err instanceof ApiError || err instanceof Error ? err.message : 'Operation failed.',
        );
      }
    } finally {
      busy = false;
    }
  };

  const updateSecondaryButtons = (): void => {
    if (options.mode !== 'standalone') return;
    const hasSession = Boolean(targetSessionId);
    for (const btn of container.querySelectorAll<HTMLButtonElement>('.file-row-edit-btn')) {
      btn.disabled = !hasSession;
    }
  };

  const syncSessionSelect = (): void => {
    if (!sessionSelect) return;
    sessionSelect.replaceChildren();

    if (availableSessions.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No active sessions';
      sessionSelect.append(opt);
      targetSessionId = undefined;
      updateSecondaryButtons();
      return;
    }

    const preferred =
      targetSessionId && availableSessions.some((s) => s.id === targetSessionId)
        ? targetSessionId
        : (availableSessions.find((s) => s.id === 'default')?.id ?? availableSessions[0].id);
    targetSessionId = preferred;

    for (const session of availableSessions) {
      const opt = document.createElement('option');
      opt.value = session.id;
      opt.textContent = `${session.title} (${session.id})`;
      sessionSelect.append(opt);
    }
    sessionSelect.value = preferred;
    updateSecondaryButtons();
  };

  const loadSessionsList = async (): Promise<void> => {
    if (options.mode !== 'standalone') return;
    try {
      const sessions = await listSessions();
      if (disposed) return;
      availableSessions = sessions;
      syncSessionSelect();
      if (activeTab === 'buffers') {
        void loadBuffers();
      }
    } catch {
      // Non-fatal in standalone browser
    }
  };

  const editInSession = (relPath: string, sid: string): void => {
    void runAction(async () => {
      await options.onEditInSession(relPath, currentRoot, sid);
      lastBuffersFetchedAt = 0;
    });
  };

  const switchBuffer = (bufnr: number, sid: string): void => {
    void runAction(async () => {
      await options.onSwitchBuffer(bufnr, sid);
      lastBuffersFetchedAt = 0;
    });
  };

  const createFileActionRow = (
    relPath: string,
    labelNode: Node,
    metaText: string,
  ): HTMLElement => {
    const row = document.createElement('div');
    row.className = 'file-row file-row-file';
    row.dataset.entryPath = relPath;
    row.dataset.entryKind = 'file';

    const mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = 'file-row-main';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'file-row-name';
    nameSpan.append(labelNode);

    const metaSpan = document.createElement('span');
    metaSpan.className = 'file-row-meta';
    metaSpan.textContent = metaText;

    mainBtn.append(nameSpan, metaSpan);

    const actions = document.createElement('div');
    actions.className = 'file-row-actions';

    if (options.mode === 'drawer') {
      mainBtn.setAttribute('aria-label', `Edit ${relPath}`);
      mainBtn.addEventListener('click', () => {
        editInSession(relPath, targetSessionId ?? 'default');
      });

      const newSessionBtn = document.createElement('button');
      newSessionBtn.type = 'button';
      newSessionBtn.className = 'btn-secondary file-row-secondary-btn file-row-new-btn';
      newSessionBtn.textContent = 'New';
      newSessionBtn.title = 'Open in new session';
      newSessionBtn.setAttribute('aria-label', `Open ${relPath} in new session`);
      newSessionBtn.addEventListener('click', () => {
        void runAction(() => options.onOpenNewSession(relPath, currentRoot));
      });
      actions.append(newSessionBtn);
    } else {
      mainBtn.setAttribute('aria-label', `Open ${relPath} in new session`);
      mainBtn.addEventListener('click', () => {
        void runAction(() => options.onOpenNewSession(relPath, currentRoot));
      });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn-secondary file-row-secondary-btn file-row-edit-btn';
      editBtn.textContent = 'Edit';
      editBtn.title = 'Edit in target session';
      editBtn.setAttribute('aria-label', `Edit ${relPath} in target session`);
      editBtn.disabled = !targetSessionId;
      editBtn.addEventListener('click', () => {
        if (!targetSessionId) return;
        editInSession(relPath, targetSessionId);
      });
      actions.append(editBtn);
    }

    row.append(mainBtn, actions);
    return row;
  };

  const getListElForTab = (tab: FileNavigatorTab): HTMLElement => {
    if (tab === 'buffers') return buffersListEl;
    if (tab === 'search') return searchListEl;
    return filesListEl;
  };

  const getSelectableRows = (tab: FileNavigatorTab = activeTab): HTMLElement[] => {
    return Array.from(getListElForTab(tab).querySelectorAll<HTMLElement>('.file-row'));
  };

  const applySelectionForTab = (
    tab: FileNavigatorTab,
    index: number,
    scrollIntoView = false,
  ): void => {
    const rows = getSelectableRows(tab);
    for (const row of rows) {
      row.classList.remove('is-selected');
    }
    if (rows.length === 0) {
      selectedIndexByTab[tab] = -1;
      return;
    }
    const clamped = Math.max(0, Math.min(index, rows.length - 1));
    selectedIndexByTab[tab] = clamped;
    const selectedRow = rows[clamped];
    selectedRow.classList.add('is-selected');
    if (scrollIntoView && tab === activeTab) {
      selectedRow.scrollIntoView({ block: 'nearest' });
    }
  };

  const applySelection = (index: number, scrollIntoView = false): void => {
    applySelectionForTab(activeTab, index, scrollIntoView);
  };

  const activateRow = (row: HTMLElement): void => {
    if (row.classList.contains('file-row-dir')) {
      const nextPath = row.dataset.entryPath;
      if (nextPath !== undefined) {
        setPath(nextPath);
      }
      return;
    }
    if (row.classList.contains('buffer-row')) {
      const bufnr = Number(row.dataset.bufnr);
      const sid = targetSessionId ?? 'default';
      if (Number.isFinite(bufnr)) {
        switchBuffer(bufnr, sid);
      }
      return;
    }
    if (row.classList.contains('file-row-file')) {
      const relPath = row.dataset.entryPath;
      if (!relPath) return;
      if (options.mode === 'drawer') {
        editInSession(relPath, targetSessionId ?? 'default');
      } else if (targetSessionId) {
        editInSession(relPath, targetSessionId);
      } else {
        void runAction(() => options.onOpenNewSession(relPath, currentRoot));
      }
    }
  };

  const renderBreadcrumbs = (breadcrumbs: readonly FileBreadcrumb[]): void => {
    breadcrumbNav.replaceChildren();
    breadcrumbs.forEach((crumb, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.className = 'file-breadcrumb-sep';
        sep.setAttribute('aria-hidden', 'true');
        sep.textContent = '/';
        breadcrumbNav.append(sep);
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'file-breadcrumb-btn';
      btn.dataset.breadcrumbPath = crumb.path;
      btn.textContent = crumb.name;
      if (idx === breadcrumbs.length - 1) {
        btn.setAttribute('aria-current', 'page');
      }
      btn.addEventListener('click', () => {
        setPath(crumb.path);
      });
      breadcrumbNav.append(btn);
    });
  };

  const renderFileEntries = (entries: readonly FileEntry[]): void => {
    filesListEl.replaceChildren();
    if (entries.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'sessions-empty file-empty';
      empty.textContent = 'Directory is empty.';
      filesListEl.append(empty);
      applySelectionForTab('files', -1);
      return;
    }

    for (const entry of entries) {
      if (entry.is_dir) {
        const dirBtn = document.createElement('button');
        dirBtn.type = 'button';
        dirBtn.className = 'file-row file-row-dir';
        dirBtn.dataset.entryPath = entry.path;
        dirBtn.dataset.entryKind = 'directory';

        const icon = document.createElement('span');
        icon.className = 'file-dir-badge';
        icon.textContent = 'DIR';

        const name = document.createElement('span');
        name.className = 'file-row-name';
        name.textContent = `${entry.name}/`;

        dirBtn.append(icon, name);
        dirBtn.addEventListener('click', () => {
          setPath(entry.path);
        });
        filesListEl.append(dirBtn);
      } else {
        filesListEl.append(
          createFileActionRow(
            entry.path,
            document.createTextNode(entry.name),
            formatByteSize(entry.size),
          ),
        );
      }
    }
    applySelectionForTab('files', 0);
  };

  const loadFiles = async (force = false): Promise<void> => {
    const canKeepExisting = hasRenderedFiles && lastFilesPath === currentPath;
    if (!force && canKeepExisting && Date.now() - lastFilesFetchedAt < SWR_CACHE_TTL_MS) {
      applySelectionForTab('files', selectedIndexByTab.files);
      return;
    }
    const seq = ++filesSeq;
    filesAbort?.abort();
    const controller = new AbortController();
    filesAbort = controller;

    if (!canKeepExisting) {
      hasRenderedFiles = false;
      lastFilesPath = '';
      lastFilesFetchedAt = 0;
      filesListEl.replaceChildren();
      applySelectionForTab('files', -1);
      const loading = document.createElement('p');
      loading.className = 'sessions-empty';
      loading.textContent = 'Loading files...';
      filesListEl.append(loading);
    }

    try {
      const res = await listFiles(currentPath, controller.signal);
      if (disposed || seq !== filesSeq) return;
      clearError();
      currentRoot = res.root;
      currentPath = res.path;
      renderBreadcrumbs(res.breadcrumbs);
      renderFileEntries(res.entries);
      hasRenderedFiles = true;
      lastFilesPath = res.path;
      lastFilesFetchedAt = Date.now();
    } catch (err: unknown) {
      if (disposed || seq !== filesSeq) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (!canKeepExisting) {
        filesListEl.replaceChildren();
      }
      showError(err instanceof Error ? err.message : 'Failed to list directory.');
    }
  };

  const renderBuffers = (buffers: readonly SessionBufferInfo[], sid: string): void => {
    buffersListEl.replaceChildren();
    buffersSummary.textContent = `Session: ${sid} (${buffers.length} buffer${buffers.length === 1 ? '' : 's'})`;
    if (buffers.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'sessions-empty file-empty';
      empty.textContent = 'No open buffers.';
      buffersListEl.append(empty);
      applySelectionForTab('buffers', -1);
      return;
    }

    for (const buf of buffers) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'file-row buffer-row';
      btn.dataset.bufnr = String(buf.bufnr);

      const main = document.createElement('span');
      main.className = 'file-row-name';
      main.textContent = buf.display_path;

      const badges = document.createElement('span');
      badges.className = 'buffer-badges';

      const idBadge = document.createElement('span');
      idBadge.className = 'session-badge';
      idBadge.textContent = `#${buf.bufnr}`;
      badges.append(idBadge);

      if (buf.current) {
        const curBadge = document.createElement('span');
        curBadge.className = 'session-badge session-status-active';
        curBadge.textContent = 'Current';
        badges.append(curBadge);
      }
      if (buf.modified) {
        const modBadge = document.createElement('span');
        modBadge.className = 'session-badge session-dirty-badge';
        modBadge.textContent = 'Modified';
        badges.append(modBadge);
      }

      btn.append(main, badges);
      btn.addEventListener('click', () => {
        switchBuffer(buf.bufnr, sid);
      });
      buffersListEl.append(btn);
    }
    applySelectionForTab('buffers', 0);
  };

  const loadBuffers = async (force = false): Promise<void> => {
    const sid = targetSessionId;
    if (!sid) {
      hasRenderedBuffers = false;
      lastBuffersSessionId = '';
      lastBuffersFetchedAt = 0;
      buffersSummary.textContent = 'No target session selected.';
      buffersListEl.replaceChildren();
      applySelectionForTab('buffers', -1);
      return;
    }
    const canKeepExisting = hasRenderedBuffers && lastBuffersSessionId === sid;
    if (!force && canKeepExisting && Date.now() - lastBuffersFetchedAt < SWR_CACHE_TTL_MS) {
      applySelectionForTab('buffers', selectedIndexByTab.buffers);
      return;
    }
    const seq = ++buffersSeq;
    buffersAbort?.abort();
    const controller = new AbortController();
    buffersAbort = controller;

    if (!canKeepExisting) {
      hasRenderedBuffers = false;
      lastBuffersSessionId = '';
      lastBuffersFetchedAt = 0;
      buffersSummary.textContent = `Loading buffers for ${sid}...`;
      buffersListEl.replaceChildren();
      applySelectionForTab('buffers', -1);
    }
    try {
      const res = await listSessionBuffers(sid, controller.signal);
      if (disposed || seq !== buffersSeq) return;
      clearError();
      renderBuffers(res.buffers, res.session_id);
      hasRenderedBuffers = true;
      lastBuffersSessionId = res.session_id;
      lastBuffersFetchedAt = Date.now();
    } catch (err: unknown) {
      if (disposed || seq !== buffersSeq) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (!canKeepExisting) {
        buffersListEl.replaceChildren();
      }
      showError(err instanceof Error ? err.message : 'Failed to load buffers.');
    }
  };

  const renderSearchHits = (hits: readonly FileSearchHit[], query: string, truncated: boolean): void => {
    searchListEl.replaceChildren();
    searchPanel.dataset.searchState = 'ready';
    searchPanel.dataset.searchQuery = query;
    searchStatus.textContent =
      hits.length === 0
        ? `No files matching "${query}".`
        : `${hits.length} match${hits.length === 1 ? '' : 'es'}${truncated ? ' (truncated)' : ''}`;

    for (const hit of hits) {
      searchListEl.append(
        createFileActionRow(
          hit.path,
          renderHighlightedPath(hit.path, hit.positions),
          formatByteSize(hit.size),
        ),
      );
    }
    applySelectionForTab('search', 0);
  };

  const runSearch = async (query: string, force = false): Promise<void> => {
    const canKeepExisting =
      hasRenderedSearch &&
      lastSearchQuery === query &&
      searchPanel.dataset.searchState === 'ready';
    if (!force && canKeepExisting && Date.now() - lastSearchFetchedAt < SWR_CACHE_TTL_MS) {
      applySelectionForTab('search', selectedIndexByTab.search);
      return;
    }
    const seq = ++searchSeq;
    searchAbort?.abort();
    const controller = new AbortController();
    searchAbort = controller;
    if (!canKeepExisting) {
      hasRenderedSearch = false;
      lastSearchQuery = '';
      lastSearchFetchedAt = 0;
      searchPanel.dataset.searchState = 'loading';
    }

    try {
      const res = await searchFiles(query, 100, controller.signal);
      if (disposed || seq !== searchSeq) return;
      clearError();
      currentRoot = res.root;
      renderSearchHits(res.hits, res.query, res.truncated);
      hasRenderedSearch = true;
      lastSearchQuery = res.query;
      lastSearchFetchedAt = Date.now();
    } catch (err: unknown) {
      if (disposed || seq !== searchSeq) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      searchPanel.dataset.searchState = 'error';
      if (!canKeepExisting) {
        searchListEl.replaceChildren();
      }
      showError(err instanceof Error ? err.message : 'Failed to search files.');
    }
  };

  searchInput.addEventListener('input', () => {
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
    }
    searchSeq += 1;
    searchAbort?.abort();
    searchAbort = null;
    hasRenderedSearch = false;
    lastSearchFetchedAt = 0;
    searchPanel.dataset.searchState = 'pending';
    delete searchPanel.dataset.searchQuery;
    searchStatus.textContent = 'Searching...';
    searchListEl.replaceChildren();
    applySelectionForTab('search', -1);
    const q = searchInput.value;
    searchTimer = setTimeout(() => {
      searchTimer = null;
      void runSearch(q, true);
    }, 90);
  });

  const syncTabVisibility = (): void => {
    const buttons: Array<[FileNavigatorTab, HTMLButtonElement, HTMLElement]> = [
      ['files', filesTabBtn, filesPanel],
      ['buffers', buffersTabBtn, buffersPanel],
      ['search', searchTabBtn, searchPanel],
    ];
    for (const [tab, btn, panel] of buttons) {
      const selected = tab === activeTab;
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      btn.classList.toggle('is-active', selected);
      panel.hidden = !selected;
    }
    breadcrumbNav.hidden = activeTab !== 'files';
  };

  const setTab = (tab: FileNavigatorTab): void => {
    activeTab = tab;
    clearError();
    syncTabVisibility();
    if (tab === 'files') {
      void loadFiles();
    } else if (tab === 'buffers') {
      void loadBuffers();
    } else if (tab === 'search') {
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      void runSearch(searchInput.value);
      queueMicrotask(() => {
        if (!disposed && activeTab === 'search') {
          searchInput.focus();
        }
      });
    }
  };

  const setPath = (path: string): void => {
    currentPath = path;
    options.onPathChange?.(path, targetSessionId);
    if (activeTab !== 'files') {
      setTab('files');
    } else {
      void loadFiles();
    }
  };

  const refresh = (force = false): void => {
    if (options.mode === 'standalone') {
      void loadSessionsList();
    }
    if (activeTab === 'files') {
      void loadFiles(force);
    } else if (activeTab === 'buffers') {
      void loadBuffers(force);
    } else {
      void runSearch(searchInput.value, force);
    }
  };

  const clearSearchQuery = (): void => {
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    searchInput.value = '';
    searchSeq += 1;
    searchAbort?.abort();
    searchAbort = null;
    hasRenderedSearch = false;
    lastSearchFetchedAt = 0;
    void runSearch('', true);
  };

  const onFocusIn = (event: FocusEvent): void => {
    if (!(event.target instanceof HTMLElement)) return;
    const row = event.target.closest<HTMLElement>('.file-row');
    if (!row) return;
    const rows = getSelectableRows();
    const idx = rows.indexOf(row);
    if (idx !== -1 && idx !== selectedIndexByTab[activeTab]) {
      applySelection(idx);
    }
  };

  const activateSelectedRow = (): void => {
    const row = getSelectableRows()[selectedIndexByTab[activeTab]];
    if (row) {
      activateRow(row);
    }
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (disposed || !container.isConnected || container.closest('[hidden]') !== null) return;
    if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }

    const target = event.target;
    if (target === searchInput) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (searchInput.value.length > 0) {
          clearSearchQuery();
        } else {
          searchInput.blur();
          container.closest<HTMLElement>('[role="dialog"]')?.focus();
        }
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Enter') {
        return;
      }
    } else if (isEditableElement(target)) {
      return;
    }

    switch (event.key) {
      case 'j':
      case 'ArrowDown':
      case 'k':
      case 'ArrowUp': {
        event.preventDefault();
        if (
          target instanceof HTMLElement &&
          target.closest('.file-tab-btn, .file-breadcrumb-btn')
        ) {
          target.blur();
        }
        const delta = event.key === 'j' || event.key === 'ArrowDown' ? 1 : -1;
        applySelection(selectedIndexByTab[activeTab] + delta, true);
        break;
      }
      case 'Enter':
      case 'l': {
        if (event.key === 'Enter' && target instanceof HTMLElement && target !== searchInput) {
          const isInteractiveNonRow =
            Boolean(target.closest('a, select, input, textarea')) ||
            (Boolean(target.closest('button')) &&
              !target.closest('.file-row-main, .file-row-dir, .buffer-row'));
          if (isInteractiveNonRow) {
            return;
          }
        }
        if (getSelectableRows()[selectedIndexByTab[activeTab]]) {
          event.preventDefault();
          activateSelectedRow();
        }
        break;
      }
      case '-':
      case 'Backspace':
      case 'h': {
        if (activeTab === 'files' && currentPath !== '') {
          event.preventDefault();
          setPath(getParentPath(currentPath));
        }
        break;
      }
      case '/': {
        event.preventDefault();
        if (activeTab !== 'search') {
          setTab('search');
        } else {
          searchInput.focus();
        }
        break;
      }
      case 'Escape': {
        if (options.mode === 'standalone' && activeTab === 'search' && searchInput.value.length > 0) {
          event.preventDefault();
          clearSearchQuery();
        }
        break;
      }
      default:
        break;
    }
  };

  const onDocumentKeyDown = (event: KeyboardEvent): void => {
    if (event.target instanceof Node && container.contains(event.target)) {
      return;
    }
    onKeyDown(event);
  };

  container.addEventListener('focusin', onFocusIn);
  container.addEventListener('keydown', onKeyDown);
  document.addEventListener('keydown', onDocumentKeyDown);

  syncTabVisibility();
  void loadSessionsList();
  setTab(activeTab);

  return {
    element: container,
    setTab,
    setPath,
    refresh,
    dispose: () => {
      disposed = true;
      container.removeEventListener('focusin', onFocusIn);
      container.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('keydown', onDocumentKeyDown);
      filesAbort?.abort();
      buffersAbort?.abort();
      searchAbort?.abort();
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
    },
  };
}
