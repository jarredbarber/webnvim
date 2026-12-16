import { PREVIEW_PAGE_PREFIX } from '../net/protocol';

export type AppRoute =
  | { kind: 'landing' }
  | { kind: 'editor'; sessionId: string }
  | { kind: 'files'; path: string; sessionId?: string }
  | { kind: 'preview'; filePath: string }
  | { kind: 'settings'; sessionId?: string };

export interface ViewHandle {
  dispose: () => void;
}

export type RouteViewRenderer = (
  route: AppRoute,
  root: HTMLElement,
  navigate: (path: string) => void,
) => ViewHandle | Promise<ViewHandle>;

export function normalizePathname(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed.length === 0 ? '/' : trimmed;
}

export function buildFilesRoute(relPath = '', sessionId?: string): string {
  const encodedSegments = relPath
    .split('/')
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg));
  const base = encodedSegments.length > 0 ? `/f/${encodedSegments.join('/')}` : '/f/';
  if (sessionId && sessionId.trim().length > 0) {
    return `${base}?session=${encodeURIComponent(sessionId.trim())}`;
  }
  return base;
}

export function buildSettingsRoute(sessionId?: string): string {
  if (sessionId && sessionId.trim().length > 0) {
    return `/settings?session=${encodeURIComponent(sessionId.trim())}`;
  }
  return '/settings';
}

function decodePathSegments(rawPath: string): string {
  return rawPath
    .split('/')
    .filter((seg) => seg.length > 0)
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    })
    .join('/');
}

export function matchRoute(pathname: string, search = ''): AppRoute {
  const normalized = normalizePathname(pathname);
  if (normalized === '/settings') {
    const params = new URLSearchParams(search);
    const sessionId = params.get('session')?.trim() || undefined;
    return sessionId ? { kind: 'settings', sessionId } : { kind: 'settings' };
  }
  if (normalized === '/f' || normalized.startsWith('/f/')) {
    const rawRel = normalized === '/f' ? '' : normalized.slice('/f/'.length);
    const decodedPath = decodePathSegments(rawRel);
    const params = new URLSearchParams(search);
    const sessionId = params.get('session')?.trim() || undefined;
    return { kind: 'files', path: decodedPath, sessionId };
  }
  if (normalized === PREVIEW_PAGE_PREFIX || normalized.startsWith(`${PREVIEW_PAGE_PREFIX}/`)) {
    const rawPath =
      normalized === PREVIEW_PAGE_PREFIX
        ? ''
        : normalized.slice(`${PREVIEW_PAGE_PREFIX}/`.length);
    return { kind: 'preview', filePath: decodePathSegments(rawPath) };
  }
  if (normalized.startsWith('/s/')) {
    const rawId = normalized.slice('/s/'.length);
    if (rawId.length > 0 && !rawId.includes('/')) {
      try {
        return { kind: 'editor', sessionId: decodeURIComponent(rawId) };
      } catch {
        return { kind: 'landing' };
      }
    }
  }
  return { kind: 'landing' };
}

/** Returns true only for unmodified, non-prevented primary mouse button clicks. */
export function isPlainPrimaryClick(
  event: Pick<
    MouseEvent,
    'defaultPrevented' | 'button' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'
  >,
): boolean {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

export class AppRouter {
  private readonly root: HTMLElement;
  private readonly renderView: RouteViewRenderer;
  private activeView: ViewHandle | null = null;
  private renderingPath: string | null = null;
  private generation = 0;

  private readonly onPopState = (): void => {
    void this.renderCurrentLocation();
  };

  private readonly onDocumentClick = (event: MouseEvent): void => {
    if (!isPlainPrimaryClick(event)) {
      return;
    }

    const target = event.target as Element | null;
    const anchor = target?.closest('a[data-link]') as HTMLAnchorElement | null;
    if (!anchor) return;

    const href = anchor.getAttribute('href');
    if (!href || href.startsWith('http://') || href.startsWith('https://')) {
      return;
    }

    event.preventDefault();
    this.navigate(href);
  };

  constructor(root: HTMLElement, renderView: RouteViewRenderer) {
    this.root = root;
    this.renderView = renderView;
  }

  start(): void {
    window.addEventListener('popstate', this.onPopState);
    document.addEventListener('click', this.onDocumentClick);
    void this.renderCurrentLocation();
  }

  navigate(path: string): void {
    const resolved = new URL(path, window.location.origin);
    const nextPathname = normalizePathname(resolved.pathname);
    const nextSearch = resolved.search ?? '';
    const nextLocation = `${nextPathname}${nextSearch}`;
    const currentSearch = window.location.search ?? '';
    const currentLocation = `${normalizePathname(window.location.pathname)}${currentSearch}`;

    if (
      nextLocation === currentLocation &&
      (this.activeView !== null || this.renderingPath === nextLocation)
    ) {
      return;
    }

    if (nextLocation !== currentLocation) {
      window.history.pushState(null, '', `${resolved.pathname}${nextSearch}`);
    }
    void this.renderRoute(matchRoute(nextPathname, nextSearch), nextLocation);
  }

  dispose(): void {
    this.generation += 1;
    this.renderingPath = null;
    window.removeEventListener('popstate', this.onPopState);
    document.removeEventListener('click', this.onDocumentClick);
    this.disposeActiveView();
  }

  private disposeActiveView(): void {
    if (this.activeView) {
      this.activeView.dispose();
      this.activeView = null;
    }
  }

  private renderCurrentLocation(): Promise<void> {
    const currentPathname = normalizePathname(window.location.pathname);
    const currentSearch = window.location.search ?? '';
    return this.renderRoute(
      matchRoute(currentPathname, currentSearch),
      `${currentPathname}${currentSearch}`,
    );
  }

  private async renderRoute(route: AppRoute, path: string): Promise<void> {
    const token = ++this.generation;
    this.renderingPath = path;
    this.disposeActiveView();
    this.root.replaceChildren();

    try {
      const handle = await this.renderView(route, this.root, (nextPath) => this.navigate(nextPath));
      if (token !== this.generation) {
        handle.dispose();
        return;
      }
      this.activeView = handle;
    } catch (err) {
      console.error('[AppRouter] Failed to render route', path, err);
    } finally {
      if (token === this.generation) {
        this.renderingPath = null;
      }
    }
  }
}
