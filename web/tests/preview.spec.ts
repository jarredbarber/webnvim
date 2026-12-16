import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { openEditor, startDaemon, type DaemonHandle, type DaemonOptions } from './helpers';
import { resolvePreviewRelativeAsset } from '../src/net/api';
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

test('matchRoute parses /p/<path> and resolvePreviewRelativeAsset preserves root containment', () => {
  expect(matchRoute('/p/readme.md')).toEqual({ kind: 'preview', filePath: 'readme.md' });
  expect(matchRoute('/p/docs/my%20guide.md')).toEqual({
    kind: 'preview',
    filePath: 'docs/my guide.md',
  });
  expect(matchRoute('/p')).toEqual({ kind: 'preview', filePath: '' });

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
});
