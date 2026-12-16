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
  refresh: () => void;
  dispose: () => void;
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
  let buffersSeq = 0;
  let buffersAbort: AbortController | null = null;
  let searchSeq = 0;
  let searchAbort: AbortController | null = null;
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  let busy = false;

  const container = document.createElement('div');
  container.className = 'file-navigator';
  container.dataset.mode = options.mode;

  // Target session selector in standalone mode
  let sessionSelect: HTMLSelectElement | null = null;
  if (options.mode === 'standalone') {
    const sessionBar = document.createElement('div');
    sessionBar.className = 'file-session-bar';

    const sessionLabel = document.createElement('label');
    sessionLabel.htmlFor = 'file-target-session';
    sessionLabel.className = 'file-session-label';
    sessionLabel.textContent = 'Target session';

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
    container.append(sessionBar);
  }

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
    btn.addEventListener('click', () => setTab(tab));
    return btn;
  };

  const filesTabBtn = createTabBtn('files', 'Files');
  const buffersTabBtn = createTabBtn('buffers', 'Buffers');
  const searchTabBtn = createTabBtn('search', 'Fuzzy Find');
  tabList.append(filesTabBtn, buffersTabBtn, searchTabBtn);

  const errorBanner = createAlertBanner({ extraClass: 'file-nav-error' });

  // Files panel
  const filesPanel = document.createElement('div');
  filesPanel.className = 'file-panel';
  filesPanel.dataset.panel = 'files';

  const breadcrumbNav = document.createElement('nav');
  breadcrumbNav.className = 'file-breadcrumbs';
  breadcrumbNav.setAttribute('aria-label', 'Directory breadcrumbs');

  const filesListEl = document.createElement('div');
  filesListEl.className = 'file-entries-list';
  filesPanel.append(breadcrumbNav, filesListEl);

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
    void loadBuffers();
  });
  buffersToolbar.append(buffersSummary, refreshBuffersBtn);

  const buffersListEl = document.createElement('div');
  buffersListEl.className = 'file-entries-list';
  buffersPanel.append(buffersToolbar, buffersListEl);

  // Fuzzy Find panel
  const searchPanel = document.createElement('div');
  searchPanel.className = 'file-panel';
  searchPanel.dataset.panel = 'search';

  const searchBar = document.createElement('div');
  searchBar.className = 'file-search-bar';
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.id = 'file-search-input';
  searchInput.className = 'file-search-input';
  searchInput.placeholder = 'Fuzzy find files...';
  searchInput.setAttribute('aria-label', 'Fuzzy find files');
  searchBar.append(searchInput);

  const searchStatus = document.createElement('div');
  searchStatus.className = 'file-panel-summary';

  const searchListEl = document.createElement('div');
  searchListEl.className = 'file-entries-list';
  searchPanel.append(searchBar, searchStatus, searchListEl);

  container.append(tabList, errorBanner.element, filesPanel, buffersPanel, searchPanel);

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
        const sid = targetSessionId ?? 'default';
        void runAction(() => options.onEditInSession(relPath, currentRoot, sid));
      });

      const newSessionBtn = document.createElement('button');
      newSessionBtn.type = 'button';
      newSessionBtn.className = 'btn-secondary file-row-secondary-btn file-row-new-btn';
      newSessionBtn.textContent = 'New Session';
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
      editBtn.textContent = 'Edit in Session';
      editBtn.disabled = !targetSessionId;
      editBtn.addEventListener('click', () => {
        if (!targetSessionId) return;
        const sid = targetSessionId;
        void runAction(() => options.onEditInSession(relPath, currentRoot, sid));
      });
      actions.append(editBtn);
    }

    row.append(mainBtn, actions);
    return row;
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
      empty.className = 'sessions-empty';
      empty.textContent = 'Directory is empty.';
      filesListEl.append(empty);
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
  };

  const loadFiles = async (): Promise<void> => {
    const seq = ++filesSeq;
    filesAbort?.abort();
    const controller = new AbortController();
    filesAbort = controller;

    filesListEl.replaceChildren();
    const loading = document.createElement('p');
    loading.className = 'sessions-empty';
    loading.textContent = 'Loading files...';
    filesListEl.append(loading);

    try {
      const res = await listFiles(currentPath, controller.signal);
      if (disposed || seq !== filesSeq) return;
      clearError();
      currentRoot = res.root;
      currentPath = res.path;
      renderBreadcrumbs(res.breadcrumbs);
      renderFileEntries(res.entries);
    } catch (err: unknown) {
      if (disposed || seq !== filesSeq) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      filesListEl.replaceChildren();
      showError(err instanceof Error ? err.message : 'Failed to list directory.');
    }
  };

  const renderBuffers = (buffers: readonly SessionBufferInfo[], sid: string): void => {
    buffersListEl.replaceChildren();
    buffersSummary.textContent = `Session: ${sid} (${buffers.length} buffer${buffers.length === 1 ? '' : 's'})`;
    if (buffers.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'sessions-empty';
      empty.textContent = 'No open buffers.';
      buffersListEl.append(empty);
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
        void runAction(() => options.onSwitchBuffer(buf.bufnr, sid));
      });
      buffersListEl.append(btn);
    }
  };

  const loadBuffers = async (): Promise<void> => {
    const sid = targetSessionId;
    if (!sid) {
      buffersSummary.textContent = 'No target session selected.';
      buffersListEl.replaceChildren();
      return;
    }
    const seq = ++buffersSeq;
    buffersAbort?.abort();
    const controller = new AbortController();
    buffersAbort = controller;

    buffersSummary.textContent = `Loading buffers for ${sid}...`;
    try {
      const res = await listSessionBuffers(sid, controller.signal);
      if (disposed || seq !== buffersSeq) return;
      clearError();
      renderBuffers(res.buffers, res.session_id);
    } catch (err: unknown) {
      if (disposed || seq !== buffersSeq) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      buffersListEl.replaceChildren();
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
  };

  const runSearch = async (query: string): Promise<void> => {
    const seq = ++searchSeq;
    searchAbort?.abort();
    const controller = new AbortController();
    searchAbort = controller;
    searchPanel.dataset.searchState = 'loading';

    try {
      const res = await searchFiles(query, 100, controller.signal);
      if (disposed || seq !== searchSeq) return;
      clearError();
      currentRoot = res.root;
      renderSearchHits(res.hits, res.query, res.truncated);
    } catch (err: unknown) {
      if (disposed || seq !== searchSeq) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      searchPanel.dataset.searchState = 'error';
      searchListEl.replaceChildren();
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
    searchPanel.dataset.searchState = 'pending';
    delete searchPanel.dataset.searchQuery;
    searchStatus.textContent = 'Searching...';
    searchListEl.replaceChildren();
    const q = searchInput.value;
    searchTimer = setTimeout(() => {
      searchTimer = null;
      void runSearch(q);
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

  const refresh = (): void => {
    if (options.mode === 'standalone') {
      void loadSessionsList();
    }
    if (activeTab === 'files') {
      void loadFiles();
    } else if (activeTab === 'buffers') {
      void loadBuffers();
    } else {
      void runSearch(searchInput.value);
    }
  };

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
