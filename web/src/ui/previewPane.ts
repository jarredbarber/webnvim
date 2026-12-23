/** The `:WebnvimPreview` pane: a sandboxed frame beside the canvas. */
import type { PreviewPayload } from '../net';
import {
  ESCAPE_MESSAGE,
  buildPreviewContent,
  buildSrcdoc,
  documentDirectory,
  type PreviewFiletype,
} from './previewDocument';

type OpenPayload = Extract<PreviewPayload, { open: true }>;

export interface PreviewPaneOptions {
  /** The pane goes after this element. */
  anchor: Element;
  fsRoots: readonly string[];
  focusEditor: () => void;
}

export class PreviewPane {
  private frame: HTMLIFrameElement | null = null;
  private frameLoaded = false;
  /** The newest buffer state that was received. */
  private latest: OpenPayload | null = null;
  /** What the frame shows, or will show when it loads. */
  private shown: { filetype: PreviewFiletype; path: string; content: string } | null = null;
  private sentContent = '';
  private sentLine: number | null = null;
  /** Makes a finished render stale after a newer one starts or the pane closes. */
  private generation = 0;
  private rendering = false;
  /** True when the current HTML frame has had focus, and so maybe a user gesture. */
  private frameHadFocus = false;
  private disposed = false;

  constructor(private readonly options: PreviewPaneOptions) {}

  update(payload: PreviewPayload): void {
    if (this.disposed) return;
    if (!payload.open) {
      this.close();
      return;
    }
    const previous = this.latest;
    this.latest = payload;
    if (
      previous &&
      previous.text === payload.text &&
      previous.path === payload.path &&
      previous.filetype === payload.filetype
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
    this.frame?.remove();
    this.frame = null;
    this.frameHadFocus = false;
    window.removeEventListener('message', this.onMessage);
    window.removeEventListener('blur', this.onBlur);
    window.removeEventListener('focus', this.onFocus, true);
  }

  private async render({ filetype, path, text }: OpenPayload): Promise<void> {
    const generation = ++this.generation;
    const isStale = (): boolean => generation !== this.generation;
    this.rendering = true;
    const content = await buildPreviewContent(
      filetype,
      text,
      documentDirectory(path, this.options.fsRoots),
      isStale,
    );
    if (isStale()) return;
    this.rendering = false;
    // Only a Markdown frame can take new content: it runs no script from the source.
    const reload =
      filetype !== 'markdown' || this.shown?.filetype !== 'markdown' || this.shown.path !== path;
    this.shown = { filetype, path, content };
    if (reload) {
      this.load(filetype, content);
    } else {
      this.post();
    }
  }

  /**
   * Uses a new element for each document: a new `srcdoc` on a live frame adds a history entry,
   * and a frame that tried to navigate is left on an error page.
   */
  private load(filetype: PreviewFiletype, content: string): void {
    const frame = document.createElement('iframe');
    frame.className = 'editor-preview';
    frame.title = 'Preview';
    // Exactly this: an opaque origin, so no access to this page or to the daemon.
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.srcdoc = buildSrcdoc(filetype, content);
    frame.addEventListener('load', () => {
      this.frameLoaded = true;
      this.post();
    });
    this.frameLoaded = false;
    this.sentContent = content;
    this.sentLine = null;
    this.frameHadFocus = false;
    if (this.frame) {
      this.frame.replaceWith(frame);
    } else {
      this.options.anchor.after(frame);
      window.addEventListener('message', this.onMessage);
      window.addEventListener('blur', this.onBlur);
      // Capture: also sees `focus` of each element of this page.
      window.addEventListener('focus', this.onFocus, true);
    }
    this.frame = frame;
  }

  /** Sends new Markdown content and the cursor line to the frame. */
  private post(): void {
    if (this.rendering || !this.frameLoaded || this.shown?.filetype !== 'markdown') return;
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

  /** The frame is untrusted. The one thing it can ask for is focus on the editor. */
  private readonly onMessage = (event: MessageEvent): void => {
    if (event.source === this.frame?.contentWindow && event.data === ESCAPE_MESSAGE) {
      this.options.focusEditor();
    }
  };

  /** Focus left this window. Only an HTML frame runs script from the source. */
  private readonly onBlur = (): void => {
    if (this.shown?.filetype === 'html' && document.activeElement === this.frame) {
      this.frameHadFocus = true;
    }
  };

  /**
   * Focus is back on this page. After one click in the frame, its script can call `focus()` at any
   * time and so take the keys again. A new document has no user gesture, so it cannot. `inert`
   * does not stop `focus()`.
   */
  private readonly onFocus = (): void => {
    if (!this.frameHadFocus || !this.shown || document.activeElement === this.frame) return;
    this.load(this.shown.filetype, this.shown.content);
  };
}
