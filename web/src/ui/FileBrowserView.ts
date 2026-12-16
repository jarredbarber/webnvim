import { createSession, openInSession } from '../net';
import { createFileNavigator } from './FileNavigator';
import { buildFilesRoute, type ViewHandle } from './router';

export interface FileBrowserViewOptions {
  initialPath: string;
  targetSessionId?: string;
  navigate: (path: string) => void;
}

export function mountFileBrowserView(
  root: HTMLElement,
  options: FileBrowserViewOptions,
): ViewHandle {
  const container = document.createElement('div');
  container.className = 'files-view';

  const shell = document.createElement('main');
  shell.className = 'files-shell';

  const header = document.createElement('header');
  header.className = 'landing-header';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'landing-title-wrap';
  const heading = document.createElement('h1');
  heading.textContent = 'Files';
  const subtitle = document.createElement('p');
  subtitle.className = 'landing-subtitle';
  subtitle.textContent = 'Workspace Browser & Fuzzy Find';
  titleWrap.append(heading, subtitle);

  const nav = document.createElement('nav');
  nav.className = 'landing-nav';
  nav.setAttribute('aria-label', 'File browser navigation');

  if (options.targetSessionId) {
    const backEditorLink = document.createElement('a');
    backEditorLink.id = 'nav-back-editor-link';
    backEditorLink.href = `/s/${encodeURIComponent(options.targetSessionId)}`;
    backEditorLink.dataset.link = 'true';
    backEditorLink.className = 'btn-secondary nav-btn';
    backEditorLink.textContent = 'Back to Editor';
    nav.append(backEditorLink);
  }

  const sessionsLink = document.createElement('a');
  sessionsLink.id = 'nav-sessions-link';
  sessionsLink.href = '/';
  sessionsLink.dataset.link = 'true';
  sessionsLink.className = 'btn-secondary nav-btn';
  sessionsLink.textContent = 'Sessions';

  const settingsLink = document.createElement('a');
  settingsLink.id = 'nav-settings-link';
  settingsLink.href = '/settings';
  settingsLink.dataset.link = 'true';
  settingsLink.className = 'btn-secondary nav-btn';
  settingsLink.textContent = 'Settings';

  nav.append(sessionsLink, settingsLink);
  header.append(titleWrap, nav);

  const card = document.createElement('section');
  card.className = 'settings-card';

  const navigator = createFileNavigator({
    mode: 'standalone',
    initialPath: options.initialPath,
    targetSessionId: options.targetSessionId,
    onPathChange: (nextPath, sid) => {
      const nextUrl = buildFilesRoute(nextPath, sid);
      const currentUrl = `${window.location.pathname}${window.location.search}`;
      if (nextUrl !== currentUrl) {
        window.history.pushState(null, '', nextUrl);
      }
    },
    onOpenNewSession: async (relPath, workspaceRoot) => {
      const created = await createSession({
        file: relPath,
        cwd: workspaceRoot || undefined,
      });
      options.navigate(`/s/${encodeURIComponent(created.id)}`);
    },
    onEditInSession: async (relPath, _workspaceRoot, sid) => {
      await openInSession(sid, { path: relPath });
      options.navigate(`/s/${encodeURIComponent(sid)}`);
    },
    onSwitchBuffer: async (bufnr, sid) => {
      await openInSession(sid, { bufnr });
      options.navigate(`/s/${encodeURIComponent(sid)}`);
    },
  });

  card.append(navigator.element);
  shell.append(header, card);
  container.append(shell);
  root.replaceChildren(container);

  return {
    dispose: () => {
      navigator.dispose();
    },
  };
}
