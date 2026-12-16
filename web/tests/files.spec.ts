import { expect, test, type Locator } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertMinTouchHeight,
  openEditor,
  startDaemon,
  waitForCanvasText,
  type DaemonHandle,
} from './helpers';

async function assertDenseRowHeight(locator: Locator, maxPx = 36, minPx = 24): Promise<void> {
  await expect(locator.first()).toBeVisible();
  const count = await locator.count();
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i += 1) {
    const item = locator.nth(i);
    await expect(item).toBeVisible();
    const box = await item.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.height).toBeGreaterThanOrEqual(minPx);
    expect(box!.height).toBeLessThanOrEqual(maxPx);
  }
}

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
      await assertMinTouchHeight(drawer.locator('#editor-file-drawer-close'));
      if (viewport.name === 'mobile') {
        await assertMinTouchHeight(drawer.locator('.file-tab-btn'));
        await assertMinTouchHeight(drawer.locator('.file-row'));
      } else {
        await assertDenseRowHeight(drawer.locator('.file-row'));
      }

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
      if (viewport.name === 'mobile') {
        await assertMinTouchHeight(drawer.locator('.buffer-row'));
      } else {
        await assertDenseRowHeight(drawer.locator('.buffer-row'));
      }

      await noteBuf.click();
      await expect(drawer).toBeHidden();
      await waitForCanvasText(page, 'INITIAL_NOTE_TEXT');

      // Open a file in a brand-new session from the drawer
      await drawerBtn.click();
      await drawer.locator('.file-tab-btn[data-tab="files"]').click();
      const secondRow = drawer.locator('.file-row-file[data-entry-path="second.txt"]');
      await expect(secondRow).toBeVisible();
      if (viewport.name === 'mobile') {
        await assertMinTouchHeight(secondRow.locator('.file-row-new-btn'));
      }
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

test('Standalone /f/ renders full-bleed monospace layout with dense desktop rows and >= 44px touch targets under hasTouch', async ({
  page,
  browser,
}) => {
  const daemon = await startDaemon({ initialContent: 'DEFAULT_NOTE_LINE\n' });
  try {
    await configureWorkspaceRoot(daemon);
    fs.mkdirSync(path.join(daemon.workdir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(daemon.workdir, 'alpha.txt'), 'ALPHA\n');
    fs.writeFileSync(path.join(daemon.workdir, 'src', 'main.ts'), 'export const x = 1;\n');

    // 1. Desktop fine-pointer: full-bleed monospace without settings-card/subtitle, dense <= 36px rows
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${daemon.url}/f/`);
    await expect(page.locator('.file-row').first()).toBeVisible();

    await expect(page.locator('.settings-card')).toHaveCount(0);
    await expect(page.locator('.landing-subtitle')).toHaveCount(0);

    const monoInfo = await page.evaluate(() => {
      const rootVar = getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim();
      const navEl = document.querySelector('.file-navigator') as HTMLElement;
      const navFont = getComputedStyle(navEl).fontFamily;
      return { rootVar, navFont };
    });
    expect(monoInfo.rootVar.length).toBeGreaterThan(0);
    expect(monoInfo.navFont.toLowerCase()).toMatch(/mono|consolas|menlo|courier/);

    await expect(page.locator('.file-row-dir[data-entry-path="src"]')).toContainText('src/');
    await assertDenseRowHeight(page.locator('.file-row'));

    // Buffers tab rows are also dense on desktop
    await page.locator('.file-tab-btn[data-tab="buffers"]').click();
    await assertDenseRowHeight(page.locator('.buffer-row'));

    // 2. Coarse-pointer touch context even at tablet width (820x1024): >= 44px touch targets
    const touchContext = await browser.newContext({
      hasTouch: true,
      viewport: { width: 820, height: 1024 },
    });
    try {
      const touchPage = await touchContext.newPage();
      await touchPage.goto(`${daemon.url}/f/`);
      await expect(touchPage.locator('.file-row').first()).toBeVisible();

      await assertMinTouchHeight(touchPage.locator('.file-tab-btn'));
      await assertMinTouchHeight(touchPage.locator('.file-breadcrumb-btn'));
      await assertMinTouchHeight(touchPage.locator('#file-target-session'));
      await assertMinTouchHeight(touchPage.locator('.file-row'));
      await assertMinTouchHeight(touchPage.locator('.file-row-edit-btn'));

      await touchPage.locator('.file-tab-btn[data-tab="buffers"]').click();
      await assertMinTouchHeight(touchPage.locator('.buffer-row'));

      await touchPage.locator('.file-tab-btn[data-tab="search"]').click();
      await assertMinTouchHeight(touchPage.locator('#file-search-input'));
    } finally {
      await touchContext.close();
    }
  } finally {
    await daemon.stop();
  }
});

test('Standalone /f/ supports keyboard navigation (j/k/Arrows, Enter/l, -/Backspace/h, /, Escape) without hijacking input focus', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'DEFAULT_NOTE_LINE\n' });
  try {
    await configureWorkspaceRoot(daemon);
    fs.mkdirSync(path.join(daemon.workdir, 'src', 'ui'), { recursive: true });
    fs.writeFileSync(path.join(daemon.workdir, 'alpha.txt'), 'ALPHA_CONTENT\n');
    fs.writeFileSync(path.join(daemon.workdir, 'src', 'ui', 'App.ts'), 'export const APP_TAG = 1;\n');
    fs.writeFileSync(path.join(daemon.workdir, 'zeta.txt'), 'ZETA_CONTENT\n');

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${daemon.url}/f/?session=default`);

    const rows = page.locator('[data-panel="files"] .file-row');
    // Sorted: src/ (dir), alpha.txt, note.txt, webnvim-settings.json, zeta.txt
    await expect(rows).toHaveCount(5);
    await expect(rows.nth(0)).toHaveClass(/is-selected/);
    await expect(rows.nth(0)).toHaveAttribute('data-entry-path', 'src');

    // j / ArrowDown / k / ArrowUp move .is-selected
    await page.keyboard.press('j');
    await expect(rows.nth(1)).toHaveClass(/is-selected/);
    await expect(rows.nth(0)).not.toHaveClass(/is-selected/);

    await page.keyboard.press('ArrowDown');
    await expect(rows.nth(2)).toHaveClass(/is-selected/);

    await page.keyboard.press('k');
    await expect(rows.nth(1)).toHaveClass(/is-selected/);

    await page.keyboard.press('ArrowUp');
    await expect(rows.nth(0)).toHaveClass(/is-selected/);

    // Enter opens directory src -> l opens directory src/ui -> - and h return to parent dirs
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/f\/src(\?|$)/);
    await expect(rows.nth(0)).toHaveAttribute('data-entry-path', 'src/ui');

    await page.keyboard.press('l');
    await expect(page).toHaveURL(/\/f\/src\/ui(\?|$)/);
    await expect(rows.nth(0)).toHaveAttribute('data-entry-path', 'src/ui/App.ts');

    await page.keyboard.press('-');
    await expect(page).toHaveURL(/\/f\/src(\?|$)/);

    await page.keyboard.press('h');
    await expect(page).toHaveURL(/\/f\/?(\?|$)/);

    // Backspace also navigates to parent directory
    await expect(rows.nth(0)).toHaveAttribute('data-entry-path', 'src');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/f\/src(\?|$)/);
    await page.keyboard.press('Backspace');
    await expect(page).toHaveURL(/\/f\/?(\?|$)/);

    // Hotkeys are NOT hijacked when focus is inside <select>
    const sessionSelect = page.locator('#file-target-session');
    await sessionSelect.focus();
    await expect(sessionSelect).toBeFocused();
    await page.keyboard.press('/');
    await expect(page.locator('.file-tab-btn[data-tab="files"]')).toHaveClass(/is-active/);
    await page.keyboard.press('l');
    await expect(page).toHaveURL(/\/f\/?(\?|$)/);
    await sessionSelect.evaluate((el) => (el as HTMLElement).blur());

    // / focuses #file-search-input; typing j/k/h/l/- inside input types normally; Escape clears then blurs
    await page.keyboard.press('/');
    const searchInput = page.locator('#file-search-input');
    const searchPanel = page.locator('[data-panel="search"]');
    await expect(page.locator('.file-tab-btn[data-tab="search"]')).toHaveClass(/is-active/);
    await expect(searchInput).toBeFocused();

    await page.keyboard.type('jkhl-');
    await expect(searchInput).toHaveValue('jkhl-');

    await page.keyboard.press('Escape');
    await expect(searchInput).toHaveValue('');
    await expect(searchInput).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(searchInput).not.toBeFocused();

    // / again -> type App -> Enter edits selected hit in target session (default)
    await page.keyboard.press('/');
    await expect(searchInput).toBeFocused();
    await searchInput.fill('App');
    await expect(searchPanel).toHaveAttribute('data-search-state', 'ready');
    await expect(searchPanel).toHaveAttribute('data-search-query', 'App');
    await expect(
      searchPanel.locator('.file-row-file[data-entry-path="src/ui/App.ts"]'),
    ).toHaveClass(/is-selected/);

    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/s\/default$/);
    await waitForCanvasText(page, 'APP_TAG');

    // When no target session exists, Enter spawns a new session for the selected file
    const delResp = await fetch(`${daemon.url}/api/sessions/default`, { method: 'DELETE' });
    expect(delResp.ok).toBe(true);

    await page.goto(`${daemon.url}/f/`);
    await expect(page.locator('#file-target-session')).toHaveValue('');
    const rootRows = page.locator('[data-panel="files"] .file-row');
    await expect(rootRows).toHaveCount(5);
    // Move selection to zeta.txt (index 4: src, alpha.txt, note.txt, webnvim-settings.json, zeta.txt)
    await page.keyboard.press('j');
    await page.keyboard.press('j');
    await page.keyboard.press('j');
    await page.keyboard.press('j');
    await expect(rootRows.nth(4)).toHaveAttribute('data-entry-path', 'zeta.txt');
    await expect(rootRows.nth(4)).toHaveClass(/is-selected/);

    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/s\/s-/);
    await waitForCanvasText(page, 'ZETA_CONTENT');
  } finally {
    await daemon.stop();
  }
});

test('In-editor file drawer Escape clears/blurs #file-search-input before closing drawer', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'DRAWER_ESCAPE_NOTE\n' });
  try {
    await configureWorkspaceRoot(daemon);
    fs.mkdirSync(path.join(daemon.workdir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(daemon.workdir, 'docs', 'guide.md'), 'GUIDE\n');

    await openEditor(page, daemon.url, {
      width: 1280,
      height: 800,
      expectedText: 'DRAWER_ESCAPE_NOTE',
    });

    await page.locator('#editor-files-drawer-btn').click();
    const drawer = page.locator('#editor-file-drawer');
    await expect(drawer).toBeVisible();

    await drawer.locator('.file-tab-btn[data-tab="search"]').click();
    const searchInput = drawer.locator('#file-search-input');
    await expect(searchInput).toBeFocused();

    await page.keyboard.type('guide');
    await expect(searchInput).toHaveValue('guide');

    // First Escape clears query without closing drawer
    await page.keyboard.press('Escape');
    await expect(drawer).toBeVisible();
    await expect(searchInput).toHaveValue('');
    await expect(searchInput).toBeFocused();

    // Second Escape blurs search input without closing drawer
    await page.keyboard.press('Escape');
    await expect(drawer).toBeVisible();
    await expect(searchInput).not.toBeFocused();

    // Third Escape (now outside search input) closes drawer cleanly
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
  } finally {
    await daemon.stop();
  }
});

test('In-editor drawer reuses SWR cache across quick reopen/tab switches and forces reload on explicit Refresh', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'SWR_DRAWER_TEST\n' });
  try {
    await configureWorkspaceRoot(daemon);
    fs.writeFileSync(path.join(daemon.workdir, 'alpha.txt'), 'ALPHA\n');

    await openEditor(page, daemon.url, {
      width: 1280,
      height: 800,
      expectedText: 'SWR_DRAWER_TEST',
    });

    let filesRequests = 0;
    let bufferRequests = 0;
    let sessionRequests = 0;
    page.on('request', (req) => {
      const pathname = new URL(req.url()).pathname;
      if (pathname === '/api/files') filesRequests += 1;
      else if (pathname.endsWith('/buffers')) bufferRequests += 1;
      else if (pathname === '/api/sessions') sessionRequests += 1;
    });

    const drawerBtn = page.locator('#editor-files-drawer-btn');
    const drawer = page.locator('#editor-file-drawer');
    const alphaRow = drawer.locator('.file-row-file[data-entry-path="alpha.txt"]');

    // 1. First drawer open fetches files and sessions once
    await drawerBtn.click();
    await expect(drawer).toBeVisible();
    await expect(alphaRow).toBeVisible();
    expect(filesRequests).toBe(1);
    const sessionsAfterFirstOpen = sessionRequests;

    // 2. Switch to Buffers tab and back to Files tab within SWR window:
    //    existing Files rows remain rendered without wiping to "Loading files..." or refetching
    await drawer.locator('.file-tab-btn[data-tab="buffers"]').click();
    await expect(drawer.locator('.buffer-row').first()).toBeVisible();
    expect(bufferRequests).toBe(1);

    await drawer.locator('.file-tab-btn[data-tab="files"]').click();
    await expect(alphaRow).toBeVisible();
    expect(filesRequests).toBe(1);

    // 3. Close and immediately reopen drawer within SWR window -> skips redundant /api/files and /api/sessions
    await drawer.locator('#editor-file-drawer-close').click();
    await expect(drawer).toBeHidden();
    await drawerBtn.click();
    await expect(drawer).toBeVisible();
    await expect(alphaRow).toBeVisible();
    expect(filesRequests).toBe(1);
    expect(sessionRequests).toBe(sessionsAfterFirstOpen);

    // 4. Explicit Refresh button on Buffers tab always issues a fresh request while keeping rows visible
    await drawer.locator('.file-tab-btn[data-tab="buffers"]').click();
    await expect(drawer.locator('.buffer-row').first()).toBeVisible();
    expect(bufferRequests).toBe(1);
    await drawer.locator('.file-refresh-btn').click();
    await expect.poll(() => bufferRequests).toBe(2);
    await expect(drawer.locator('.buffer-row').first()).toBeVisible();

    // 5. Navigating dir A -> failing/aborted dir B -> dir A within 2s SWR window
    //    must invalidate cleared cache and re-render dir A instead of getting stuck on Loading/empty
    fs.mkdirSync(path.join(daemon.workdir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(daemon.workdir, 'sub', 'inside.txt'), 'INSIDE\n');
    await drawer.locator('.file-tab-btn[data-tab="files"]').click();
    // Wait past 2s SWR TTL and reopen drawer so 'sub/' appears
    await drawer.locator('#editor-file-drawer-close').click();
    await page.waitForTimeout(2100);
    await drawerBtn.click();
    const subDirBtn = drawer.locator('.file-row-dir[data-entry-path="sub"]');
    await expect(subDirBtn).toBeVisible();

    let failSubOnce = true;
    await page.route('**/api/files?path=sub', async (route) => {
      if (failSubOnce) {
        failSubOnce = false;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'simulated directory error' }),
        });
        return;
      }
      await route.continue();
    });

    await subDirBtn.click();
    await expect(drawer.locator('.file-nav-error')).toContainText('simulated directory error');

    // Immediately click root breadcrumb back to '' within 2s SWR window -> alpha.txt must reload and render
    const rootCrumb = drawer.locator('.file-breadcrumb-btn[data-breadcrumb-path=""]');
    await rootCrumb.click();
    await expect(alphaRow).toBeVisible();
    await expect(drawer.locator('.file-nav-error')).toBeHidden();
  } finally {
    await daemon.stop();
  }
});

test('Standalone /f/ keeps keyboard .is-selected and Enter activation in sync across SWR tab switches', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'SWR_SELECTION_NOTE\n' });
  try {
    await configureWorkspaceRoot(daemon);
    fs.mkdirSync(path.join(daemon.workdir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(daemon.workdir, 'alpha.txt'), 'ALPHA_CONTENT\n');
    fs.writeFileSync(path.join(daemon.workdir, 'src', 'nested.txt'), 'NESTED_CONTENT\n');
    fs.writeFileSync(path.join(daemon.workdir, 'zeta.txt'), 'ZETA_SWR_CONTENT\n');

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${daemon.url}/f/?session=default`);

    const filesPanel = page.locator('[data-panel="files"]');
    const filesRows = filesPanel.locator('.file-row');
    // Sorted: src/, alpha.txt, note.txt, webnvim-settings.json, zeta.txt
    await expect(filesRows).toHaveCount(5);
    await expect(filesRows.nth(0)).toHaveClass(/is-selected/);

    // Move selection to zeta.txt (index 4)
    await page.keyboard.press('j');
    await page.keyboard.press('j');
    await page.keyboard.press('j');
    await page.keyboard.press('j');
    await expect(filesRows.nth(4)).toHaveAttribute('data-entry-path', 'zeta.txt');
    await expect(filesRows.nth(4)).toHaveClass(/is-selected/);

    // Switch to Buffers, then back to Files within 2s SWR cache window
    await page.locator('.file-tab-btn[data-tab="buffers"]').click();
    const bufferRows = page.locator('[data-panel="buffers"] .buffer-row');
    await expect(bufferRows.first()).toBeVisible();
    await expect(bufferRows.first()).toHaveClass(/is-selected/);

    await page.locator('.file-tab-btn[data-tab="files"]').click();
    await expect(filesPanel.locator('.file-row.is-selected')).toHaveCount(1);
    await expect(filesRows.nth(4)).toHaveClass(/is-selected/);

    // k/j should step relative to row 4 (zeta.txt), not row 0
    await page.keyboard.press('k');
    await expect(filesRows.nth(3)).toHaveClass(/is-selected/);
    await page.keyboard.press('j');
    await expect(filesRows.nth(4)).toHaveClass(/is-selected/);

    // Switch to Search and back to Files within 2s SWR cache window, then press Enter directly
    await page.locator('.file-tab-btn[data-tab="search"]').click();
    const searchPanel = page.locator('[data-panel="search"]');
    await expect(searchPanel).toHaveAttribute('data-search-state', 'ready');

    await page.locator('.file-tab-btn[data-tab="files"]').click();
    await expect(filesRows.nth(4)).toHaveClass(/is-selected/);

    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/s\/default$/);
    await waitForCanvasText(page, 'ZETA_SWR_CONTENT');
  } finally {
    await daemon.stop();
  }
});

test('Standalone /f/?session=<id> Settings link preserves ?session= and Back to Editor works', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'SETTINGS_LINK_NOTE\n' });
  try {
    await configureWorkspaceRoot(daemon);
    const createResp = await fetch(`${daemon.url}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Secondary' }),
    });
    expect(createResp.ok).toBe(true);
    const created = (await createResp.json()) as { id: string };

    await page.setViewportSize({ width: 1280, height: 800 });

    // Without ?session=, Settings link goes to /settings
    await page.goto(`${daemon.url}/f/`);
    await expect(page.locator('#nav-settings-link')).toHaveAttribute('href', '/settings');

    // With ?session=default, Settings link preserves ?session=default and Back to Editor returns to /s/default
    await page.goto(`${daemon.url}/f/?session=default`);
    const settingsLink = page.locator('#nav-settings-link');
    await expect(settingsLink).toHaveAttribute('href', '/settings?session=default');
    await settingsLink.click();

    await expect(page).toHaveURL(/\/settings\?session=default$/);
    const backEditorLink = page.locator('#nav-back-editor-link');
    await expect(backEditorLink).toBeVisible();
    await expect(backEditorLink).toHaveText('Back to Editor');
    await expect(backEditorLink).toHaveAttribute('href', '/s/default');
    await backEditorLink.click();

    await expect(page).toHaveURL(/\/s\/default$/);
    await waitForCanvasText(page, 'SETTINGS_LINK_NOTE');

    // Changing #file-target-session on /f/ keeps #nav-settings-link ?session= in sync
    await page.goto(`${daemon.url}/f/?session=default`);
    const sessionSelect = page.locator('#file-target-session');
    await expect(sessionSelect.locator(`option[value="${created.id}"]`)).toHaveCount(1);
    await sessionSelect.selectOption(created.id);
    await expect(settingsLink).toHaveAttribute(
      'href',
      `/settings?session=${encodeURIComponent(created.id)}`,
    );
    await settingsLink.click();
    await expect(page).toHaveURL(new RegExp(`/settings\\?session=${created.id}$`));
    await expect(page.locator('#nav-back-editor-link')).toHaveAttribute(
      'href',
      `/s/${encodeURIComponent(created.id)}`,
    );
  } finally {
    await daemon.stop();
  }
});
