/** The Markdown preview pane: a header and a sandboxed frame shared by desktop and `/mobile/`. */
import type { PreviewColors, PreviewPayload } from '../net/protocol';
import type { PreviewAssetReader } from './previewDocument';

type OpenPayload = Extract<PreviewPayload, { open: true; text: string }>;

export interface PreviewHeaderHandle {
  element: HTMLElement;
  setPath: (path: string) => void;
}

export interface PreviewPaneOptions {
  /** The pane goes after this element. */
  anchor: Element;
  focusEditor: () => void;
  onClose: () => void;
  onFollowLink: (fromPath: string, link: string) => void;
  /** Called with the 0-based `data-line` of the top visible block when the user scrolls the frame. */
  onScrollLine?: (line: number) => void;
  /** Optional asset reader override (used by `/mobile/` to route through `hostFs`). */
  assetReader?: PreviewAssetReader;
  /** Optional header renderer override; defaults to the desktop path + close button header. */
  renderHeader?: (ctx: { path: string; onClose: () => void }) => PreviewHeaderHandle;
  /** Optional CSS class added to the pane root element. */
  paneClassName?: string;
}

/** The parser builds each object with the same key order. */
const sameColors = (a: PreviewColors, b: PreviewColors): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

function countMaxLine(text: string): number {
  let maxLine = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) maxLine += 1;
  }
  return maxLine;
}

export class PreviewPane {
  /** Loaded on first use: it has Vite-only imports, and Node tests load this file. */
  private doc!: typeof import('./previewDocument');
  private pane: HTMLDivElement | null = null;
  private setHeaderPath: ((path: string) => void) | null = null;
  private frame: HTMLIFrameElement | null = null;
  private frameLoaded = false;
  /** The newest buffer state that was received. */
  private latest: OpenPayload | null = null;
  /** What the frame shows, or will show when it loads. */
  private shown: { path: string; content: string; colors: PreviewColors; maxLine: number } | null =
    null;
  private sentContent = '';
  private sentLine: number | null = null;
  /** Makes a finished render stale after a newer one starts or the pane closes. */
  private generation = 0;
  private rendering = false;
  private disposed = false;

  constructor(private readonly options: PreviewPaneOptions) {}

  update(payload: PreviewPayload): void {
    if (this.disposed) return;
    if (!payload.open) {
      this.close();
      return;
    }
    if (!('text' in payload)) {
      if (this.latest) {
        this.latest.cursorLine = payload.cursorLine;
        this.post();
      }
      return;
    }
    const previous = this.latest;
    this.latest = payload;
    if (
      previous &&
      previous.text === payload.text &&
      previous.path === payload.path &&
      sameColors(previous.colors, payload.colors)
    ) {
      this.post();
      return;
    }
    void this.render(payload);
  }

  dispose(): void {
    this.close();
    this.disposed = true;
  }

  private close(): void {
    this.generation += 1;
    this.latest = null;
    this.shown = null;
    this.pane?.remove();
    this.pane = null;
    this.setHeaderPath = null;
    this.frame = null;
    this.rendering = false;
    window.removeEventListener('message', this.onMessage);
  }

  private async render({ path, text, colors }: OpenPayload): Promise<void> {
    const generation = ++this.generation;
    const isStale = (): boolean => generation !== this.generation;
    this.rendering = true;
    let content: string;
    try {
      this.doc = await import('./previewDocument');
      content = await this.doc.buildPreviewContent(
        text,
        this.doc.documentDirectory(path),
        isStale,
        this.options.assetReader,
      );
    } finally {
      // A newer render owns the flag.
      if (!isStale()) this.rendering = false;
    }
    if (isStale()) return;
    // New colors need a new `srcdoc`: the frame has no message for them.
    const reload = this.shown?.path !== path || !sameColors(this.shown.colors, colors);
    this.shown = { path, content, colors, maxLine: countMaxLine(text) };
    if (reload) {
      this.load(content, colors);
    } else {
      this.post();
    }
  }

  /**
   * Uses a new element for each document: a new `srcdoc` on a live frame adds a history entry,
   * and a frame that tried to navigate is left on an error page.
   */
  private load(content: string, colors: PreviewColors): void {
    const frame = document.createElement('iframe');
    frame.className = 'editor-preview';
    frame.title = 'Preview';
    // Exactly this: an opaque origin, so no access to this page or to the daemon.
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.srcdoc = this.doc.buildSrcdoc(content, colors);
    frame.addEventListener('load', () => {
      this.frameLoaded = true;
      this.post();
    });
    this.frameLoaded = false;
    this.sentContent = content;
    this.sentLine = null;
    const path = this.shown!.path || '[No Name]';
    if (this.frame) {
      this.frame.replaceWith(frame);
    } else {
      this.createPane(path).append(frame);
      window.addEventListener('message', this.onMessage);
    }
    this.frame = frame;
    this.setHeaderPath?.(path);
  }

  private readonly handleCloseClick = (): void => {
    this.options.focusEditor();
    this.options.onClose();
  };

  private createPane(initialPath: string): HTMLDivElement {
    const pane = (this.pane = document.createElement('div'));
    pane.className = this.options.paneClassName
      ? `editor-preview-pane ${this.options.paneClassName}`
      : 'editor-preview-pane';
    if (this.options.renderHeader) {
      const handle = this.options.renderHeader({
        path: initialPath,
        onClose: this.handleCloseClick,
      });
      this.setHeaderPath = handle.setPath;
      pane.append(handle.element);
    } else {
      const header = document.createElement('div');
      header.className = 'editor-preview-header';
      const pathLabel = document.createElement('span');
      pathLabel.className = 'editor-preview-path';
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'editor-preview-close';
      close.setAttribute('aria-label', 'Close preview');
      close.textContent = '\u00d7';
      close.addEventListener('click', this.handleCloseClick);
      header.append(pathLabel, close);
      pane.append(header);
      this.setHeaderPath = (path: string) => {
        pathLabel.textContent = pathLabel.title = path;
      };
    }
    this.options.anchor.after(pane);
    return pane;
  }

  /** Sends new content and the cursor line to the frame. */
  private post(): void {
    if (this.rendering || !this.frameLoaded || !this.shown) return;
    const message: { html?: string; line?: number } = {};
    if (this.shown.content !== this.sentContent) {
      message.html = this.sentContent = this.shown.content;
    }
    const line = this.latest?.cursorLine ?? null;
    if (line !== null && line !== this.sentLine) {
      message.line = this.sentLine = line;
    }
    if (message.html === undefined && message.line === undefined) return;
    // The origin of the frame is opaque, so no narrower target is possible.
    this.frame?.contentWindow?.postMessage(message, '*');
  }

  /** The frame is untrusted. It can ask for focus, to follow a link, or report its visible line. */
  private readonly onMessage = (event: MessageEvent): void => {
    if (event.source !== this.frame?.contentWindow) return;
    const data = event.data;
    if (data === this.doc.ESCAPE_MESSAGE) {
      this.options.focusEditor();
      return;
    }
    if (!data || typeof data !== 'object') return;
    const record = data as { link?: unknown; line?: unknown };
    if (typeof record.link === 'string') {
      // A new document replaces the frame, so focus must not stay in it.
      this.options.focusEditor();
      this.options.onFollowLink(this.shown?.path ?? '', record.link);
      return;
    }
    const maxLine = this.shown?.maxLine ?? -1;
    if (
      typeof record.line === 'number' &&
      Number.isSafeInteger(record.line) &&
      record.line >= 0 &&
      record.line <= maxLine
    ) {
      this.options.onScrollLine?.(record.line);
    }
  };
}
