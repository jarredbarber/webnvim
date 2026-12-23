export interface UnloadGuardTarget {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
}

export interface UnloadGuardOptions {
  target?: UnloadGuardTarget;
  shouldWarn: () => boolean;
  onPageHide: () => void;
}

/**
 * Guards tab close/reload with a non-destructive `beforeunload` prompt when
 * `shouldWarn` is true, and defers teardown to `pagehide` so canceling the
 * confirmation leaves the active Neovim session alive.
 */
export function bindUnloadGuard(options: UnloadGuardOptions): () => void {
  const target = options.target ?? (typeof window !== 'undefined' ? window : null);
  if (!target) {
    return () => {};
  }

  const onBeforeUnload = (event: Event): void => {
    if (!options.shouldWarn()) {
      return;
    }
    event.preventDefault();
    (event as BeforeUnloadEvent).returnValue = '';
  };

  const onPageHide = (): void => {
    options.onPageHide();
  };

  target.addEventListener('beforeunload', onBeforeUnload);
  target.addEventListener('pagehide', onPageHide);

  return () => {
    target.removeEventListener('beforeunload', onBeforeUnload);
    target.removeEventListener('pagehide', onPageHide);
  };
}
