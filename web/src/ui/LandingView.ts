import {
  ApiError,
  createSession,
  deleteSession,
  listSessions,
  updateSession,
  type SessionInfo,
} from '../net';
import { createLabeledInputRow, createToggleRow } from './formControls';
import { type ViewHandle } from './router';
import { refreshServerSettings } from './settingsStore';

const POLL_INTERVAL_MS = 2_000;

function formatLastActive(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) {
    return 'just now';
  }
  const deltaSecs = Math.max(0, Math.floor((Date.now() - epochMs) / 1000));
  if (deltaSecs < 5) return 'just now';
  if (deltaSecs < 60) return `${deltaSecs}s ago`;
  const mins = Math.floor(deltaSecs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return new Date(epochMs).toLocaleDateString();
}

function setTextIfChanged(el: Element, nextText: string): void {
  if (el.textContent !== nextText) {
    el.textContent = nextText;
  }
}

function setClassIfChanged(el: Element, nextClass: string): void {
  if (el.className !== nextClass) {
    el.className = nextClass;
  }
}

interface RenameFormRefs {
  form: HTMLFormElement;
  input: HTMLInputElement;
  saveBtn: HTMLButtonElement;
  cancelBtn: HTMLButtonElement;
}

interface CardRefs {
  session: SessionInfo;
  card: HTMLElement;
  titleEl: HTMLSpanElement;
  badgesEl: HTMLDivElement;
  statusBadge: HTMLSpanElement;
  pinBadge: HTMLSpanElement;
  dirtyBadge: HTMLSpanElement | null;
  cwdEl: HTMLSpanElement;
  dimsEl: HTMLSpanElement;
  lastActiveEl: HTMLSpanElement;
  renameFormRefs: RenameFormRefs | null;
  actionRow: HTMLDivElement;
  renameBtn: HTMLButtonElement;
  pinBtn: HTMLButtonElement;
  killBtn: HTMLButtonElement;
}

export function mountLandingView(root: HTMLElement): ViewHandle {
  let disposed = false;
  let editingId: string | null = null;
  let loadSeq = 0;
  let activeMutations = 0;
  let sessions: SessionInfo[] = [];
  const cardRefsMap = new Map<string, CardRefs>();

  const container = document.createElement('div');
  container.className = 'landing-view';

  const shell = document.createElement('main');
  shell.className = 'landing-shell';

  const header = document.createElement('header');
  header.className = 'landing-header';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'landing-title-wrap';
  const heading = document.createElement('h1');
  heading.textContent = 'webnvim';
  const subtitle = document.createElement('p');
  subtitle.className = 'landing-subtitle';
  subtitle.textContent = 'Sessions & Workspaces';
  titleWrap.append(heading, subtitle);

  const nav = document.createElement('nav');
  nav.className = 'landing-nav';
  nav.setAttribute('aria-label', 'Primary navigation');

  const filesLink = document.createElement('a');
  filesLink.id = 'nav-files-link';
  filesLink.href = '/f/';
  filesLink.dataset.link = 'true';
  filesLink.className = 'btn-secondary nav-btn';
  filesLink.textContent = 'Files';

  const settingsLink = document.createElement('a');
  settingsLink.id = 'nav-settings-link';
  settingsLink.href = '/settings';
  settingsLink.dataset.link = 'true';
  settingsLink.className = 'btn-secondary nav-btn';
  settingsLink.textContent = 'Settings';

  nav.append(filesLink, settingsLink);
  header.append(titleWrap, nav);

  const errorBanner = document.createElement('div');
  errorBanner.id = 'landing-error';
  errorBanner.className = 'settings-banner settings-banner-error';
  errorBanner.setAttribute('role', 'alert');
  errorBanner.hidden = true;

  // Create session card
  const createCard = document.createElement('section');
  createCard.className = 'settings-card';
  const createHeading = document.createElement('h2');
  createHeading.textContent = 'New Session';

  const createForm = document.createElement('form');
  createForm.id = 'create-session-form';
  createForm.noValidate = true;

  const formGrid = document.createElement('div');
  formGrid.className = 'landing-form-grid';

  const titleField = createLabeledInputRow('new-session-title', 'Title', 'text', {
    placeholder: 'Optional session name',
  });
  const cwdField = createLabeledInputRow('new-session-cwd', 'Working Directory', 'text', {
    placeholder: 'Defaults to server base directory',
  });
  const fileField = createLabeledInputRow('new-session-file', 'Initial File', 'text', {
    placeholder: 'Optional file path relative to cwd',
  });
  formGrid.append(titleField.row, cwdField.row, fileField.row);

  const pinToggle = createToggleRow(
    'new-session-pinned',
    'Pin session',
    'Keep alive indefinitely across disconnects.',
  );
  const pinRow = pinToggle.row;
  const pinnedCheckbox = pinToggle.input;

  const createActions = document.createElement('div');
  createActions.className = 'settings-actions';
  const createBtn = document.createElement('button');
  createBtn.id = 'create-session-btn';
  createBtn.type = 'submit';
  createBtn.className = 'btn-primary';
  createBtn.textContent = 'New Session';
  createActions.append(createBtn);

  createForm.append(formGrid, pinRow, createActions);
  createCard.append(createHeading, createForm);

  // Sessions list section
  const listSection = document.createElement('section');
  listSection.className = 'settings-card';

  const listHeader = document.createElement('div');
  listHeader.className = 'settings-card-header';
  const listTitle = document.createElement('h2');
  listTitle.textContent = 'Active & Pinned Sessions';

  const refreshBtn = document.createElement('button');
  refreshBtn.id = 'refresh-sessions-btn';
  refreshBtn.type = 'button';
  refreshBtn.className = 'btn-secondary';
  refreshBtn.textContent = 'Refresh';
  listHeader.append(listTitle, refreshBtn);

  const sessionsListEl = document.createElement('div');
  sessionsListEl.id = 'sessions-list';
  sessionsListEl.className = 'sessions-list';

  listSection.append(listHeader, sessionsListEl);
  shell.append(header, errorBanner, createCard, listSection);
  container.append(shell);
  root.replaceChildren(container);

  const showError = (msg: string): void => {
    errorBanner.textContent = msg;
    errorBanner.hidden = false;
  };

  const clearError = (): void => {
    errorBanner.hidden = true;
    errorBanner.textContent = '';
  };

  const runMutation = (
    button: HTMLButtonElement,
    fallbackErrorMsg: string,
    action: () => Promise<void>,
  ): void => {
    loadSeq += 1;
    activeMutations += 1;
    button.disabled = true;
    void action()
      .catch((err: unknown) => {
        if (disposed) return;
        const msg =
          err instanceof ApiError || err instanceof Error ? err.message : fallbackErrorMsg;
        showError(msg);
      })
      .finally(() => {
        activeMutations = Math.max(0, activeMutations - 1);
        if (!disposed) {
          button.disabled = false;
        }
      });
  };

  const createRenameFormRefs = (refs: CardRefs): RenameFormRefs => {
    const form = document.createElement('form');
    form.className = 'session-rename-form';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'session-rename-input';
    input.value = refs.session.title;
    input.setAttribute('aria-label', 'New session title');

    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'btn-primary session-rename-save-btn';
    saveBtn.textContent = 'Save';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn-secondary session-rename-cancel-btn';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => {
      editingId = null;
      clearError();
      renderSessions();
    });

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const nextTitle = input.value.trim();
      if (!nextTitle) {
        showError('Session title must not be empty.');
        return;
      }
      clearError();
      const sessionId = refs.session.id;
      runMutation(saveBtn, 'Failed to rename session.', async () => {
        await updateSession(sessionId, { title: nextTitle });
        if (disposed) return;
        await reloadSessions({ clearEditingFor: sessionId });
      });
    });

    form.append(input, saveBtn, cancelBtn);
    return { form, input, saveBtn, cancelBtn };
  };

  const createCardRefs = (session: SessionInfo): CardRefs => {
    const card = document.createElement('article');
    card.className = 'session-card';
    card.dataset.sessionId = session.id;

    const topRow = document.createElement('div');
    topRow.className = 'session-card-top';

    const titleEl = document.createElement('span');
    titleEl.className = 'session-title';

    const badgesEl = document.createElement('div');
    badgesEl.className = 'session-badges';

    const statusBadge = document.createElement('span');
    const pinBadge = document.createElement('span');
    badgesEl.append(statusBadge, pinBadge);

    topRow.append(titleEl, badgesEl);

    const metaRow = document.createElement('div');
    metaRow.className = 'session-card-meta';

    const cwdEl = document.createElement('span');
    cwdEl.className = 'session-cwd';

    const dimsEl = document.createElement('span');
    dimsEl.className = 'session-dims';

    const lastActiveEl = document.createElement('span');
    lastActiveEl.className = 'session-last-active';

    metaRow.append(cwdEl, dimsEl, lastActiveEl);

    const actionRow = document.createElement('div');
    actionRow.className = 'session-actions';

    const openLink = document.createElement('a');
    openLink.href = `/s/${encodeURIComponent(session.id)}`;
    openLink.dataset.link = 'true';
    openLink.className = 'btn-primary session-open-btn';
    openLink.textContent = 'Open';

    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.className = 'btn-secondary session-rename-btn';
    renameBtn.textContent = 'Rename';

    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = 'btn-secondary session-pin-btn';

    const killBtn = document.createElement('button');
    killBtn.type = 'button';
    killBtn.className = 'btn-danger session-kill-btn';
    killBtn.textContent = 'Kill';

    actionRow.append(openLink, renameBtn, pinBtn, killBtn);
    card.append(topRow, metaRow, actionRow);

    const refs: CardRefs = {
      session,
      card,
      titleEl,
      badgesEl,
      statusBadge,
      pinBadge,
      dirtyBadge: null,
      cwdEl,
      dimsEl,
      lastActiveEl,
      renameFormRefs: null,
      actionRow,
      renameBtn,
      pinBtn,
      killBtn,
    };

    renameBtn.addEventListener('click', () => {
      const nextEditingId = editingId === refs.session.id ? null : refs.session.id;
      editingId = nextEditingId;
      if (nextEditingId === null) {
        clearError();
      }
      renderSessions();
    });

    pinBtn.addEventListener('click', () => {
      clearError();
      const sessionId = refs.session.id;
      const nextPinned = !refs.session.pinned;
      runMutation(pinBtn, 'Failed to update session.', async () => {
        await updateSession(sessionId, { pinned: nextPinned });
        if (disposed) return;
        await reloadSessions();
      });
    });

    killBtn.addEventListener('click', () => {
      clearError();
      const sessionId = refs.session.id;
      runMutation(killBtn, 'Failed to kill session.', async () => {
        await deleteSession(sessionId);
        if (disposed) return;
        await reloadSessions({ clearEditingFor: sessionId });
      });
    });

    return refs;
  };

  const updateCardRefs = (refs: CardRefs, session: SessionInfo): void => {
    refs.session = session;

    setTextIfChanged(refs.titleEl, session.title);

    setClassIfChanged(
      refs.statusBadge,
      `session-badge session-status ${
        session.active ? 'session-status-active' : 'session-status-idle'
      }`,
    );
    setTextIfChanged(refs.statusBadge, session.active ? 'Active' : 'Idle');

    setClassIfChanged(
      refs.pinBadge,
      `session-badge session-pin-badge ${
        session.pinned ? 'session-pin-pinned' : 'session-pin-ephemeral'
      }`,
    );
    setTextIfChanged(refs.pinBadge, session.pinned ? 'Pinned' : 'Ephemeral');
    setTextIfChanged(refs.pinBtn, session.pinned ? 'Unpin' : 'Pin');

    if (session.dirty) {
      if (!refs.dirtyBadge) {
        const dirtyBadge = document.createElement('span');
        dirtyBadge.className = 'session-badge session-dirty-badge';
        dirtyBadge.textContent = 'Unsaved changes (protected)';
        refs.badgesEl.append(dirtyBadge);
        refs.dirtyBadge = dirtyBadge;
      }
    } else if (refs.dirtyBadge) {
      refs.dirtyBadge.remove();
      refs.dirtyBadge = null;
    }

    setTextIfChanged(refs.cwdEl, session.cwd);
    setTextIfChanged(refs.dimsEl, `${session.cols}x${session.rows} · ${session.mode}`);
    setTextIfChanged(
      refs.lastActiveEl,
      `Last active ${formatLastActive(session.last_active_at)}`,
    );
    if (session.last_active_at > 0) {
      const iso = new Date(session.last_active_at).toISOString();
      if (refs.lastActiveEl.title !== iso) {
        refs.lastActiveEl.title = iso;
      }
    } else if (refs.lastActiveEl.hasAttribute('title')) {
      refs.lastActiveEl.removeAttribute('title');
    }

    const isEditing = editingId === session.id;
    if (isEditing && !refs.renameFormRefs) {
      const renameFormRefs = createRenameFormRefs(refs);
      refs.renameFormRefs = renameFormRefs;
      refs.card.insertBefore(renameFormRefs.form, refs.actionRow);
    } else if (!isEditing && refs.renameFormRefs) {
      refs.renameFormRefs.form.remove();
      refs.renameFormRefs = null;
    }
  };

  const renderSessions = (): void => {
    if (disposed) return;

    const sorted = [...sessions].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return 0;
    });

    if (sorted.length === 0) {
      editingId = null;
      cardRefsMap.clear();
      const first = sessionsListEl.firstElementChild;
      if (sessionsListEl.childElementCount === 1 && first?.classList.contains('sessions-empty')) {
        return;
      }
      const empty = document.createElement('p');
      empty.className = 'sessions-empty';
      empty.textContent = 'No active sessions. Create one above to launch Neovim.';
      sessionsListEl.replaceChildren(empty);
      return;
    }

    const nextIds = new Set(sorted.map((s) => s.id));
    if (editingId !== null && !nextIds.has(editingId)) {
      editingId = null;
    }
    for (const [id, refs] of cardRefsMap) {
      if (!nextIds.has(id)) {
        refs.card.remove();
        cardRefsMap.delete(id);
      }
    }
    for (const child of Array.from(sessionsListEl.children)) {
      if (
        !(child instanceof HTMLElement) ||
        !child.dataset.sessionId ||
        !nextIds.has(child.dataset.sessionId)
      ) {
        child.remove();
      }
    }

    let cursor = sessionsListEl.firstElementChild;
    for (const session of sorted) {
      let refs = cardRefsMap.get(session.id);
      if (!refs) {
        refs = createCardRefs(session);
        cardRefsMap.set(session.id, refs);
      }
      updateCardRefs(refs, session);
      if (cursor === refs.card) {
        cursor = cursor.nextElementSibling;
      } else {
        sessionsListEl.insertBefore(refs.card, cursor);
      }
    }
  };

  const reloadSessions = async (
    options: { background?: boolean; clearEditingFor?: string } = {},
  ): Promise<boolean> => {
    const { background = false, clearEditingFor } = options;
    if (background && (editingId !== null || activeMutations > 0)) {
      return false;
    }
    const seq = ++loadSeq;
    try {
      const next = await listSessions();
      if (disposed || seq !== loadSeq) return false;
      if (background && (editingId !== null || activeMutations > 0)) return false;
      if (clearEditingFor !== undefined && editingId === clearEditingFor) {
        editingId = null;
      }
      sessions = next;
      renderSessions();
      return true;
    } catch (err: unknown) {
      if (disposed || seq !== loadSeq) return false;
      showError(err instanceof Error ? err.message : 'Failed to load sessions.');
      return false;
    }
  };

  void refreshServerSettings()
    .then((serverSettings) => {
      if (disposed) return;
      cwdField.input.placeholder = serverSettings.default_base_dir;
    })
    .catch(() => {
      // Non-fatal: placeholder remains generic
    });

  void reloadSessions();

  createForm.addEventListener('submit', (event) => {
    event.preventDefault();
    clearError();

    const title = titleField.input.value.trim();
    const cwd = cwdField.input.value.trim();
    const file = fileField.input.value.trim();

    runMutation(createBtn, 'Failed to create session.', async () => {
      await createSession({
        title: title.length > 0 ? title : undefined,
        cwd: cwd.length > 0 ? cwd : undefined,
        file: file.length > 0 ? file : undefined,
        pinned: pinnedCheckbox.checked,
      });
      if (disposed) return;
      titleField.input.value = '';
      fileField.input.value = '';
      pinnedCheckbox.checked = false;
      await reloadSessions();
    });
  });

  refreshBtn.addEventListener('click', () => {
    clearError();
    void reloadSessions();
  });

  const onVisibilityChange = (): void => {
    if (document.visibilityState === 'visible') {
      void reloadSessions({ background: true });
    }
  };
  document.addEventListener('visibilitychange', onVisibilityChange);

  const pollTimer = setInterval(() => {
    if (document.visibilityState === 'visible') {
      void reloadSessions({ background: true });
    }
  }, POLL_INTERVAL_MS);

  return {
    dispose: () => {
      disposed = true;
      clearInterval(pollTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      cardRefsMap.clear();
    },
  };
}
