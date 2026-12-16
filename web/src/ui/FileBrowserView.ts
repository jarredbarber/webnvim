import { createSession, openInSession } from '../net';
import { createFileNavigator } from './FileNavigator';
import { buildFilesRoute, buildSettingsRoute, type ViewHandle } from './router';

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

  const topbar = document.createElement('header');
  topbar.className = 'files-topbar';

  const heading = document.createElement('h1');
  heading.className = 'files-topbar-title';
  heading.textContent = 'Files';

  const nav = document.createElement('nav');
  nav.className = 'files-topbar-nav';
  nav.setAttribute('aria-label', 'File browser navigation');

  if (options.targetSessionId) {
    const backEditorLink = document.createElement('a');
    backEditorLink.id = 'nav-back-editor-link';
    backEditorLink.href = `/s/${encodeURIComponent(options.targetSessionId)}`;
    backEditorLink.dataset.link = 'true';
    backEditorLink.className = 'files-topbar-link';
    backEditorLink.setAttribute('aria-label', 'Back to Editor');
    backEditorLink.textContent = 'Editor';
    nav.append(backEditorLink);
  }

  const sessionsLink = document.createElement('a');
  sessionsLink.id = 'nav-sessions-link';
  sessionsLink.href = '/';
  sessionsLink.dataset.link = 'true';
  sessionsLink.className = 'files-topbar-link';
  sessionsLink.textContent = 'Sessions';

  const settingsLink = document.createElement('a');
  settingsLink.id = 'nav-settings-link';
  settingsLink.href = buildSettingsRoute(options.targetSessionId);
  settingsLink.dataset.link = 'true';
  settingsLink.className = 'files-topbar-link';
  settingsLink.textContent = 'Settings';

  nav.append(sessionsLink, settingsLink);
  topbar.append(heading, nav);

  const navigator = createFileNavigator({
    mode: 'standalone',
    initialPath: options.initialPath,
    targetSessionId: options.targetSessionId,
    onPathChange: (nextPath, sid) => {
      settingsLink.href = buildSettingsRoute(sid);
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

  shell.append(topbar, navigator.element);
  container.append(shell);
  root.replaceChildren(container);

  return {
    dispose: () => {
      navigator.dispose();
    },
  };
}
