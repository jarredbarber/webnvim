/**
 * Safari needs a user gesture in the current call stack, which a worker message does not have,
 * although `userActivation` is still active. The macOS app allows the call: it is the one with
 * the `clipboard` message handler.
 */
function blocksWorkerPopups(): boolean {
  const { webkit } = window as { webkit?: { messageHandlers?: { clipboard?: unknown } } };
  return navigator.vendor.startsWith('Apple') && !webkit?.messageHandlers?.clipboard;
}

/** Opens a URL from Neovim in a new tab, or lists it in a notice if the browser would block that. */
export class UrlOpener {
  private notice: HTMLDivElement | null = null;
  private list: HTMLDivElement | null = null;

  constructor(
    private readonly parent: Element,
    private readonly focusEditor: () => void,
  ) {}

  /** `raw` is untrusted: it comes from file contents and language servers. */
  open(raw: string): void {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    // The return value of `window.open` cannot show a block: it is always null with `noopener`.
    if (navigator.userActivation?.isActive && !blocksWorkerPopups()) {
      window.open(url.href, '_blank', 'noopener,noreferrer');
    } else {
      this.addLink(url.href);
    }
  }

  dispose(): void {
    this.notice?.remove();
    this.notice = null;
    this.list = null;
  }

  private addLink(href: string): void {
    const list = this.list ?? this.createNotice();
    const link = document.createElement('a');
    link.href = link.textContent = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.addEventListener('click', () => {
      // A link that leaves the document during its click does not navigate.
      setTimeout(() => {
        link.remove();
        if (!list.firstChild) this.dispose();
        this.focusEditor();
      });
    });
    list.append(link);
  }

  private createNotice(): HTMLDivElement {
    const notice = (this.notice = document.createElement('div'));
    notice.className = 'editor-url-notice';
    notice.setAttribute('role', 'status');
    const list = (this.list = document.createElement('div'));
    const close = document.createElement('button');
    close.type = 'button';
    close.setAttribute('aria-label', 'Dismiss');
    close.textContent = '\u00d7';
    close.addEventListener('click', () => {
      this.dispose();
      this.focusEditor();
    });
    notice.append(list, close);
    this.parent.append(notice);
    return list;
  }
}
