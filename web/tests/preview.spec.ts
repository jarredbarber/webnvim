import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { openEditor, startDaemon, type DaemonHandle, type DaemonOptions } from './helpers';
import { resolvePreviewRelativeAsset } from '../src/net/api';
import { renderMarkdown } from '../src/preview/glint/browser';
import { renderMetadata } from '../src/preview/glint/metadata';
import { matchRoute } from '../src/ui/router';

async function startPreviewDaemon(options: DaemonOptions = {}): Promise<DaemonHandle> {
  const daemon = await startDaemon(options);
  const res = await fetch(`${daemon.url}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      default_base_dir: daemon.workdir,
      ephemeral_ttl_secs: 1800,
    }),
  });
  if (!res.ok) {
    await daemon.stop();
    throw new Error(`Failed to configure default_base_dir: ${res.status}`);
  }
  return daemon;
}

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADElEQVR4nGP4z8DAwAAABgMBjV7nZwAAAABJRU5ErkJggg==',
  'base64',
);

async function installTestEventSource(page: import('@playwright/test').Page): Promise<void> {
  await page.addInitScript(() => {
    const OrigEventSource = window.EventSource;
    const instances: Array<{
      url: string;
      listeners: Map<string, Set<EventListenerOrEventListenerObject>>;
      readyState: number;
      closed: boolean;
      closeCalls: number;
      dispatch: (type: string, data: unknown) => void;
    }> = [];
    (window as unknown as { __testEventSources: typeof instances }).__testEventSources = instances;

    class TestEventSource extends EventTarget {
      readonly url: string;
      onopen: ((ev: Event) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      readyState = 0;
      private readonly rawListeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
      private readonly orig: EventSource;

      constructor(url: string | URL, init?: EventSourceInit) {
        super();
        this.url = String(url);
        this.orig = new OrigEventSource(url, init);
        const entry = {
          url: this.url,
          listeners: this.rawListeners,
          readyState: 0,
          closed: false,
          closeCalls: 0,
          dispatch: (type: string, data: unknown) => {
            const evt = new MessageEvent(type, { data: JSON.stringify(data) });
            this.dispatchEvent(evt);
          },
        };
        this.orig.onopen = (ev) => {
          this.readyState = 1;
          entry.readyState = 1;
          this.onopen?.(ev);
        };
        this.orig.onerror = (ev) => {
          this.onerror?.(ev);
        };
        instances.push(entry);
        this.entry = entry;
      }

      private readonly entry: {
        readyState: number;
        closed: boolean;
        closeCalls: number;
      };

      override addEventListener(
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions,
      ): void {
        if (listener) {
          let set = this.rawListeners.get(type);
          if (!set) {
            set = new Set();
            this.rawListeners.set(type, set);
          }
          set.add(listener);
          super.addEventListener(type, listener, options);
          this.orig.addEventListener(type, listener, options);
        }
      }

      close(): void {
        this.readyState = 2;
        this.entry.readyState = 2;
        this.entry.closed = true;
        this.entry.closeCalls += 1;
        this.orig.close();
      }
    }

    window.EventSource = TestEventSource as unknown as typeof EventSource;
  });
}

test('matchRoute parses /p/<path> and resolvePreviewRelativeAsset preserves root containment', () => {
  expect(matchRoute('/p/readme.md')).toEqual({ kind: 'preview', filePath: 'readme.md' });
  expect(matchRoute('/p/docs/my%20guide.md')).toEqual({
    kind: 'preview',
    filePath: 'docs/my guide.md',
  });
  expect(matchRoute('/p')).toEqual({ kind: 'preview', filePath: '' });
  expect(matchRoute('/p/')).toEqual({ kind: 'preview', filePath: '' });
  expect(matchRoute('/p///')).toEqual({ kind: 'preview', filePath: '' });
  expect(matchRoute('/p/my%20docs/100%done.md')).toEqual({
    kind: 'preview',
    filePath: 'my docs/100%done.md',
  });
  expect(matchRoute('/p/docs//my%20guide.md/')).toEqual({
    kind: 'preview',
    filePath: 'docs/my guide.md',
  });

  expect(resolvePreviewRelativeAsset('docs/guide.md', 'diagram.png')).toBe(
    '/api/preview/asset?path=docs%2Fdiagram.png',
  );
  expect(resolvePreviewRelativeAsset('docs/sub/guide.md', '../diagram.png')).toBe(
    '/api/preview/asset?path=docs%2Fdiagram.png',
  );
  expect(resolvePreviewRelativeAsset('docs/guide.md', '../../etc/passwd')).toBe(
    '/api/preview/asset?path=..%2Fetc%2Fpasswd',
  );
  expect(resolvePreviewRelativeAsset('docs/guide.md', 'https://example.com/a.png')).toBe(
    'https://example.com/a.png',
  );
});

test.describe('Live-reloading Markdown (glint) and sandboxed HTML preview (/p/<path>)', () => {
  test('renders Markdown with glint styling, GFM, syntax highlighting, KaTeX, Mermaid, tasks, and safe relative images', async ({
    page,
  }) => {
    const daemon = await startPreviewDaemon();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    try {
      const docsDir = path.join(daemon.workdir, 'docs');
      fs.mkdirSync(docsDir, { recursive: true });
      fs.writeFileSync(path.join(docsDir, 'diagram.png'), TINY_PNG);

      const markdown = [
        '---',
        'author: Jarred',
        'date: 2026-05-01',
        'tags: [glint, webnvim]',
        '---',
        '',
        '# Glint Preview Title',
        '',
        '## Section One',
        '',
        '| Feature | Status |',
        '| --- | --- |',
        '| GFM Table | Ready |',
        '',
        '- [x] Completed task (@alice)',
        '- [/] In progress task',
        '',
        'Inline math $E = mc^2$ and display math:',
        '',
        '$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$',
        '',
        '```rust',
        'fn main() {',
        '    println!("hello glint");',
        '}',
        '```',
        '',
        '```mermaid',
        'graph TD;',
        '  A[Edit] --> B[Render];',
        '```',
        '',
        '![Architecture Diagram](diagram.png)',
        '',
        'Unsafe links: [click](javascript:alert(1)) and <javascript:alert(1)> and [ok](https://example.com)',
        '',
        '<script>window.__glint_xss_ran = true;</script>',
        '',
      ].join('\n');

      fs.writeFileSync(path.join(docsDir, 'guide.md'), markdown, 'utf8');

      await page.goto(`${daemon.url}/p/docs/guide.md`);

      await expect(page.locator('#preview-path-label')).toHaveText('docs/guide.md');
      await expect(page.locator('#preview-kind-badge')).toHaveText('Markdown');
      await expect(page.locator('#preview-live-status')).toHaveText('Live');

      const article = page.locator('#preview-markdown-content');
      await expect(article.locator('h1.glint-doc-title')).toHaveText('Glint Preview Title');
      await expect(article.locator('.article-meta')).toContainText('by Jarred');
      await expect(article.locator('.article-tags .tag')).toHaveCount(2);
      await expect(article.locator('table th')).toHaveText(['Feature', 'Status']);
      await expect(article.locator('.glint-task')).toHaveCount(2);
      await expect(article.locator('.katex')).toHaveCount(2);
      await expect(article.locator('.code-block-wrapper pre code.hljs')).toBeVisible();
      await expect(article.locator('.code-lang-label')).toHaveText('rust');
      await expect(article.locator('.mermaid svg')).toBeVisible({ timeout: 15_000 });

      const imgLoaded = await article.locator('figure.image-figure img').evaluate((el) => {
        const img = el as HTMLImageElement;
        return img.complete && img.naturalWidth === 4;
      });
      expect(imgLoaded).toBe(true);

      const xssRan = await page.evaluate(
        () => (window as unknown as { __glint_xss_ran?: boolean }).__glint_xss_ran === true,
      );
      expect(xssRan).toBe(false);

      // Verify javascript: URIs in both Markdown links and autolinks are neutralized
      const linkHrefs = await article.locator('a').evaluateAll((els) =>
        els.map((el) => ({ text: el.textContent, href: el.getAttribute('href') })),
      );
      const clickLink = linkHrefs.find((l) => l.text === 'click');
      const autoLink = linkHrefs.find((l) => l.text === 'javascript:alert(1)');
      const safeLink = linkHrefs.find((l) => l.text === 'ok');
      expect(clickLink?.href).toBeNull();
      expect(autoLink?.href).toBeNull();
      expect(safeLink?.href).toBe('https://example.com');

      // Theme switching updates glint container attribute
      await page.selectOption('#preview-color-scheme', 'github-light');
      await expect(page.locator('#preview-markdown-wrap')).toHaveAttribute(
        'data-color-scheme',
        'github-light',
      );

      expect(pageErrors).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  test('sandboxes raw HTML previews without allow-same-origin and blocks parent, API, and WS access', async ({
    page,
  }) => {
    const daemon = await startPreviewDaemon();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    try {
      const originLiteral = JSON.stringify(daemon.url);
      const wsOriginLiteral = JSON.stringify(daemon.url.replace('http://', 'ws://'));
      const htmlDoc = `<!doctype html>
<html>
<body>
  <h1 id="sandbox-title">Sandboxed Demo</h1>
  <pre id="probe-results">pending</pre>
  <script>
    (async () => {
      const out = {
        origin: window.origin,
        parentBlocked: false,
        storageBlocked: false,
        sessionsFetchBlocked: false,
        settingsFetchBlocked: false,
        wsBlocked: false,
      };
      try {
        void window.parent.document.title;
      } catch (e) {
        out.parentBlocked = true;
      }
      try {
        void window.localStorage.getItem('x');
      } catch (e) {
        out.storageBlocked = true;
      }
      try {
        await fetch(${originLiteral} + '/api/sessions');
      } catch (e) {
        out.sessionsFetchBlocked = true;
      }
      try {
        await fetch(${originLiteral} + '/api/settings');
      } catch (e) {
        out.settingsFetchBlocked = true;
      }
      out.wsBlocked = await new Promise((resolve) => {
        try {
          const ws = new WebSocket(${wsOriginLiteral} + '/ws');
          ws.onopen = () => { ws.close(); resolve(false); };
          ws.onerror = () => resolve(true);
          ws.onclose = () => resolve(true);
          setTimeout(() => resolve(true), 2000);
        } catch (e) {
          resolve(true);
        }
      });
      window.__sandboxProbe = out;
      document.getElementById('probe-results').textContent = JSON.stringify(out);
    })();
  </script>
</body>
</html>`;

      fs.writeFileSync(path.join(daemon.workdir, 'demo.html'), htmlDoc, 'utf8');

      await page.goto(`${daemon.url}/p/demo.html`);

      const frameEl = page.locator('iframe#preview-html-frame');
      await expect(frameEl).toBeVisible();
      const sandboxAttr = await frameEl.getAttribute('sandbox');
      expect(sandboxAttr).toBe('allow-scripts');
      expect(sandboxAttr).not.toContain('allow-same-origin');
      expect(sandboxAttr).not.toContain('allow-top-navigation');

      const frame = page.frameLocator('#preview-html-frame');
      await expect(frame.locator('#sandbox-title')).toHaveText('Sandboxed Demo');
      await expect(frame.locator('#probe-results')).not.toHaveText('pending', {
        timeout: 10_000,
      });

      const probeText = await frame.locator('#probe-results').textContent();
      const probe = JSON.parse(probeText ?? '{}') as Record<string, unknown>;
      expect(probe).toEqual({
        origin: 'null',
        parentBlocked: true,
        storageBlocked: true,
        sessionsFetchBlocked: true,
        settingsFetchBlocked: true,
        wsBlocked: true,
      });

      expect(pageErrors).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  test('live-reloads Markdown and HTML previews on Neovim buffer edits and saves without losing scroll position', async ({
    context,
  }) => {
    const longBody = Array.from(
      { length: 60 },
      (_, idx) => `Paragraph ${idx + 1}: steady preview content line.`,
    ).join('\n\n');
    const daemon = await startPreviewDaemon({
      initialContent: `# Live Note\n\n${longBody}\n`,
    });

    const previewPage = await context.newPage();
    const editorPage = await context.newPage();

    try {
      const liveMdPath = path.join(daemon.workdir, 'live.md');
      const liveHtmlPath = path.join(daemon.workdir, 'live.html');
      fs.writeFileSync(liveMdPath, `# Live Note\n\n${longBody}\n`, 'utf8');
      fs.writeFileSync(
        liveHtmlPath,
        '<!doctype html><html><body><p id="msg">Initial HTML</p></body></html>\n',
        'utf8',
      );

      await previewPage.setViewportSize({ width: 900, height: 600 });
      await previewPage.goto(`${daemon.url}/p/live.md`);
      await expect(previewPage.locator('#preview-live-status')).toHaveText('Live');
      await expect(previewPage.locator('#preview-markdown-content h1')).toHaveText('Live Note');

      // Scroll down in the preview container so we can verify scroll preservation on live reload
      const scrolledTop = await previewPage.evaluate(() => {
        const body = document.getElementById('preview-body')!;
        body.scrollTop = 260;
        return body.scrollTop;
      });
      expect(scrolledTop).toBeGreaterThan(100);

      await openEditor(editorPage, daemon.url, { width: 900, height: 600 });

      // Open live.md in Neovim, edit the buffer (TextChanged / TextChangedI), and save (:w)
      await editorPage.keyboard.type(`:edit ${liveMdPath}`, { delay: 5 });
      await editorPage.keyboard.press('Enter');
      await editorPage.waitForFunction(() => {
        const w = window.__webnvim;
        return w?.getRowText(0).includes('# Live Note') ?? false;
      });

      await editorPage.keyboard.type('GoLive Unsaved Heading Line');
      await editorPage.keyboard.press('Escape');

      // Unsaved edit updates preview via debounced TextChanged/TextChangedI
      await expect(previewPage.locator('#preview-markdown-content')).toContainText(
        'Live Unsaved Heading Line',
        { timeout: 5_000 },
      );

      // Scroll position should remain preserved across live re-render
      const afterEditScroll = await previewPage.evaluate(
        () => document.getElementById('preview-body')!.scrollTop,
      );
      expect(Math.abs(afterEditScroll - scrolledTop)).toBeLessThan(20);

      // Append saved marker and write to disk
      await editorPage.keyboard.type('GoSaved Marker Line');
      await editorPage.keyboard.press('Escape');
      await editorPage.keyboard.type(':w', { delay: 10 });
      await editorPage.keyboard.press('Enter');

      await expect(previewPage.locator('#preview-markdown-content')).toContainText(
        'Saved Marker Line',
        { timeout: 5_000 },
      );

      // Now verify live reload for sandboxed HTML preview
      await previewPage.goto(`${daemon.url}/p/live.html`);
      await expect(previewPage.locator('#preview-live-status')).toHaveText('Live');
      await expect(previewPage.frameLocator('#preview-html-frame').locator('#msg')).toHaveText(
        'Initial HTML',
      );

      await editorPage.keyboard.type(`:edit ${liveHtmlPath}`, { delay: 5 });
      await editorPage.keyboard.press('Enter');
      await editorPage.waitForFunction(() => {
        const w = window.__webnvim;
        return w?.getRowText(0).includes('Initial HTML') ?? false;
      });
      await editorPage.keyboard.type(
        ':%s/Initial HTML/Updated Sandboxed HTML/ | w',
        { delay: 5 },
      );
      await editorPage.keyboard.press('Enter');

      await expect(previewPage.frameLocator('#preview-html-frame').locator('#msg')).toHaveText(
        'Updated Sandboxed HTML',
        { timeout: 5_000 },
      );
    } finally {
      await previewPage.close();
      await editorPage.close();
      await daemon.stop();
    }
  });

  test('renders 404 error state for missing files and rejects path traversal with 403', async ({
    page,
  }) => {
    const daemon = await startPreviewDaemon();
    try {
      await page.goto(`${daemon.url}/p/missing.md`);
      await expect(page.locator('#preview-error')).toBeVisible();
      await expect(page.locator('#preview-error')).toHaveAttribute('role', 'alert');
      await expect(page.locator('#preview-error')).toContainText('404');

      const traversalResp = await page.request.get(
        `${daemon.url}/api/preview/content?path=${encodeURIComponent('../secret.md')}`,
      );
      expect(traversalResp.status()).toBe(400);

      const pageTraversalResp = await page.request.get(`${daemon.url}/p/..%2Fsecret.md`);
      expect(pageTraversalResp.status()).toBe(400);

      const outsideResp = await page.request.get(
        `${daemon.url}/api/preview/content?path=${encodeURIComponent('/etc/passwd')}`,
      );
      expect(outsideResp.status()).toBe(403);
    } finally {
      await daemon.stop();
    }
  });

  test('ignores stale SSE fallback fetchPreviewContent that resolves after a newer SSE preview event', async ({
    page,
  }) => {
    const daemon = await startPreviewDaemon();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    try {
      const docsDir = path.join(daemon.workdir, 'docs');
      fs.mkdirSync(docsDir, { recursive: true });
      fs.writeFileSync(path.join(docsDir, 'guide.md'), '# Initial Guide\n', 'utf8');

      await installTestEventSource(page);

      let contentRequestCount = 0;
      let releaseStaleFetch!: () => void;
      const staleFetchGate = new Promise<void>((resolve) => {
        releaseStaleFetch = resolve;
      });
      let markStaleFetchStarted!: () => void;
      const staleFetchStarted = new Promise<void>((resolve) => {
        markStaleFetchStarted = resolve;
      });

      await page.route('**/api/preview/content*', async (route) => {
        contentRequestCount += 1;
        if (contentRequestCount === 1) {
          await route.continue();
          return;
        }
        markStaleFetchStarted();
        await staleFetchGate;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            path: 'stale-dir/old.md',
            kind: 'markdown',
            content: '# Stale Fallback Content\n\n![StalePic](pic.png)\n',
          }),
        });
      });

      await page.goto(`${daemon.url}/p/docs/guide.md`);
      await expect(page.locator('#preview-markdown-content h1')).toHaveText('Initial Guide');
      await expect(page.locator('#preview-live-status')).toHaveText('Live');

      // Trigger SSE event #1 without inline content -> starts slow fetchPreviewContent
      await page.evaluate(() => {
        const sources = (
          window as unknown as {
            __testEventSources: Array<{ dispatch: (t: string, d: unknown) => void }>;
          }
        ).__testEventSources;
        sources[sources.length - 1].dispatch('preview', {
          event: 'save',
          path: 'stale-dir/old.md',
          kind: 'markdown',
        });
      });
      await staleFetchStarted;

      // While stale fallback fetch is still in flight, deliver a newer SSE event with inline content
      await page.evaluate(() => {
        const sources = (
          window as unknown as {
            __testEventSources: Array<{ dispatch: (t: string, d: unknown) => void }>;
          }
        ).__testEventSources;
        sources[sources.length - 1].dispatch('preview', {
          event: 'edit',
          path: 'fresh-dir/new.md',
          kind: 'markdown',
          content: '# Fresh Inline Content\n\n![FreshPic](pic.png)\n',
        });
      });

      const article = page.locator('#preview-markdown-content');
      await expect(article.locator('h1')).toHaveText('Fresh Inline Content');
      await expect(article.locator('img[alt="FreshPic"]')).toHaveAttribute(
        'src',
        '/api/preview/asset?path=fresh-dir%2Fpic.png',
      );

      // Now let the older fallback fetch resolve and verify it does not overwrite DOM or currentDocPath
      releaseStaleFetch();
      await page.waitForTimeout(150);

      await expect(article.locator('h1')).toHaveText('Fresh Inline Content');
      await expect(article).not.toContainText('Stale Fallback Content');

      // Dispatch a subsequent inline event with empty path to verify currentDocPath stayed fresh-dir/new.md
      await page.evaluate(() => {
        const sources = (
          window as unknown as {
            __testEventSources: Array<{ dispatch: (t: string, d: unknown) => void }>;
          }
        ).__testEventSources;
        sources[sources.length - 1].dispatch('preview', {
          event: 'edit',
          path: '',
          kind: 'markdown',
          content: '# After Stale Check\n\n![AfterPic](pic.png)\n',
        });
      });

      await expect(article.locator('h1')).toHaveText('After Stale Check');
      await expect(article.locator('img[alt="AfterPic"]')).toHaveAttribute(
        'src',
        '/api/preview/asset?path=fresh-dir%2Fpic.png',
      );
      expect(pageErrors).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  test('renders citations with hidden hover cards, styled frontmatter/draft/embeds, and valid wiki-links', async ({
    page,
  }) => {
    const daemon = await startPreviewDaemon();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    try {
      const docsDir = path.join(daemon.workdir, 'docs');
      fs.mkdirSync(docsDir, { recursive: true });
      fs.writeFileSync(path.join(docsDir, 'cover.png'), TINY_PNG);

      const markdown = [
        '---',
        'draft: true',
        'image: cover.png',
        '---',
        '',
        '# Rich Glint Document',
        '',
        'Citation check [[#ref:einstein1905]] and wiki link [[my docs/100%done#sec?a=1|Target Note]].',
        '',
        '<div class="widget-host"><custom-widget>Embed body</custom-widget></div>',
        '',
        '## References',
        '',
        '- [ref:einstein1905] "On the Electrodynamics of Moving Bodies" Albert Einstein (1905) https://example.com/einstein',
        '',
      ].join('\n');

      fs.writeFileSync(path.join(docsDir, 'rich.md'), markdown, 'utf8');

      await page.goto(`${daemon.url}/p/docs/rich.md`);

      const article = page.locator('#preview-markdown-content');
      await expect(article.locator('h1.glint-doc-title')).toHaveText('Rich Glint Document');

      const featuredImg = article.locator('img.featured-image');
      await expect(featuredImg).toBeVisible();
      await expect(featuredImg).toHaveAttribute(
        'src',
        '/api/preview/asset?path=docs%2Fcover.png',
      );
      const featuredLoaded = await featuredImg.evaluate((el) => {
        const img = el as HTMLImageElement;
        return img.complete && img.naturalWidth === 4;
      });
      expect(featuredLoaded).toBe(true);

      const draftBadge = article.locator('.draft-badge');
      await expect(draftBadge).toBeVisible();
      await expect(draftBadge).toHaveText('Draft');
      const draftUpper = await draftBadge.evaluate(
        (el) => getComputedStyle(el).textTransform,
      );
      expect(draftUpper).toBe('uppercase');

      const citeCards = article.locator('.glint-cite-cards');
      await expect(citeCards).toHaveCount(1);
      await expect(citeCards).toBeHidden();
      const citeCardsDisplay = await citeCards.evaluate((el) => getComputedStyle(el).display);
      expect(citeCardsDisplay).toBe('none');

      const customEmbed = article.locator('iframe.glint-custom-embed');
      await expect(customEmbed).toBeVisible();
      const embedStyle = await customEmbed.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { borderTopStyle: cs.borderTopStyle, height: el.getBoundingClientRect().height };
      });
      expect(embedStyle.borderTopStyle).toBe('solid');
      expect(embedStyle.height).toBeGreaterThanOrEqual(200);

      const wikiLink = article.locator('a.internal-link');
      await expect(wikiLink).toHaveText('Target Note');
      await expect(wikiLink).toHaveAttribute(
        'href',
        '/p/my%20docs/100%25done%23sec%3Fa%3D1.md',
      );
      const wikiClasses = await wikiLink.getAttribute('class');
      expect(wikiClasses).not.toContain('broken-link');

      expect(pageErrors).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  test('closes EventSource on SPA navigation via Settings, browser Back, and Sessions without errors or leaked requests', async ({
    page,
  }) => {
    const daemon = await startPreviewDaemon();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    try {
      const docsDir = path.join(daemon.workdir, 'docs');
      fs.mkdirSync(docsDir, { recursive: true });
      fs.writeFileSync(path.join(docsDir, 'guide.md'), '# Navigation Guide\n', 'utf8');

      await installTestEventSource(page);

      let trackLeaks = false;
      const leakedPreviewRequests: string[] = [];
      page.on('request', (req) => {
        if (trackLeaks && req.url().includes('/api/preview/')) {
          leakedPreviewRequests.push(req.url());
        }
      });

      await page.goto(`${daemon.url}/p/docs/guide.md`);
      await expect(page.locator('#preview-markdown-content h1')).toHaveText('Navigation Guide');
      await expect(page.locator('#preview-live-status')).toHaveText('Live');

      const afterFirstOpen = await page.evaluate(() =>
        (
          window as unknown as {
            __testEventSources: Array<{
              url: string;
              readyState: number;
              closed: boolean;
              closeCalls: number;
            }>;
          }
        ).__testEventSources.map(({ url, readyState, closed, closeCalls }) => ({
          url,
          readyState,
          closed,
          closeCalls,
        })),
      );
      expect(afterFirstOpen).toHaveLength(1);
      expect(afterFirstOpen[0].url).toContain('/api/preview/events?path=docs%2Fguide.md');
      expect(afterFirstOpen[0].readyState).toBe(1);
      expect(afterFirstOpen[0].closed).toBe(false);

      // 1. Navigate to Settings via SPA link
      trackLeaks = true;
      await page.locator('a[data-link="true"][href="/settings"]').click();
      await expect(page.locator('#settings-form')).toBeVisible();
      expect(new URL(page.url()).pathname).toBe('/settings');

      const afterSettings = await page.evaluate(() =>
        (
          window as unknown as {
            __testEventSources: Array<{
              readyState: number;
              closed: boolean;
              closeCalls: number;
            }>;
          }
        ).__testEventSources.map(({ readyState, closed, closeCalls }) => ({
          readyState,
          closed,
          closeCalls,
        })),
      );
      expect(afterSettings).toHaveLength(1);
      expect(afterSettings[0]).toEqual({ readyState: 2, closed: true, closeCalls: 1 });
      expect(leakedPreviewRequests).toEqual([]);

      // 2. Navigate Back to /p/docs/guide.md via browser history
      trackLeaks = false;
      await page.goBack();
      await expect(page.locator('#preview-markdown-content h1')).toHaveText('Navigation Guide');
      await expect(page.locator('#preview-live-status')).toHaveText('Live');

      const afterBack = await page.evaluate(() =>
        (
          window as unknown as {
            __testEventSources: Array<{
              readyState: number;
              closed: boolean;
              closeCalls: number;
            }>;
          }
        ).__testEventSources.map(({ readyState, closed, closeCalls }) => ({
          readyState,
          closed,
          closeCalls,
        })),
      );
      expect(afterBack).toHaveLength(2);
      expect(afterBack[1]).toEqual({ readyState: 1, closed: false, closeCalls: 0 });

      // 3. Navigate to Sessions via SPA link
      trackLeaks = true;
      await page.locator('a[data-link="true"][href="/"]').click();
      await expect(page.locator('h1')).toHaveText('webnvim');
      expect(new URL(page.url()).pathname).toBe('/');

      const afterSessions = await page.evaluate(() =>
        (
          window as unknown as {
            __testEventSources: Array<{
              readyState: number;
              closed: boolean;
              closeCalls: number;
            }>;
          }
        ).__testEventSources.map(({ readyState, closed, closeCalls }) => ({
          readyState,
          closed,
          closeCalls,
        })),
      );
      expect(afterSessions).toHaveLength(2);
      expect(afterSessions[1]).toEqual({ readyState: 2, closed: true, closeCalls: 1 });
      expect(leakedPreviewRequests).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  test('sandboxes Markdown custom HTML embeds (<iframe> and <script>) with strict CSP and blocks window.parent and /api/*', async ({
    page,
  }) => {
    const daemon = await startPreviewDaemon();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const blockedApiRequests: string[] = [];
    page.on('request', (req) => {
      const pathname = new URL(req.url()).pathname;
      if (pathname === '/api/sessions' || pathname === '/api/settings') {
        blockedApiRequests.push(pathname);
      }
    });

    try {
      const docsDir = path.join(daemon.workdir, 'docs');
      fs.mkdirSync(docsDir, { recursive: true });

      const originLiteral = JSON.stringify(daemon.url);
      const markdown = [
        '# Embed Isolation Check',
        '',
        '<iframe title="nested-embed" srcdoc="<p>Nested frame</p>"></iframe>',
        '',
        '<div>',
        '<p id="embed-probe-status">pending</p>',
        '<script>',
        '  window.__glint_embed_xss_ran = true;',
        '  (async () => {',
        '    const out = {',
        '      origin: window.origin,',
        '      parentBlocked: false,',
        '      storageBlocked: false,',
        '      sessionsFetchBlocked: false,',
        '      settingsFetchBlocked: false,',
        '    };',
        '    try { void window.parent.document.title; } catch (e) { out.parentBlocked = true; }',
        '    try { void window.localStorage.getItem("x"); } catch (e) { out.storageBlocked = true; }',
        `    try { await fetch(${originLiteral} + "/api/sessions"); } catch (e) { out.sessionsFetchBlocked = true; }`,
        `    try { await fetch(${originLiteral} + "/api/settings"); } catch (e) { out.settingsFetchBlocked = true; }`,
        '    document.getElementById("embed-probe-status").textContent = JSON.stringify(out);',
        '  })();',
        '</script>',
        '</div>',
        '',
      ].join('\n');

      fs.writeFileSync(path.join(docsDir, 'embeds.md'), markdown, 'utf8');

      await page.goto(`${daemon.url}/p/docs/embeds.md`);

      const article = page.locator('#preview-markdown-content');
      await expect(article.locator('h1.glint-doc-title')).toHaveText('Embed Isolation Check');

      const outerScriptRan = await page.evaluate(
        () => (window as unknown as { __glint_embed_xss_ran?: boolean }).__glint_embed_xss_ran === true,
      );
      expect(outerScriptRan).toBe(false);

      const embeds = article.locator('iframe.glint-custom-embed');
      await expect(embeds).toHaveCount(2);

      for (let i = 0; i < 2; i += 1) {
        const frameEl = embeds.nth(i);
        const sandboxAttr = await frameEl.getAttribute('sandbox');
        expect(sandboxAttr).toContain('allow-scripts');
        expect(sandboxAttr).not.toContain('allow-same-origin');
        expect(sandboxAttr).not.toContain('allow-top-navigation');

        const srcdoc = await frameEl.getAttribute('srcdoc');
        expect(srcdoc).toContain('http-equiv="Content-Security-Policy"');
        expect(srcdoc).toContain("default-src 'none'");
        expect(srcdoc).toContain("connect-src https:");
        expect(srcdoc).toContain("object-src 'none'");
        expect(srcdoc).toContain("base-uri 'none'");
        expect(srcdoc).toContain("form-action 'none'");
      }

      const scriptEmbedFrame = article.locator('iframe.glint-custom-embed').nth(1).contentFrame();
      await expect(scriptEmbedFrame.locator('#embed-probe-status')).not.toHaveText('pending', {
        timeout: 10_000,
      });

      const probeText = await scriptEmbedFrame.locator('#embed-probe-status').textContent();
      const probe = JSON.parse(probeText ?? '{}') as Record<string, unknown>;
      expect(probe).toEqual({
        origin: 'null',
        parentBlocked: true,
        storageBlocked: true,
        sessionsFetchBlocked: true,
        settingsFetchBlocked: true,
      });

      expect(blockedApiRequests).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });
});

test('sanitizes and resolves frontmatter images and validates wiki-links cleanly', async () => {
  const resolved = renderMetadata(
    { image: 'cover.png', draft: true },
    { resolveAssetSrc: (src) => resolvePreviewRelativeAsset('docs/guide.md', src) },
  );
  expect(resolved).toContain('src="/api/preview/asset?path=docs%2Fcover.png"');
  expect(resolved).toContain('<div class="draft-badge">Draft</div>');

  expect(
    renderMetadata({ thumbnail: 'https://example.com/thumb.png' }),
  ).toContain('src="https://example.com/thumb.png"');
  expect(
    renderMetadata({ image: 'data:image/png;base64,AAAA' }),
  ).toContain('src="data:image/png;base64,AAAA"');
  expect(renderMetadata({ image: 'javascript:alert(1)' })).toBe('');
  expect(renderMetadata({ thumbnail: 'data:image/svg+xml,<svg></svg>' })).toBe('');
  expect(renderMetadata({ image: 42 as unknown as string, draft: true })).not.toContain('<img');

  const mdUnsafe = await renderMarkdown('---\nimage: javascript:alert(1)\n---\n\n# Safe Title\n');
  expect(mdUnsafe).not.toContain('featured-image');

  const mdUncheckedLinks = await renderMarkdown('See [[my docs/100%done#frag?q=1|Note]].');
  expect(mdUncheckedLinks).toContain('href="/p/my%20docs/100%25done%23frag%3Fq%3D1.md"');
  expect(mdUncheckedLinks).toContain('class="internal-link"');
  expect(mdUncheckedLinks).not.toContain('broken-link');

  const mdCheckedLinks = await renderMarkdown('[[exists]] and [[missing]]', {
    knownPaths: ['exists.md'],
  });
  expect(mdCheckedLinks).toContain('href="/p/exists.md" class="internal-link"');
  expect(mdCheckedLinks).toContain('href="/p/missing.md" class="internal-link broken-link"');

  const mdCleanPipeline = await renderMarkdown(
    '---\ntitle: Clean Doc\n---\n\n## Heading Anchor\n\nParagraph text.\n\n<div class="widget-host"><custom-widget>hi</custom-widget></div>\n',
  );
  expect(mdCleanPipeline).toContain('id="heading-anchor"');
  expect(mdCleanPipeline).toContain('class="heading-anchor"');
  expect(mdCleanPipeline).toContain('class="glint-custom-embed"');
  expect(mdCleanPipeline).toContain('srcdoc=');
  expect(mdCleanPipeline).not.toContain('data-glint-embed');
  expect(mdCleanPipeline).not.toContain('data-source-line');
  expect(mdCleanPipeline).not.toContain('data-section-line');
  expect(mdCleanPipeline).not.toContain('glint-section');
  expect(mdCleanPipeline).not.toMatch(/\bid="L\d+"/);
});
