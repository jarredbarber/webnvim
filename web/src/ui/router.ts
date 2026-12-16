export type AppRoute =
  | { kind: 'landing' }
  | { kind: 'editor'; sessionId: string }
  | { kind: 'settings' };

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

export function matchRoute(pathname: string): AppRoute {
  const normalized = normalizePathname(pathname);
  if (normalized === '/settings') {
    return { kind: 'settings' };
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
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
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
    const nextPath = normalizePathname(resolved.pathname);
    const currentPath = normalizePathname(window.location.pathname);

    if (nextPath === currentPath && (this.activeView !== null || this.renderingPath === nextPath)) {
      return;
    }

    if (nextPath !== currentPath) {
      window.history.pushState(null, '', nextPath);
    }
    void this.renderRoute(matchRoute(nextPath), nextPath);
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
    const currentPath = normalizePathname(window.location.pathname);
    return this.renderRoute(matchRoute(currentPath), currentPath);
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
