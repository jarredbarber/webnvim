import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertMinTouchHeight,
  openEditor,
  startDaemon,
  waitForCanvasText,
  type DaemonHandle,
} from './helpers';

async function configureWorkspaceRoot(daemon: DaemonHandle): Promise<void> {
  const resp = await fetch(`${daemon.url}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      default_base_dir: daemon.workdir,
      ephemeral_ttl_secs: 1800,
    }),
  });
  expect(resp.ok).toBe(true);
}

test('Standalone /f/ and /f/<path> browser navigates breadcrumbs, fuzzy-searches, and opens files in new or existing sessions', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'DEFAULT_NOTE_LINE\n' });
  try {
    await configureWorkspaceRoot(daemon);

    fs.mkdirSync(path.join(daemon.workdir, 'src', 'ui'), { recursive: true });
    fs.mkdirSync(path.join(daemon.workdir, 'my folder'), { recursive: true });
    fs.mkdirSync(path.join(daemon.workdir, 'node_modules', 'ignored'), { recursive: true });
    fs.writeFileSync(path.join(daemon.workdir, 'src', 'ui', 'App.ts'), 'export const APP_TAG = 1;\n');
    fs.writeFileSync(
      path.join(daemon.workdir, 'my folder', 'space file.txt'),
      'SPACE_FILE_CONTENT\n',
    );
    fs.writeFileSync(
      path.join(daemon.workdir, 'node_modules', 'ignored', 'skip.js'),
      'should be skipped\n',
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(daemon.url);

    // Navigate from / landing page to /f/ via SPA link
    await page.locator('#nav-files-link').click();
    await expect(page).toHaveURL(/\/f\/?$/);

    // Verify >= 44px touch targets on tabs, breadcrumbs, and entries
    await assertMinTouchHeight(page.locator('.file-tab-btn'));
    await assertMinTouchHeight(page.locator('.file-breadcrumb-btn'));
    await assertMinTouchHeight(page.locator('.file-row'));

    // Directory drill-down and breadcrumb navigation
    await page.locator('.file-row-dir[data-entry-path="src"]').click();
    await expect(page).toHaveURL(/\/f\/src(\?|$)/);
    await page.locator('.file-row-dir[data-entry-path="src/ui"]').click();
    await expect(page).toHaveURL(/\/f\/src\/ui(\?|$)/);
    await expect(page.locator('.file-row-file[data-entry-path="src/ui/App.ts"]')).toBeVisible();

    // Direct navigation to /f/src/ui preserves directory view
    await page.reload();
    await expect(page.locator('.file-row-file[data-entry-path="src/ui/App.ts"]')).toBeVisible();

    // Click intermediate breadcrumb back to src, then root
    await page.locator('.file-breadcrumb-btn[data-breadcrumb-path="src"]').click();
    await expect(page).toHaveURL(/\/f\/src(\?|$)/);
    await page.locator('.file-breadcrumb-btn[data-breadcrumb-path=""]').click();
    await expect(page).toHaveURL(/\/f\/?(\?|$)/);

    // Fuzzy Find tab filters workspace files and ignores node_modules
    await page.locator('.file-tab-btn[data-tab="search"]').click();
    const searchInput = page.locator('#file-search-input');
    await expect(searchInput).toBeVisible();
    await assertMinTouchHeight(searchInput);

    await searchInput.fill('space');
    const searchPanel = page.locator('[data-panel="search"]');
    await expect(searchPanel).toHaveAttribute('data-search-state', 'ready');
    await expect(searchPanel).toHaveAttribute('data-search-query', 'space');
    const hitRow = searchPanel.locator('.file-row-file[data-entry-path="my folder/space file.txt"]');
    await expect(hitRow).toBeVisible();
    await expect(hitRow.locator('mark.file-search-match')).toHaveCount(1);
    await expect(searchPanel.locator('[data-entry-path*="node_modules"]')).toHaveCount(0);

    // Open in new Neovim session -> navigates to /s/:id with file loaded
    await hitRow.locator('.file-row-main').click();
    await expect(page).toHaveURL(/\/s\/s-/);
    await waitForCanvasText(page, 'SPACE_FILE_CONTENT');

    // Standalone /f/ can also :edit a file inside an existing session (default)
    await page.goto(`${daemon.url}/f/?session=default`);
    const appRow = page.locator('.file-row-file[data-entry-path="src/ui/App.ts"]');
    // Navigate via Fuzzy Find or directory
    await page.locator('.file-row-dir[data-entry-path="src"]').click();
    await page.locator('.file-row-dir[data-entry-path="src/ui"]').click();
    await expect(appRow).toBeVisible();
    await appRow.locator('.file-row-edit-btn').click();
    await expect(page).toHaveURL(/\/s\/default$/);
    await waitForCanvasText(page, 'APP_TAG');
  } finally {
    await daemon.stop();
  }
});

for (const viewport of [
  { name: 'mobile', width: 390, height: 844 },
  { name: 'desktop', width: 1280, height: 800 },
]) {
  test(`In-editor file drawer edits files, switches buffers, and spawns sessions (${viewport.name})`, async ({
    page,
  }) => {
    const daemon = await startDaemon({ initialContent: 'INITIAL_NOTE_TEXT\n' });
    try {
      await configureWorkspaceRoot(daemon);

      fs.mkdirSync(path.join(daemon.workdir, 'docs'), { recursive: true });
      fs.writeFileSync(
        path.join(daemon.workdir, 'docs', 'guide.md'),
        'GUIDE_MARKER_TEXT\n',
      );
      fs.writeFileSync(
        path.join(daemon.workdir, 'second.txt'),
        'SECOND_SESSION_TEXT\n',
      );

      await openEditor(page, daemon.url, {
        width: viewport.width,
        height: viewport.height,
        expectedText: 'INITIAL_NOTE_TEXT',
      });

      const drawerBtn =
        viewport.name === 'mobile'
          ? page.locator('#editor-sheet-pill')
          : page.locator('#editor-files-drawer-btn');
      if (viewport.name === 'mobile') {
        await assertMinTouchHeight(drawerBtn);
      } else {
        await expect(drawerBtn).toBeVisible();
        const box = await drawerBtn.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.height).toBeLessThanOrEqual(32);
        expect(box!.height).toBeGreaterThanOrEqual(24);
      }
      await drawerBtn.click();

      const drawer = page.locator('#editor-file-drawer');
      await expect(drawer).toBeVisible();
      await assertMinTouchHeight(drawer.locator('.file-tab-btn'));
      await assertMinTouchHeight(drawer.locator('#editor-file-drawer-close'));
      await assertMinTouchHeight(drawer.locator('.file-row'));

      // Switch to Fuzzy Find, ensure typing inside input does NOT mutate Neovim buffer
      await drawer.locator('.file-tab-btn[data-tab="search"]').click();
      const searchPanel = drawer.locator('[data-panel="search"]');
      const searchInput = drawer.locator('#file-search-input');
      await searchInput.fill('guide');
      await expect(searchPanel).toHaveAttribute('data-search-state', 'ready');
      await expect(searchPanel).toHaveAttribute('data-search-query', 'guide');

      const guideRow = searchPanel.locator('.file-row-file[data-entry-path="docs/guide.md"]');
      await expect(guideRow).toBeVisible();
      await expect(guideRow.locator('mark.file-search-match')).toHaveCount(1);
      await guideRow.locator('.file-row-main').click();

      // Drawer closes and active session loads docs/guide.md via :edit
      await expect(drawer).toBeHidden();
      await waitForCanvasText(page, 'GUIDE_MARKER_TEXT');

      // Reopen drawer -> Buffers tab lists both note.txt and docs/guide.md; switch back to note.txt
      await drawerBtn.click();
      await expect(drawer).toBeVisible();
      await drawer.locator('.file-tab-btn[data-tab="buffers"]').click();

      const guideBuf = drawer.locator('.buffer-row', { hasText: 'docs/guide.md' });
      const noteBuf = drawer.locator('.buffer-row', { hasText: 'note.txt' });
      await expect(guideBuf).toContainText('Current');
      await expect(noteBuf).toBeVisible();
      await assertMinTouchHeight(drawer.locator('.buffer-row'));

      await noteBuf.click();
      await expect(drawer).toBeHidden();
      await waitForCanvasText(page, 'INITIAL_NOTE_TEXT');

      // Open a file in a brand-new session from the drawer
      await drawerBtn.click();
      await drawer.locator('.file-tab-btn[data-tab="files"]').click();
      const secondRow = drawer.locator('.file-row-file[data-entry-path="second.txt"]');
      await expect(secondRow).toBeVisible();
      await assertMinTouchHeight(secondRow.locator('.file-row-new-btn'));
      await secondRow.locator('.file-row-new-btn').click();

      await expect(page).toHaveURL(/\/s\/s-/);
      await waitForCanvasText(page, 'SECOND_SESSION_TEXT');
    } finally {
      await daemon.stop();
    }
  });
}

test('Standalone /f/<path> shows an error banner for invalid traversal paths', async ({ page }) => {
  const daemon = await startDaemon();
  try {
    await configureWorkspaceRoot(daemon);
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(`${daemon.url}/f/..%2Foutside`);

    const errBanner = page.locator('.file-nav-error');
    await expect(errBanner).toBeVisible();
    await expect(errBanner).toHaveAttribute('role', 'alert');
    await expect(errBanner).toContainText('traversal');
  } finally {
    await daemon.stop();
  }
});

test('In-editor file drawer search aborts stale empty-query response and exposes settled search state before clicking', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'INITIAL_NOTE_TEXT\n' });
  try {
    await configureWorkspaceRoot(daemon);
    fs.mkdirSync(path.join(daemon.workdir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(daemon.workdir, 'docs', 'guide.md'), 'GUIDE_RACE_TEXT\n');

    let emptyQuerySeen = 0;
    let resolveEmptyQuery!: () => void;
    const emptyQueryReleased = new Promise<void>((resolve) => {
      resolveEmptyQuery = resolve;
    });

    await page.route('**/api/files/search**', async (route) => {
      const reqUrl = new URL(route.request().url());
      const q = reqUrl.searchParams.get('q') ?? '';
      if (q === '') {
        emptyQuerySeen += 1;
        await emptyQueryReleased;
      }
      await route.continue();
    });

    await openEditor(page, daemon.url, {
      width: 1280,
      height: 800,
      expectedText: 'INITIAL_NOTE_TEXT',
    });

    await page.locator('#editor-files-drawer-btn').click();
    const drawer = page.locator('#editor-file-drawer');
    await expect(drawer).toBeVisible();

    await drawer.locator('.file-tab-btn[data-tab="search"]').click();
    await expect.poll(() => emptyQuerySeen).toBe(1);

    const searchPanel = drawer.locator('[data-panel="search"]');
    const searchInput = drawer.locator('#file-search-input');
    await searchInput.fill('guide');
    await expect(searchPanel).toHaveAttribute('data-search-state', 'pending');

    // Release the stale q="" response while 'guide' is debouncing; it must be ignored/aborted
    resolveEmptyQuery();
    await page.waitForTimeout(30);
    await expect(searchPanel.locator('.file-row-file[data-entry-path="docs/guide.md"]')).toHaveCount(
      0,
    );

    // Wait for the debounced 'guide' search to settle
    await expect(searchPanel).toHaveAttribute('data-search-state', 'ready');
    await expect(searchPanel).toHaveAttribute('data-search-query', 'guide');

    const guideRow = searchPanel.locator('.file-row-file[data-entry-path="docs/guide.md"]');
    await expect(guideRow).toBeVisible();
    await expect(guideRow.locator('mark.file-search-match')).toHaveCount(1);
    await guideRow.locator('.file-row-main').click();

    await expect(drawer).toBeHidden();
    await waitForCanvasText(page, 'GUIDE_RACE_TEXT');
  } finally {
    await daemon.stop();
  }
});
