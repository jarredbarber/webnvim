import { expect, test } from '@playwright/test';
import { startDaemon } from './helpers';

test('LandingView removes #landing-status, validates empty rename, and cancels without persisting', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(daemon.url);

    const card = page.locator('[data-session-id="default"]');
    await expect(card).toBeVisible();
    await expect(page.locator('#landing-status')).toHaveCount(0);

    const initialTitle = ((await card.locator('.session-title').textContent()) ?? '').trim();
    expect(initialTitle.length).toBeGreaterThan(0);

    // Empty / whitespace-only rename shows validation error and keeps form open
    await card.locator('.session-rename-btn').click();
    const renameForm = card.locator('.session-rename-form');
    const renameInput = card.locator('.session-rename-input');
    await expect(renameForm).toBeVisible();
    await expect(renameInput).toHaveValue(initialTitle);

    await renameInput.fill('   ');
    await card.locator('.session-rename-save-btn').click();
    await expect(page.locator('#landing-error')).toBeVisible();
    await expect(page.locator('#landing-error')).toContainText('Session title must not be empty.');
    await expect(renameForm).toBeVisible();

    // Cancel restores normal card view without persisting edited input
    await renameInput.fill('Unsaved Rename Draft');
    await card.locator('.session-rename-cancel-btn').click();
    await expect(renameForm).toHaveCount(0);
    await expect(card.locator('.session-title')).toHaveText(initialTitle);

    await page.reload();
    await expect(page.locator('[data-session-id="default"] .session-title')).toHaveText(
      initialTitle,
    );
  } finally {
    await daemon.stop();
  }
});

test('LandingView Pin/Unpin toggle updates badge and button and persists across reload', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(daemon.url);

    const card = page.locator('[data-session-id="default"]');
    await expect(card).toBeVisible();
    await expect(card.locator('.session-pin-badge')).toHaveText('Ephemeral');
    await expect(card.locator('.session-pin-btn')).toHaveText('Pin');

    await card.locator('.session-pin-btn').click();
    await expect(card.locator('.session-pin-badge')).toHaveText('Pinned');
    await expect(card.locator('.session-pin-btn')).toHaveText('Unpin');

    await page.reload();
    const reloadedCard = page.locator('[data-session-id="default"]');
    await expect(reloadedCard.locator('.session-pin-badge')).toHaveText('Pinned');
    await expect(reloadedCard.locator('.session-pin-btn')).toHaveText('Unpin');

    await reloadedCard.locator('.session-pin-btn').click();
    await expect(reloadedCard.locator('.session-pin-badge')).toHaveText('Ephemeral');
    await expect(reloadedCard.locator('.session-pin-btn')).toHaveText('Pin');

    await page.reload();
    await expect(page.locator('[data-session-id="default"] .session-pin-badge')).toHaveText(
      'Ephemeral',
    );
  } finally {
    await daemon.stop();
  }
});

test('LandingView preserves card DOM identity across 2s polls, ignores stale out-of-order responses, and protects active rename input', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    await page.setViewportSize({ width: 1024, height: 700 });

    let holdNextPoll = false;
    let pollHeldResolve: (() => void) | null = null;
    let pollInterceptedResolve: (() => void) | null = null;
    let mockOutOfOrder = false;
    let requestIndex = 0;
    let releaseFirstRefresh: (() => void) | null = null;
    let firstRefreshStartedResolve: (() => void) | null = null;

    await page.route('**/api/sessions', async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue();
        return;
      }

      if (mockOutOfOrder) {
        requestIndex += 1;
        const idx = requestIndex;
        if (idx === 1) {
          firstRefreshStartedResolve?.();
          await new Promise<void>((resolve) => {
            releaseFirstRefresh = resolve;
          });
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify([
              {
                id: 'default',
                title: 'Stale Out-Of-Order Title',
                cwd: daemon.workdir,
                mode: 'normal',
                pid: 1,
                cols: 80,
                rows: 24,
                pinned: false,
                active: false,
                dirty: false,
                last_active_at: Date.now(),
              },
            ]),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([
            {
              id: 'default',
              title: 'Fresh Newer Title',
              cwd: daemon.workdir,
              mode: 'normal',
              pid: 1,
              cols: 80,
              rows: 24,
              pinned: false,
              active: false,
              dirty: false,
              last_active_at: Date.now(),
            },
          ]),
        });
        return;
      }

      if (holdNextPoll) {
        holdNextPoll = false;
        pollInterceptedResolve?.();
        await new Promise<void>((resolve) => {
          pollHeldResolve = resolve;
        });
      }

      await route.continue();
    });

    await page.goto(daemon.url);
    const card = page.locator('[data-session-id="default"]');
    await expect(card).toBeVisible();

    // 1. Unchanged 2-second poll tick preserves card DOM element identity
    await page.evaluate(() => {
      (window as unknown as { __cardBeforePoll: Element | null }).__cardBeforePoll =
        document.querySelector('[data-session-id="default"]');
    });
    const pollResponsePromise = page.waitForResponse(
      (res) => res.url().endsWith('/api/sessions') && res.request().method() === 'GET',
    );
    await pollResponsePromise;
    await page.waitForTimeout(50);
    const sameCardIdentity = await page.evaluate(
      () =>
        document.querySelector('[data-session-id="default"]') ===
        (window as unknown as { __cardBeforePoll: Element | null }).__cardBeforePoll,
    );
    expect(sameCardIdentity).toBe(true);

    // 2. Delayed in-flight background poll resolving while .session-rename-input is active does not clobber input or focus
    const pollIntercepted = new Promise<void>((resolve) => {
      pollInterceptedResolve = resolve;
    });
    holdNextPoll = true;
    await pollIntercepted;

    await card.locator('.session-rename-btn').click();
    const renameInput = card.locator('.session-rename-input');
    await expect(renameInput).toBeVisible();
    await renameInput.focus();
    await renameInput.fill('Typing During Delayed Poll');
    await expect(renameInput).toBeFocused();

    // Release the delayed in-flight poll that started before Rename was clicked
    const delayedResponseDone = page.waitForResponse(
      (res) => res.url().endsWith('/api/sessions') && res.request().method() === 'GET',
    );
    pollHeldResolve!();
    await delayedResponseDone;

    // Also wait past another 2s poll interval tick while editing
    await page.waitForTimeout(2_300);
    await expect(card.locator('.session-rename-form')).toBeVisible();
    await expect(renameInput).toHaveValue('Typing During Delayed Poll');
    await expect(renameInput).toBeFocused();

    // Cancel editing before testing monotonic sequence guard
    await card.locator('.session-rename-cancel-btn').click();
    await expect(card.locator('.session-rename-form')).toHaveCount(0);

    // 3. Monotonic request sequence guard ignores stale out-of-order response
    mockOutOfOrder = true;
    const firstRefreshStarted = new Promise<void>((resolve) => {
      firstRefreshStartedResolve = resolve;
    });
    await page.locator('#refresh-sessions-btn').click();
    await firstRefreshStarted;

    // Trigger a newer refresh that resolves immediately with Fresh Newer Title
    const secondRefreshDone = page.waitForResponse(
      (res) => res.url().endsWith('/api/sessions') && res.request().method() === 'GET',
    );
    await page.locator('#refresh-sessions-btn').click();
    await secondRefreshDone;
    await expect(card.locator('.session-title')).toHaveText('Fresh Newer Title');

    // Now resolve the older first refresh with Stale Out-Of-Order Title; it must be ignored
    releaseFirstRefresh!();
    await page.waitForTimeout(100);
    await expect(card.locator('.session-title')).toHaveText('Fresh Newer Title');
  } finally {
    await daemon.stop();
  }
});

test('LandingView re-enables saveBtn, pinBtn, and killBtn when post-mutation reload fails', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    await page.setViewportSize({ width: 1024, height: 700 });

    let failGetSessions = false;
    await page.route('**/api/sessions', async (route) => {
      if (route.request().method() === 'GET' && failGetSessions) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Simulated reload failure' }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto(daemon.url);
    const defaultCard = page.locator('[data-session-id="default"]');
    await expect(defaultCard).toBeVisible();

    // Create a second session for kill test
    await page.locator('#new-session-title').fill('Kill Target');
    await page.locator('#create-session-btn').click();
    const killTargetCard = page.locator('.session-card', { hasText: 'Kill Target' });
    await expect(killTargetCard).toBeVisible();
    const killTargetId = await killTargetCard.getAttribute('data-session-id');
    expect(killTargetId).toBeTruthy();

    // 1. Rename save succeeds, post-mutation reload fails -> saveBtn recovers enabled state
    await defaultCard.locator('.session-rename-btn').click();
    await defaultCard.locator('.session-rename-input').fill('Renamed Successfully');
    failGetSessions = true;
    await defaultCard.locator('.session-rename-save-btn').click();

    await expect(page.locator('#landing-error')).toBeVisible();
    await expect(page.locator('#landing-error')).toContainText('Simulated reload failure');
    await expect(defaultCard.locator('.session-rename-save-btn')).toBeEnabled();

    // Recover cleanly via Cancel + successful refresh
    failGetSessions = false;
    await defaultCard.locator('.session-rename-cancel-btn').click();
    await page.locator('#refresh-sessions-btn').click();
    await expect(defaultCard.locator('.session-title')).toHaveText('Renamed Successfully');

    // 2. Pin toggle succeeds, post-mutation reload fails -> pinBtn recovers enabled state
    failGetSessions = true;
    await defaultCard.locator('.session-pin-btn').click();
    await expect(page.locator('#landing-error')).toBeVisible();
    await expect(defaultCard.locator('.session-pin-btn')).toBeEnabled();

    failGetSessions = false;
    await page.locator('#refresh-sessions-btn').click();
    await expect(defaultCard.locator('.session-pin-badge')).toHaveText('Pinned');

    // 3. Kill succeeds, post-mutation reload fails -> killBtn recovers enabled state
    const targetCard = page.locator(`[data-session-id="${killTargetId}"]`);
    failGetSessions = true;
    await targetCard.locator('.session-kill-btn').click();
    await expect(page.locator('#landing-error')).toBeVisible();
    await expect(targetCard.locator('.session-kill-btn')).toBeEnabled();

    failGetSessions = false;
    await page.locator('#refresh-sessions-btn').click();
    await expect(page.locator(`[data-session-id="${killTargetId}"]`)).toHaveCount(0);
  } finally {
    await daemon.stop();
  }
});
