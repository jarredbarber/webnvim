/** The `:WebnvimPreview` pane: a header and a sandboxed frame beside the canvas. */
import type { PreviewColors, PreviewPayload } from '../net';

type OpenPayload = Extract<PreviewPayload, { open: true; text: string }>;

export interface PreviewPaneOptions {
  /** The pane goes after this element. */
  anchor: Element;
  focusEditor: () => void;
  callLua: (code: string, args: unknown[]) => void;
}

/** The parser builds each object with the same key order. */
const sameColors = (a: PreviewColors, b: PreviewColors): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

export class PreviewPane {
  /** Loaded on first use: it has Vite-only imports, and Node tests load this file. */
  private doc!: typeof import('./previewDocument');
  private pane: HTMLDivElement | null = null;
  private pathLabel: HTMLSpanElement | null = null;
  private frame: HTMLIFrameElement | null = null;
  private frameLoaded = false;
  /** The newest buffer state that was received. */
  private latest: OpenPayload | null = null;
  /** What the frame shows, or will show when it loads. */
  private shown: { path: string; content: string; colors: PreviewColors } | null = null;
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
    this.pathLabel = null;
    this.frame = null;
    window.removeEventListener('message', this.onMessage);
  }

  private async render({ path, text, colors }: OpenPayload): Promise<void> {
    const generation = ++this.generation;
    const isStale = (): boolean => generation !== this.generation;
    this.rendering = true;
    this.doc = await import('./previewDocument');
    const content = await this.doc.buildPreviewContent(
      text,
      this.doc.documentDirectory(path),
      isStale,
    );
    if (isStale()) return;
    this.rendering = false;
    // New colors need a new `srcdoc`: the frame has no message for them.
    const reload = this.shown?.path !== path || !sameColors(this.shown.colors, colors);
    this.shown = { path, content, colors };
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
    if (this.frame) {
      this.frame.replaceWith(frame);
    } else {
      this.createPane().append(frame);
      window.addEventListener('message', this.onMessage);
    }
    this.frame = frame;
    const path = this.shown!.path || '[No Name]';
    this.pathLabel!.textContent = this.pathLabel!.title = path;
  }

  private createPane(): HTMLDivElement {
    const pane = (this.pane = document.createElement('div'));
    pane.className = 'editor-preview-pane';
    const header = document.createElement('div');
    header.className = 'editor-preview-header';
    this.pathLabel = document.createElement('span');
    this.pathLabel.className = 'editor-preview-path';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'editor-preview-close';
    close.setAttribute('aria-label', 'Close preview');
    close.textContent = '\u00d7';
    // Neovim closes the pane, so that the Lua state stays correct.
    close.addEventListener('click', () => {
      this.options.focusEditor();
      this.options.callLua('require("webnvim.preview").close()', []);
    });
    header.append(this.pathLabel, close);
    pane.append(header);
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
    // The origin of the frame is opaque, so no narrower target is possible.
    this.frame?.contentWindow?.postMessage(message, '*');
  }

  /** The frame is untrusted. It can ask for focus on the editor, or to follow a link. */
  private readonly onMessage = (event: MessageEvent): void => {
    if (event.source !== this.frame?.contentWindow) return;
    if (event.data === this.doc.ESCAPE_MESSAGE) {
      this.options.focusEditor();
      return;
    }
    const link = (event.data as { link?: unknown } | null)?.link;
    if (typeof link !== 'string') return;
    // A new document replaces the frame, so focus must not stay in it.
    this.options.focusEditor();
    this.options.callLua('require("webnvim.preview").follow(...)', [this.shown?.path ?? '', link]);
  };
}
