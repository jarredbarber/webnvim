import {
  ApiError,
  createSession,
  deleteSession,
  listSessions,
  updateSession,
  type SessionInfo,
} from '../net';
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

function createField(
  id: string,
  labelText: string,
  placeholder: string,
): { row: HTMLDivElement; input: HTMLInputElement } {
  const row = document.createElement('div');
  row.className = 'settings-field';

  const label = document.createElement('label');
  label.htmlFor = id;
  label.textContent = labelText;

  const input = document.createElement('input');
  input.id = id;
  input.name = id;
  input.type = 'text';
  input.placeholder = placeholder;

  row.append(label, input);
  return { row, input };
}

export function mountLandingView(root: HTMLElement): ViewHandle {
  let disposed = false;
  let editingId: string | null = null;
  let sessions: SessionInfo[] = [];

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

  const statusBanner = document.createElement('div');
  statusBanner.id = 'landing-status';
  statusBanner.className = 'settings-banner settings-banner-status';
  statusBanner.setAttribute('role', 'status');
  statusBanner.hidden = true;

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

  const titleField = createField('new-session-title', 'Title', 'Optional session name');
  const cwdField = createField(
    'new-session-cwd',
    'Working Directory',
    'Defaults to server base directory',
  );
  const fileField = createField(
    'new-session-file',
    'Initial File',
    'Optional file path relative to cwd',
  );
  formGrid.append(titleField.row, cwdField.row, fileField.row);

  const pinRow = document.createElement('label');
  pinRow.className = 'settings-toggle';
  pinRow.htmlFor = 'new-session-pinned';

  const pinText = document.createElement('span');
  pinText.className = 'settings-toggle-text';
  const pinTitle = document.createElement('span');
  pinTitle.className = 'settings-toggle-title';
  pinTitle.textContent = 'Pin session';
  const pinHint = document.createElement('span');
  pinHint.className = 'settings-toggle-hint';
  pinHint.textContent = 'Keep alive indefinitely across disconnects.';
  pinText.append(pinTitle, pinHint);

  const pinnedCheckbox = document.createElement('input');
  pinnedCheckbox.id = 'new-session-pinned';
  pinnedCheckbox.name = 'new-session-pinned';
  pinnedCheckbox.type = 'checkbox';
  pinRow.append(pinText, pinnedCheckbox);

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
  shell.append(header, errorBanner, statusBanner, createCard, listSection);
  container.append(shell);
  root.replaceChildren(container);

  const showError = (msg: string): void => {
    statusBanner.hidden = true;
    statusBanner.textContent = '';
    errorBanner.textContent = msg;
    errorBanner.hidden = false;
  };

  const clearError = (): void => {
    errorBanner.hidden = true;
    errorBanner.textContent = '';
  };

  const renderSessions = (): void => {
    if (disposed) return;

    const sorted = [...sessions].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return 0;
    });

    if (sorted.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'sessions-empty';
      empty.textContent = 'No active sessions. Create one above to launch Neovim.';
      sessionsListEl.replaceChildren(empty);
      return;
    }

    const cards: HTMLElement[] = sorted.map((session) => {
      const card = document.createElement('article');
      card.className = 'session-card';
      card.dataset.sessionId = session.id;

      const topRow = document.createElement('div');
      topRow.className = 'session-card-top';

      const titleEl = document.createElement('span');
      titleEl.className = 'session-title';
      titleEl.textContent = session.title;

      const badges = document.createElement('div');
      badges.className = 'session-badges';

      const statusBadge = document.createElement('span');
      statusBadge.className = `session-badge session-status ${
        session.active ? 'session-status-active' : 'session-status-idle'
      }`;
      statusBadge.textContent = session.active ? 'Active' : 'Idle';

      const pinBadge = document.createElement('span');
      pinBadge.className = `session-badge session-pin-badge ${
        session.pinned ? 'session-pin-pinned' : 'session-pin-ephemeral'
      }`;
      pinBadge.textContent = session.pinned ? 'Pinned' : 'Ephemeral';

      badges.append(statusBadge, pinBadge);

      if (session.dirty) {
        const dirtyBadge = document.createElement('span');
        dirtyBadge.className = 'session-badge session-dirty-badge';
        dirtyBadge.textContent = 'Unsaved changes (protected)';
        badges.append(dirtyBadge);
      }

      topRow.append(titleEl, badges);

      const metaRow = document.createElement('div');
      metaRow.className = 'session-card-meta';

      const cwdEl = document.createElement('span');
      cwdEl.className = 'session-cwd';
      cwdEl.textContent = session.cwd;

      const dimsEl = document.createElement('span');
      dimsEl.className = 'session-dims';
      dimsEl.textContent = `${session.cols}x${session.rows} · ${session.mode}`;

      const lastActiveEl = document.createElement('span');
      lastActiveEl.className = 'session-last-active';
      lastActiveEl.textContent = `Last active ${formatLastActive(session.last_active_at)}`;
      if (session.last_active_at > 0) {
        lastActiveEl.title = new Date(session.last_active_at).toISOString();
      }

      metaRow.append(cwdEl, dimsEl, lastActiveEl);
      card.append(topRow, metaRow);

      if (editingId === session.id) {
        const renameForm = document.createElement('form');
        renameForm.className = 'session-rename-form';

        const renameInput = document.createElement('input');
        renameInput.type = 'text';
        renameInput.className = 'session-rename-input';
        renameInput.value = session.title;
        renameInput.setAttribute('aria-label', 'New session title');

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
          renderSessions();
        });

        renameForm.addEventListener('submit', (event) => {
          event.preventDefault();
          const nextTitle = renameInput.value.trim();
          if (!nextTitle) {
            showError('Session title must not be empty.');
            return;
          }
          clearError();
          saveBtn.disabled = true;
          void updateSession(session.id, { title: nextTitle })
            .then(() => {
              editingId = null;
              return reloadSessions();
            })
            .catch((err: unknown) => {
              showError(err instanceof Error ? err.message : 'Failed to rename session.');
              saveBtn.disabled = false;
            });
        });

        renameForm.append(renameInput, saveBtn, cancelBtn);
        card.append(renameForm);
      }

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
      renameBtn.addEventListener('click', () => {
        editingId = editingId === session.id ? null : session.id;
        renderSessions();
      });

      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'btn-secondary session-pin-btn';
      pinBtn.textContent = session.pinned ? 'Unpin' : 'Pin';
      pinBtn.addEventListener('click', () => {
        clearError();
        pinBtn.disabled = true;
        void updateSession(session.id, { pinned: !session.pinned })
          .then(() => reloadSessions())
          .catch((err: unknown) => {
            showError(err instanceof Error ? err.message : 'Failed to update session.');
            pinBtn.disabled = false;
          });
      });

      const killBtn = document.createElement('button');
      killBtn.type = 'button';
      killBtn.className = 'btn-danger session-kill-btn';
      killBtn.textContent = 'Kill';
      killBtn.addEventListener('click', () => {
        clearError();
        killBtn.disabled = true;
        void deleteSession(session.id)
          .then(() => {
            if (editingId === session.id) editingId = null;
            return reloadSessions();
          })
          .catch((err: unknown) => {
            showError(err instanceof Error ? err.message : 'Failed to kill session.');
            killBtn.disabled = false;
          });
      });

      actionRow.append(openLink, renameBtn, pinBtn, killBtn);
      card.append(actionRow);
      return card;
    });

    sessionsListEl.replaceChildren(...cards);
  };

  const reloadSessions = async (): Promise<void> => {
    try {
      const next = await listSessions();
      if (disposed) return;
      sessions = next;
      renderSessions();
    } catch (err: unknown) {
      if (disposed) return;
      showError(err instanceof Error ? err.message : 'Failed to load sessions.');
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
    createBtn.disabled = true;

    const title = titleField.input.value.trim();
    const cwd = cwdField.input.value.trim();
    const file = fileField.input.value.trim();

    void createSession({
      title: title.length > 0 ? title : undefined,
      cwd: cwd.length > 0 ? cwd : undefined,
      file: file.length > 0 ? file : undefined,
      pinned: pinnedCheckbox.checked,
    })
      .then(() => {
        if (disposed) return;
        titleField.input.value = '';
        fileField.input.value = '';
        pinnedCheckbox.checked = false;
        return reloadSessions();
      })
      .catch((err: unknown) => {
        if (disposed) return;
        const msg =
          err instanceof ApiError || err instanceof Error
            ? err.message
            : 'Failed to create session.';
        showError(msg);
      })
      .finally(() => {
        if (!disposed) {
          createBtn.disabled = false;
        }
      });
  });

  refreshBtn.addEventListener('click', () => {
    clearError();
    void reloadSessions();
  });

  const onVisibilityChange = (): void => {
    if (document.visibilityState === 'visible' && editingId === null) {
      void reloadSessions();
    }
  };
  document.addEventListener('visibilitychange', onVisibilityChange);

  const pollTimer = setInterval(() => {
    if (editingId === null && document.visibilityState === 'visible') {
      void reloadSessions();
    }
  }, POLL_INTERVAL_MS);

  return {
    dispose: () => {
      disposed = true;
      clearInterval(pollTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    },
  };
}
