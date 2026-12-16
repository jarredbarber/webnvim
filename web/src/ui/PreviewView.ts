import 'katex/dist/katex.min.css';
import '../preview/glint/glint.css';

import {
  ApiError,
  fetchPreviewContent,
  previewEventsUrl,
  resolvePreviewRelativeAsset,
  type PreviewKind,
  type PreviewLiveEvent,
} from '../net';
import { drawContentBehaviors, renderMarkdown } from '../preview/glint/browser';
import { AVAILABLE_COLOR_SCHEMES } from '../preview/glint/config';
import type { ViewHandle } from './router';

const COLOR_SCHEME_LABELS: Record<string, string> = {
  'catppuccin-mocha': 'Catppuccin Mocha',
  nord: 'Nord',
  'github-light': 'GitHub Light',
};

export async function mountPreviewView(
  root: HTMLElement,
  filePath: string,
): Promise<ViewHandle> {
  let disposed = false;
  let eventSource: EventSource | null = null;
  let renderSeq = 0;
  let sseEventSeq = 0;
  let activeKind: PreviewKind | null = null;
  let currentDocPath = filePath;
  const abortController = new AbortController();

  const shell = document.createElement('div');
  shell.className = 'preview-view';

  const toolbar = document.createElement('header');
  toolbar.className = 'preview-toolbar';

  const titleGroup = document.createElement('div');
  titleGroup.className = 'preview-title-group';

  const pathLabel = document.createElement('span');
  pathLabel.id = 'preview-path-label';
  pathLabel.className = 'preview-path-label';
  pathLabel.textContent = filePath || '(no path)';

  const kindBadge = document.createElement('span');
  kindBadge.id = 'preview-kind-badge';
  kindBadge.className = 'session-badge';
  kindBadge.textContent = 'Preview';

  const liveStatus = document.createElement('span');
  liveStatus.id = 'preview-live-status';
  liveStatus.className = 'session-badge session-status-idle';
  liveStatus.textContent = 'Connecting';

  titleGroup.append(pathLabel, kindBadge, liveStatus);

  const controls = document.createElement('div');
  controls.className = 'preview-controls';

  const schemeSelect = document.createElement('select');
  schemeSelect.id = 'preview-color-scheme';
  schemeSelect.className = 'preview-scheme-select';
  schemeSelect.setAttribute('aria-label', 'Markdown color scheme');
  schemeSelect.hidden = true;
  for (const scheme of AVAILABLE_COLOR_SCHEMES) {
    const opt = document.createElement('option');
    opt.value = scheme;
    opt.textContent = COLOR_SCHEME_LABELS[scheme] ?? scheme;
    schemeSelect.append(opt);
  }

  const sessionsLink = document.createElement('a');
  sessionsLink.href = '/';
  sessionsLink.dataset.link = 'true';
  sessionsLink.className = 'btn-secondary';
  sessionsLink.textContent = 'Sessions';

  const settingsLink = document.createElement('a');
  settingsLink.href = '/settings';
  settingsLink.dataset.link = 'true';
  settingsLink.className = 'btn-secondary';
  settingsLink.textContent = 'Settings';

  controls.append(schemeSelect, sessionsLink, settingsLink);
  toolbar.append(titleGroup, controls);

  const body = document.createElement('main');
  body.id = 'preview-body';
  body.className = 'preview-body';

  const errorBanner = document.createElement('div');
  errorBanner.id = 'preview-error';
  errorBanner.className = 'settings-banner settings-banner-error preview-error';
  errorBanner.setAttribute('role', 'alert');
  errorBanner.hidden = true;

  const markdownWrap = document.createElement('div');
  markdownWrap.id = 'preview-markdown-wrap';
  markdownWrap.className = 'glint-preview';
  markdownWrap.dataset.colorScheme = schemeSelect.value;
  markdownWrap.hidden = true;

  const markdownArticle = document.createElement('article');
  markdownArticle.id = 'preview-markdown-content';
  markdownArticle.className = 'content-wrapper';
  markdownWrap.append(markdownArticle);

  const htmlFrame = document.createElement('iframe');
  htmlFrame.id = 'preview-html-frame';
  htmlFrame.className = 'preview-html-frame';
  // Explicitly omit allow-same-origin and allow-top-navigation so previewed HTML runs
  // with opaque origin 'null' and cannot reach window.parent, localStorage, /api/*, or /ws.
  htmlFrame.setAttribute('sandbox', 'allow-scripts');
  htmlFrame.title = 'Sandboxed HTML preview';
  htmlFrame.hidden = true;

  body.append(errorBanner, markdownWrap, htmlFrame);
  shell.append(toolbar, body);
  root.replaceChildren(shell);

  schemeSelect.addEventListener('change', () => {
    markdownWrap.dataset.colorScheme = schemeSelect.value;
  });

  const showError = (message: string): void => {
    errorBanner.textContent = message;
    errorBanner.hidden = false;
    markdownWrap.hidden = true;
    htmlFrame.hidden = true;
    liveStatus.textContent = 'Unavailable';
    liveStatus.className = 'session-badge session-dirty-badge';
  };

  const renderContent = async (kind: PreviewKind, content: string): Promise<void> => {
    const token = ++renderSeq;
    activeKind = kind;
    errorBanner.hidden = true;

    if (kind === 'html') {
      kindBadge.textContent = 'HTML (Sandboxed)';
      schemeSelect.hidden = true;
      markdownWrap.hidden = true;
      htmlFrame.hidden = false;
      htmlFrame.srcdoc = content;
      return;
    }

    kindBadge.textContent = 'Markdown';
    schemeSelect.hidden = false;
    htmlFrame.hidden = true;
    markdownWrap.hidden = false;

    const prevScrollTop = body.scrollTop;
    const html = await renderMarkdown(content, {
      colorScheme: schemeSelect.value,
      resolveAssetSrc: (src) => resolvePreviewRelativeAsset(currentDocPath, src),
    });
    if (disposed || token !== renderSeq || !shell.isConnected) {
      return;
    }

    markdownArticle.innerHTML = html;
    body.scrollTop = prevScrollTop;
    await drawContentBehaviors(markdownArticle);
    if (!disposed && token === renderSeq && shell.isConnected) {
      body.scrollTop = prevScrollTop;
    }
  };

  const subscribeLiveEvents = (resolvedPath: string): void => {
    if (disposed || !shell.isConnected) return;
    eventSource = new EventSource(previewEventsUrl(resolvedPath));
    eventSource.onopen = () => {
      if (disposed) return;
      liveStatus.textContent = 'Live';
      liveStatus.className = 'session-badge session-status-active';
    };
    eventSource.onerror = () => {
      if (disposed) return;
      liveStatus.textContent = 'Reconnecting';
      liveStatus.className = 'session-badge session-status-idle';
    };
    eventSource.addEventListener('preview', (evt) => {
      if (disposed) return;
      const msg = evt as MessageEvent<string>;
      let parsed: PreviewLiveEvent;
      try {
        parsed = JSON.parse(msg.data) as PreviewLiveEvent;
      } catch {
        return;
      }
      const eventToken = ++sseEventSeq;
      if (parsed.path) {
        currentDocPath = parsed.path;
      }
      if (typeof parsed.content === 'string') {
        void renderContent(parsed.kind, parsed.content);
      } else {
        void fetchPreviewContent(resolvedPath, abortController.signal)
          .then((fresh) => {
            if (disposed || !shell.isConnected || eventToken !== sseEventSeq) {
              return undefined;
            }
            currentDocPath = fresh.path;
            return renderContent(fresh.kind, fresh.content);
          })
          .catch(() => {});
      }
    });
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    renderSeq += 1;
    sseEventSeq += 1;
    abortController.abort();
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    if (activeKind === 'html') {
      htmlFrame.srcdoc = '';
    }
  };

  if (!filePath.trim()) {
    showError('No preview file path was specified.');
    return { dispose };
  }

  try {
    const initial = await fetchPreviewContent(filePath, abortController.signal);
    if (disposed || !shell.isConnected) {
      return { dispose };
    }
    currentDocPath = initial.path;
    pathLabel.textContent = initial.path;
    await renderContent(initial.kind, initial.content);
    subscribeLiveEvents(initial.path);
  } catch (err) {
    if (disposed) {
      return { dispose };
    }
    const msg =
      err instanceof ApiError
        ? `Preview failed (${err.status}): ${err.message}`
        : err instanceof Error
          ? err.message
          : 'Failed to load preview';
    showError(msg);
  }

  return { dispose };
}
