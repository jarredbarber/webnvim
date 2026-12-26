import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  openEditor,
  runChunk,
  runNvimCommand,
  runNvimLua,
  startDaemon,
  waitForCanvasText,
} from './helpers';

test('background revalidate: injected latency on focus and terminal output does not block input', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const file = path.join(daemon.workdir, 'note.txt');
    fs.writeFileSync(file, 'initial\n', 'utf8');

    let sawGzip = false;
    let revalidateCount = 0;
    const waiters: Array<() => void> = [];
    const releaseAll = (): void => {
      while (waiters.length > 0) waiters.shift()?.();
    };
    let holdNext = false;

    await page.route('**/api/fs/revalidate', async (route) => {
      revalidateCount += 1;
      if (route.request().headers()['content-encoding'] === 'gzip') {
        sawGzip = true;
      }
      if (holdNext) {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
      }
      await route.continue();
    });

    await openEditor(page, daemon.url, { openFile: false });
    await runNvimCommand(page, ':set autoread');
    await runNvimCommand(page, ':e note.txt');
    await waitForCanvasText(page, 'initial');

    // 1. Focus with held /api/fs/revalidate must NOT block editor input.
    holdNext = true;
    const countBeforeFocus = revalidateCount;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.poll(() => revalidateCount).toBeGreaterThan(countBeforeFocus);

    // Type while /api/fs/revalidate is still in flight.
    await page.keyboard.press('o');
    await page.keyboard.type('typed-during-focus-latency');
    await page.keyboard.press('Escape');
    await waitForCanvasText(page, 'typed-during-focus-latency', { timeout: 4_000 });
    expect(sawGzip).toBe(true);

    // Release focus check.
    holdNext = false;
    releaseAll();

    // 2. Terminal output with held /api/fs/revalidate must NOT block editor input.
    await runNvimCommand(page, ':enew!');
    holdNext = true;
    const countBeforeTerm = revalidateCount;
    await runNvimLua(
      page,
      `vim.fn.jobstart({ 'sh', '-c', 'for i in 1 2 3 4 5; do echo tick-$i; sleep 0.08; done' }, { pty = true })`,
    );
    await expect.poll(() => revalidateCount, { timeout: 10_000 }).toBeGreaterThan(countBeforeTerm);

    await page.keyboard.press('i');
    await page.keyboard.type('typed-during-terminal-latency');
    await page.keyboard.press('Escape');
    await waitForCanvasText(page, 'typed-during-terminal-latency', { timeout: 4_000 });

    holdNext = false;
    releaseAll();
  } finally {
    await daemon.stop();
  }
});

test('background revalidate: host command create/modify/delete are visible on exit, with plugin dir rule', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const modFile = path.join(daemon.workdir, 'mod.txt');
    const delFile = path.join(daemon.workdir, 'del.txt');
    const createdFile = path.join(daemon.workdir, 'created.txt');
    const pluginDir = path.join(daemon.workdir, '.local', 'share', 'nvim', 'site');
    fs.mkdirSync(pluginDir, { recursive: true });
    const pluginFile = path.join(pluginDir, 'plug.lua');
    fs.writeFileSync(modFile, 'before\n', 'utf8');
    fs.writeFileSync(delFile, 'remove-me\n', 'utf8');
    fs.writeFileSync(pluginFile, 'return 1\n', 'utf8');

    const sentClaimPaths: string[][] = [];
    await page.route('**/api/fs/revalidate', async (route) => {
      const req = route.request();
      const buf = req.postDataBuffer();
      if (buf) {
        const raw =
          req.headers()['content-encoding'] === 'gzip' ? zlib.gunzipSync(buf) : buf;
        const parsed = JSON.parse(raw.toString('utf8')) as { claims?: Array<{ path: string }> };
        sentClaimPaths.push((parsed.claims ?? []).map((c) => c.path));
      }
      await route.continue();
    });

    await openEditor(page, daemon.url, { openFile: false });

    const res = await runChunk<{
      created: string[];
      mod: string[];
      delStat: boolean;
      pluginAfterOutside: string[];
      pluginAfterInside: string[];
    }>(
      page,
      daemon,
      `
-- Prime cache for all files, including the missing one and the plugin file.
assert(vim.uv.fs_stat(${JSON.stringify(modFile)}) ~= nil)
assert(vim.uv.fs_stat(${JSON.stringify(delFile)}) ~= nil)
assert(vim.uv.fs_stat(${JSON.stringify(createdFile)}) == nil)
assert(vim.fn.readfile(${JSON.stringify(pluginFile)})[1] == 'return 1')

-- Run a command outside plugin dirs that creates, modifies, and deletes workspace files.
local r1 = vim.system({
  'sh', '-c',
  'printf "created-v1\\n" > created.txt && printf "after\\n" > mod.txt && rm -f del.txt'
}):wait()
assert(r1.code == 0)

local created = vim.fn.readfile(${JSON.stringify(createdFile)})
local mod = vim.fn.readfile(${JSON.stringify(modFile)})
local delStat = vim.uv.fs_stat(${JSON.stringify(delFile)}) ~= nil

-- Run a command whose argument names the plugin dir and modifies plug.lua.
local r2 = vim.system({
  'sh', '-c',
  'printf "return 2\\n" > "$1"', 'sh', ${JSON.stringify(pluginFile)}
}):wait()
assert(r2.code == 0)
local pluginAfterInside = vim.fn.readfile(${JSON.stringify(pluginFile)})

return {
  created = created,
  mod = mod,
  delStat = delStat,
  pluginAfterOutside = {},
  pluginAfterInside = pluginAfterInside,
}`,
    );

    expect(res.created).toEqual(['created-v1']);
    expect(res.mod).toEqual(['after']);
    expect(res.delStat).toBe(false);
    expect(res.pluginAfterInside).toEqual(['return 2']);

    // The first command's revalidation excluded pluginFile; the second included it.
    expect(sentClaimPaths.length).toBeGreaterThanOrEqual(2);
    expect(sentClaimPaths[0]).not.toContain(pluginFile);
    expect(sentClaimPaths[sentClaimPaths.length - 1]).toContain(pluginFile);
  } finally {
    await daemon.stop();
  }
});

test('background revalidate: local write or delete during an in-flight check is not undone by the reply', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const extFile = path.join(daemon.workdir, 'ext.txt');
    const writeFile = path.join(daemon.workdir, 'local_write.txt');
    const delFile = path.join(daemon.workdir, 'local_del.txt');
    fs.writeFileSync(extFile, 'ext-v1\n', 'utf8');
    fs.writeFileSync(writeFile, 'write-v1\n', 'utf8');
    fs.writeFileSync(delFile, 'del-v1\n', 'utf8');

    let responseFetched!: () => void;
    const responseFetchedPromise = new Promise<void>((r) => {
      responseFetched = r;
    });
    let releaseResponse!: () => void;
    const releaseResponsePromise = new Promise<void>((r) => {
      releaseResponse = r;
    });
    let interceptOnce = false;

    await page.route('**/api/fs/revalidate', async (route) => {
      if (!interceptOnce) {
        await route.continue();
        return;
      }
      interceptOnce = false;
      const resp = await route.fetch();
      const body = await resp.body();
      responseFetched();
      await releaseResponsePromise;
      await route.fulfill({ response: resp, body });
    });

    await openEditor(page, daemon.url, { openFile: false });

    // Prime cache with v1 stats for all three files.
    await runNvimLua(
      page,
      `assert(vim.uv.fs_stat(${JSON.stringify(extFile)}))
       assert(vim.uv.fs_stat(${JSON.stringify(writeFile)}))
       assert(vim.uv.fs_stat(${JSON.stringify(delFile)}))`,
    );

    // Edit all three externally on the host.
    const t2 = new Date(Date.now() + 10_000);
    for (const [f, content] of [
      [extFile, 'ext-v2\n'],
      [writeFile, 'host-v2-stale\n'],
      [delFile, 'host-del-v2-stale\n'],
    ] as const) {
      fs.writeFileSync(f, content, 'utf8');
      fs.utimesSync(f, t2, t2);
    }

    // Start focus revalidation and pause after the daemon computes the v1->v2 reply.
    interceptOnce = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await responseFetchedPromise;

    // While the reply is held in flight, perform a local write and a local delete in Neovim.
    await runNvimLua(
      page,
      `vim.fn.writefile({ 'local-v3-wins' }, ${JSON.stringify(writeFile)})
       assert(vim.uv.fs_stat(${JSON.stringify(writeFile)}).size == #'local-v3-wins\\n')
       assert(vim.uv.fs_unlink(${JSON.stringify(delFile)}))
       assert(vim.uv.fs_stat(${JSON.stringify(delFile)}) == nil)`,
    );

    // Release the stale v1->v2 reply!
    releaseResponse();

    // Wait for ext.txt to reflect ext-v2 (proving the reply was applied).
    await expect
      .poll(async () => {
        const out = await runChunk<{ ext: string[]; written: string[]; delExists: boolean }>(
          page,
          daemon,
          `return {
            ext = vim.fn.readfile(${JSON.stringify(extFile)}),
            written = vim.fn.readfile(${JSON.stringify(writeFile)}),
            delExists = vim.uv.fs_stat(${JSON.stringify(delFile)}) ~= nil,
          }`,
        );
        return out;
      })
      .toEqual({
        ext: ['ext-v2'],
        written: ['local-v3-wins'],
        delExists: false,
      });
  } finally {
    await daemon.stop();
  }
});

test('background revalidate: overlapping commands and background child after ProcessExit both see their files', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const f1 = path.join(daemon.workdir, 'overlap1.txt');
    const f2 = path.join(daemon.workdir, 'overlap2.txt');
    const bgFile = path.join(daemon.workdir, 'bg_after.txt');

    // Add slight latency to /api/fs/revalidate so job 2 exits while job 1's check is in flight.
    await page.route('**/api/fs/revalidate', async (route) => {
      await new Promise((r) => setTimeout(r, 150));
      await route.continue();
    });

    await openEditor(page, daemon.url, { openFile: false });

    const res = await runChunk<{
      j1SawF1: boolean;
      j2SawF1: boolean;
      j2SawF2: boolean;
      bgStdout: string;
      bgContent: string[];
    }>(
      page,
      daemon,
      `
-- Prime negative stats (ENOENT) in cache for all three paths.
assert(vim.uv.fs_stat(${JSON.stringify(f1)}) == nil)
assert(vim.uv.fs_stat(${JSON.stringify(f2)}) == nil)
assert(vim.uv.fs_stat(${JSON.stringify(bgFile)}) == nil)

local j1Done, j2Done = false, false
local j1SawF1, j2SawF1, j2SawF2 = false, false, false

vim.system({ 'sh', '-c', 'printf one > overlap1.txt' }, {}, function()
  vim.schedule(function()
    j1SawF1 = vim.uv.fs_stat(${JSON.stringify(f1)}) ~= nil
    j1Done = true
  end)
end)
vim.system({ 'sh', '-c', 'sleep 0.08; printf two > overlap2.txt' }, {}, function()
  vim.schedule(function()
    j2SawF1 = vim.uv.fs_stat(${JSON.stringify(f1)}) ~= nil
    j2SawF2 = vim.uv.fs_stat(${JSON.stringify(f2)}) ~= nil
    j2Done = true
  end)
end)

assert(vim.wait(10000, function() return j1Done and j2Done end, 20), 'overlapping jobs timed out')

-- Background child writes bg_after.txt AFTER the parent shell exits (PROC_PROCESS_EXIT),
-- while still holding stdout open until PROC_EXIT.
local bgDone = false
local bgStdout = ''
local bgContent = {}
vim.system({ 'sh', '-c', '(sleep 0.15; printf "from-bg\\n" > bg_after.txt; echo bg-done) &' }, { text = true }, function(out)
  vim.schedule(function()
    bgStdout = out.stdout or ''
    if vim.uv.fs_stat(${JSON.stringify(bgFile)}) then
      bgContent = vim.fn.readfile(${JSON.stringify(bgFile)})
    end
    bgDone = true
  end)
end)
assert(vim.wait(10000, function() return bgDone end, 20), 'background child job timed out')

return {
  j1SawF1 = j1SawF1,
  j2SawF1 = j2SawF1,
  j2SawF2 = j2SawF2,
  bgStdout = bgStdout,
  bgContent = bgContent,
}`,
    );

    expect(res.j1SawF1).toBe(true);
    expect(res.j2SawF1).toBe(true);
    expect(res.j2SawF2).toBe(true);
    expect(res.bgStdout.trim()).toBe('bg-done');
    expect(res.bgContent).toEqual(['from-bg']);
  } finally {
    await daemon.stop();
  }
});

test('background revalidate: connection loss during a check retains cache, releases exits, and retries cleanly', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const keepFile = path.join(daemon.workdir, 'keep.txt');
    const updatedFile = path.join(daemon.workdir, 'updated.txt');
    fs.writeFileSync(keepFile, 'keep-v1\n', 'utf8');
    fs.writeFileSync(updatedFile, 'old\n', 'utf8');

    let failCount = 1;
    let revalidateSucceeded = 0;
    let statRequestsForKeep = 0;

    await page.route('**/api/fs/stat**', async (route) => {
      if (route.request().url().includes('keep.txt')) {
        statRequestsForKeep += 1;
      }
      await route.continue();
    });

    await page.route('**/api/fs/revalidate', async (route) => {
      if (failCount > 0) {
        failCount -= 1;
        await route.fulfill({ status: 502, body: 'Bad Gateway' });
        return;
      }
      revalidateSucceeded += 1;
      await route.continue();
    });

    await openEditor(page, daemon.url, { openFile: false });

    // Prime cache for keep.txt and updated.txt.
    await runNvimLua(
      page,
      `assert(vim.uv.fs_stat(${JSON.stringify(keepFile)}))
       assert(vim.uv.fs_stat(${JSON.stringify(updatedFile)}))`,
    );
    const keepStatsBefore = statRequestsForKeep;

    // Run a command that updates updated.txt; the first /api/fs/revalidate fails with 502.
    // Exit must NOT wedge, and keep.txt must remain cached (no extra /api/fs/stat).
    const exitCode = await runChunk<number>(
      page,
      daemon,
      `
local res = vim.system({ 'sh', '-c', 'printf "fresh-after-retry\\n" > updated.txt' }):wait()
assert(vim.uv.fs_stat(${JSON.stringify(keepFile)}) ~= nil)
return res.code`,
    );
    expect(exitCode).toBe(0);
    expect(statRequestsForKeep).toBe(keepStatsBefore);

    // Wait for the automatic retry to succeed and update updated.txt in the cache!
    await expect.poll(() => revalidateSucceeded, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
    const lines = await runChunk<string[]>(
      page,
      daemon,
      `return vim.fn.readfile(${JSON.stringify(updatedFile)})`,
    );
    expect(lines).toEqual(['fresh-after-retry']);
  } finally {
    await daemon.stop();
  }
});
