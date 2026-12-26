/** `:w` with default options: no request and no failure can remove, empty or truncate the file. */
import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import {
  openEditor,
  runNvimCommand,
  runNvimLua,
  startDaemon,
  waitForCanvasText,
  type DaemonHandle,
} from './helpers';

type Fault = '500' | 'abort';

interface SaveProxy {
  url: string;
  /** `METHOD /api/fs/route name` of each request, in order. */
  log: string[];
  /** Makes the next `count` writes fail before they reach the daemon. Backups (`name~`) pass. */
  failWrites: (fault: Fault, count?: number, after?: number) => void;
  /** Makes each chmod of the file fail. */
  failChmod: boolean;
  /** Fails each read of the file from now on. */
  failReads: boolean;
  /** Run before a request for the file is forwarded, while Neovim waits for the response. */
  beforeRead?: () => Promise<void>;
  beforeWrite?: () => Promise<void>;
  /** Forwards the next write, then answers it with an error. */
  loseResponse: boolean;
  /** Replaces the first inode number with the second one in each response. */
  fakeIno?: [number, number];
  close: () => Promise<void>;
}

async function startSaveProxy(targetUrl: string): Promise<SaveProxy> {
  const target = new URL(targetUrl);
  const upstreamAddr = { hostname: target.hostname, port: Number(target.port) };
  const sockets = new Set<net.Socket>();
  const log: string[] = [];
  let fault: Fault = '500';
  let faults = 0;
  let passes = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', targetUrl);
    const route = url.pathname;
    const file = path.basename(url.searchParams.get('path') ?? '');
    const isBackup = file.endsWith('~');
    if (route.startsWith('/api/fs/')) log.push(`${req.method} ${route} ${file}`.trim());
    const reject = (status: number, errno: string): void => {
      req.resume();
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errno, error: 'simulated failure' }));
    };
    if (route === '/api/fs/chmod' && result.failChmod) return reject(403, 'EPERM');
    if (route === '/api/fs/read' && result.failReads && !isBackup) return reject(500, 'EIO');
    if (route === '/api/fs/read' && !isBackup) await result.beforeRead?.();
    if (route === '/api/fs/write' && !isBackup) await result.beforeWrite?.();
    if (route === '/api/fs/write' && !isBackup && faults > 0 && passes-- <= 0) {
      faults -= 1;
      if (fault === 'abort') {
        req.socket.destroy();
        return;
      }
      return reject(500, 'EIO');
    }
    // A rewrite needs a body that is not compressed.
    if (result.fakeIno) delete req.headers['accept-encoding'];
    const upstream = http.request(
      { ...upstreamAddr, path: req.url, method: req.method, headers: req.headers },
      (up) => {
        if (route === '/api/fs/write' && result.loseResponse) {
          result.loseResponse = false;
          up.resume();
          up.on('end', () => reject(500, 'EIO'));
          return;
        }
        const fake = result.fakeIno;
        if (!fake) {
          res.writeHead(up.statusCode ?? 500, up.headers);
          up.pipe(res);
          return;
        }
        const chunks: Buffer[] = [];
        up.on('data', (chunk: Buffer) => chunks.push(chunk));
        up.on('end', () => {
          const body = Buffer.concat(chunks).toString('latin1');
          const { 'content-length': _, 'transfer-encoding': __, ...headers } = up.headers;
          res.writeHead(up.statusCode ?? 500, headers);
          res.end(body.replaceAll(`"ino":${fake[0]},`, `"ino":${fake[1]},`), 'latin1');
        });
      },
    );
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  server.on('upgrade', (req, client, head) => {
    const upstream = net.connect(upstreamAddr.port, upstreamAddr.hostname, () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    sockets.add(client as net.Socket).add(upstream);
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const result: SaveProxy = {
    failChmod: false,
    failReads: false,
    loseResponse: false,
    url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    log,
    failWrites(kind, count = Number.POSITIVE_INFINITY, after = 0) {
      fault = kind;
      passes = after;
      faults = count;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  return result;
}

async function withEditor(
  page: Page,
  run: (daemon: DaemonHandle, proxy: SaveProxy) => Promise<void>,
  setup?: (workdir: string) => void,
): Promise<void> {
  const daemon = await startDaemon({ initialContent: 'old content\n' });
  const proxy = await startSaveProxy(daemon.url);
  try {
    setup?.(daemon.workdir);
    await openEditor(page, proxy.url, { openFile: false });
    // A swap file is a host file, and these tests count the requests of a write.
    await runNvimLua(page, 'vim.o.swapfile = false');
    await run(daemon, proxy);
  } finally {
    await proxy.close();
    await daemon.stop();
  }
}

let step = 0;

/** Runs Lua that returns a string, and waits until the screen shows that string. */
async function expectLua(page: Page, body: string, expected: string): Promise<void> {
  step += 1;
  await runNvimLua(page, `vim.g._r = (function() ${body} end)()`);
  await runNvimCommand(page, `:echo 'R${step}=' .. g:_r`);
  await waitForCanvasText(page, `R${step}=${expected}`);
}

async function editWith(page: Page, file: string, text: string): Promise<void> {
  await runNvimCommand(page, `:edit ${file}`);
  await expectLua(page, `return vim.fn.expand('%:t')`, path.basename(file));
  await runNvimLua(page, `vim.api.nvim_buf_set_lines(0, 0, -1, false, { '${text}' })`);
}

/** Writes and returns `ok|<modified>` or `<error code>|<modified>`. */
const WRITE = (cmd: string): string =>
  `local ok, err = pcall(vim.cmd, 'silent ${cmd}'); ` +
  `return (ok and 'ok' or tostring(err):match('E%d+') or 'err') .. '|' .. tostring(vim.bo.modified)`;

const mode = (file: string): number => fs.statSync(file).mode & 0o7777;
const read = (file: string): string => fs.readFileSync(file, 'utf8');
const leftovers = (dir: string): string[] =>
  fs.readdirSync(dir).filter((name) => name.endsWith('~') || name.startsWith('.tmp'));
/** Requests that can remove or empty a file. A backup (`name~`) may be created and removed. */
const BACKUP = '.wnv~';
const DESTRUCTIVE = /\/api\/fs\/(rename|unlink|truncate|mknod|rmdir) .*[^~]$/;
const isTargetWrite = (request: string): boolean => /\/api\/fs\/write .*[^~]$/.test(request);
/** A failed save may leave the backup, which then holds the old content. */
function expectOnlyGoodBackups(dir: string): void {
  for (const name of leftovers(dir)) expect(read(path.join(dir, name)), name).toBe('old content\n');
}

test('E2E: :w of an existing file never removes or empties it', async ({
  page,
}) => {
  await withEditor(page, async (daemon, proxy) => {
    await editWith(page, 'note.txt', 'new content');
    proxy.log.length = 0;
    await expectLua(page, WRITE('write'), 'ok|false');
    console.log(`:w requests (${proxy.log.length}):\n${proxy.log.join('\n')}`);
    expect(read(daemon.targetFile)).toBe('new content\n');
    expect(proxy.log.filter((r) => DESTRUCTIVE.test(r))).toEqual([]);
    expect(proxy.log.filter(isTargetWrite)).toHaveLength(1);
    expect(proxy.log.length).toBeLessThanOrEqual(5);
    expect(leftovers(daemon.workdir)).toEqual([]);
  });
});

test('E2E: request counts of :w for a symlink and a hard link', async ({ page }) => {
  await withEditor(page, async (daemon, proxy) => {
    fs.symlinkSync('note.txt', path.join(daemon.workdir, 'sym.txt'));
    fs.writeFileSync(path.join(daemon.workdir, 'a.txt'), 'a\n');
    fs.linkSync(path.join(daemon.workdir, 'a.txt'), path.join(daemon.workdir, 'hard.txt'));
    for (const name of ['sym.txt', 'hard.txt']) {
      await editWith(page, name, 'new content');
      proxy.log.length = 0;
      await expectLua(page, WRITE('write'), 'ok|false');
      console.log(`${name} :w requests (${proxy.log.length}):\n${proxy.log.join('\n')}`);
      // The link itself costs a `readlink` and the `stat` of its target.
      expect(proxy.log.length, name).toBeLessThanOrEqual(name === 'sym.txt' ? 7 : 5);
      // Sent only if the write asked the daemon for the host copy.
      expect(proxy.log).toContain(`DELETE /api/fs/unlink ${name}${BACKUP}`);
    }
  });
});

for (const kind of ['plain', 'symlink', 'hardlink'] as const) {
  test(`E2E: a failed or aborted write of a ${kind} file keeps the old content and the links`, async ({
    page,
  }) => {
    await withEditor(page, async (daemon, proxy) => {
      const real = daemon.targetFile;
      const other = path.join(daemon.workdir, 'other.txt');
      if (kind === 'symlink') fs.symlinkSync('note.txt', other);
      if (kind === 'hardlink') fs.linkSync(real, other);
      const ino = fs.statSync(real).ino;
      await editWith(page, kind === 'plain' ? 'note.txt' : 'other.txt', 'new content');

      for (const fault of ['500', 'abort'] as const) {
        proxy.failWrites(fault);
        proxy.log.length = 0;
        await expectLua(page, WRITE('write'), 'E512|true');
        expect(read(real), fault).toBe('old content\n');
        expect(fs.statSync(real).ino, fault).toBe(ino);
        expect(proxy.log.filter((r) => DESTRUCTIVE.test(r))).toEqual([]);
        expectOnlyGoodBackups(daemon.workdir);
      }

      proxy.failWrites('500', 0);
      await expectLua(page, WRITE('write'), 'ok|false');
      expect(read(real)).toBe('new content\n');
      if (kind === 'hardlink') expect(fs.statSync(real).ino).toBe(ino);
      if (kind === 'symlink') expect(fs.readlinkSync(other)).toBe('note.txt');
      if (kind === 'hardlink') expect(fs.statSync(other).ino).toBe(fs.statSync(real).ino);
      if (kind !== 'plain') expect(read(other)).toBe('new content\n');
    });
  });
}

// Only a 500: Chromium itself resends a request when a reused connection resets.
test('E2E: old swap files cost one listing, not one stat each', async ({ page }) => {
  await withEditor(page, async ({ workdir }, proxy) => {
    const dir = path.join(workdir, 'swaps');
    const name = workdir.replaceAll('/', '%');
    fs.mkdirSync(dir);
    for (const ext of 'ponmlkjihgfedcb') fs.writeFileSync(path.join(dir, `${name}.sw${ext}`), '');
    await runNvimLua(page, `vim.o.directory = '${dir}//'; vim.o.swapfile = true`);
    await runNvimCommand(page, ':enew');
    proxy.log.length = 0;
    await runNvimLua(page, `vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'x' })`);
    await expect.poll(() => fs.existsSync(path.join(dir, `${name}.swa`))).toBe(true);
    const stats = proxy.log.filter((line) => line.startsWith('GET /api/fs/stat %'));
    expect(stats.length, proxy.log.join('\n')).toBeLessThanOrEqual(1);
  });
});

test('E2E: a write that fails once is reported and not sent again', async ({ page }) => {
  await withEditor(page, async (daemon, proxy) => {
    await editWith(page, 'note.txt', 'new content');
    proxy.failWrites('500', 1);
    proxy.log.length = 0;
    await expectLua(page, WRITE('write'), 'E512|true');
    // The write, then Neovim's restore from the backup. The failed write is not sent again.
    expect(proxy.log.filter(isTargetWrite)).toHaveLength(2);
    expect(read(daemon.targetFile)).toBe('old content\n');
  });
});

test('E2E: :w! does not write when the file cannot be made writable', async ({ page }) => {
  await withEditor(page, async (daemon, proxy) => {
    fs.chmodSync(daemon.targetFile, 0o444);
    await editWith(page, 'note.txt', 'new content');
    proxy.failChmod = true;
    proxy.log.length = 0;
    await runNvimLua(page, `vim.g._r = (function() ${WRITE('write!')} end)()`);
    await runNvimCommand(page, ':mode');
    expect(proxy.log.filter((r) => DESTRUCTIVE.test(r))).toEqual([]);
    expect(read(daemon.targetFile)).toBe('old content\n');
  });
});

test('E2E: :w keeps modes with special bits, symlinks and hard links', async ({ page }) => {
  const modes = { 'exec.sh': 0o755, 'plain.txt': 0o644, 'suid.sh': 0o4755, 'sgid.sh': 0o2755 };
  await withEditor(
    page,
    async (daemon) => {
      const at = (name: string): string => path.join(daemon.workdir, name);
      for (const [name, bits] of Object.entries(modes)) {
        await editWith(page, name, 'new content');
        await expectLua(page, WRITE('write'), 'ok|false');
        expect(read(at(name)), name).toBe('new content\n');
        expect(mode(at(name)).toString(8), name).toBe(bits.toString(8));
      }
      fs.symlinkSync('note.txt', at('sym.txt'));
      fs.linkSync(at('plain.txt'), at('hard.txt'));
      const ino = fs.statSync(at('hard.txt')).ino;
      await editWith(page, 'sym.txt', 'via symlink');
      await expectLua(page, WRITE('write'), 'ok|false');
      expect(fs.readlinkSync(at('sym.txt'))).toBe('note.txt');
      expect(read(at('note.txt'))).toBe('via symlink\n');
      await editWith(page, 'hard.txt', 'via hard link');
      await expectLua(page, WRITE('write'), 'ok|false');
      expect(fs.statSync(at('hard.txt')).ino).toBe(ino);
      expect(read(at('plain.txt'))).toBe('via hard link\n');
    },
    (workdir) => {
      for (const [name, bits] of Object.entries(modes)) {
        fs.writeFileSync(path.join(workdir, name), 'old content\n');
        fs.chmodSync(path.join(workdir, name), bits);
      }
    },
  );
});

for (const kind of ['plain', 'symlink', 'hardlink'] as const) {
  test(`E2E: :w! on a read-only ${kind} file never removes it, also when the write fails`, async ({
    page,
  }) => {
    await withEditor(page, async (daemon, proxy) => {
      const real = daemon.targetFile;
      const other = path.join(daemon.workdir, 'other.txt');
      if (kind === 'symlink') fs.symlinkSync('note.txt', other);
      if (kind === 'hardlink') fs.linkSync(real, other);
      fs.chmodSync(real, 0o444);
      const ino = fs.statSync(real).ino;
      await editWith(page, kind === 'plain' ? 'note.txt' : 'other.txt', 'new content');

      for (const fault of ['500', 'abort'] as const) {
        proxy.failWrites(fault);
        proxy.log.length = 0;
        await expectLua(page, WRITE('write!'), 'E512|true');
        expect(read(real), fault).toBe('old content\n');
        await expect.poll(() => mode(real), fault).toBe(0o444);
        expect(fs.statSync(real).ino, fault).toBe(ino);
        expect(proxy.log.filter((r) => DESTRUCTIVE.test(r))).toEqual([]);
      }

      proxy.failWrites('500', 0);
      proxy.log.length = 0;
      await expectLua(page, WRITE('write!'), 'ok|false');
      expect(read(real)).toBe('new content\n');
      await expect.poll(() => mode(real)).toBe(0o444);
      expect(proxy.log.filter((r) => DESTRUCTIVE.test(r))).toEqual([]);
      if (kind === 'symlink') expect(fs.readlinkSync(other)).toBe('note.txt');
      if (kind === 'hardlink') expect(fs.statSync(other).ino).toBe(ino);
      if (kind !== 'plain') expect(read(other)).toBe('new content\n');
    });
  });
}

// The safety of the target must not depend on the autocmd that makes `:w!` work.
for (const kind of ['plain', 'symlink', 'hardlink'] as const) {
  test(`E2E: :noautocmd w!, wall! and x! leave a read-only ${kind} file in place`, async ({
    page,
  }) => {
    await withEditor(page, async (daemon, proxy) => {
      const real = daemon.targetFile;
      const other = path.join(daemon.workdir, 'other.txt');
      if (kind === 'symlink') fs.symlinkSync('note.txt', other);
      if (kind === 'hardlink') fs.linkSync(real, other);
      fs.chmodSync(real, 0o444);
      const ino = fs.statSync(real).ino;
      await editWith(page, kind === 'plain' ? 'note.txt' : 'other.txt', 'new content');
      proxy.failWrites('500');
      proxy.log.length = 0;

      // `:wall!` does not set `v:cmdbang`, so no autocmd makes its file writable.
      for (const cmd of ['noautocmd write!', 'noautocmd wall!', 'noautocmd xit!']) {
        await expectLua(page, WRITE(cmd), 'E212|true');
        expect(read(real), cmd).toBe('old content\n');
        expect(mode(real), cmd).toBe(0o444);
        expect(fs.statSync(real).ino, cmd).toBe(ino);
      }
      expect(proxy.log.filter((r) => DESTRUCTIVE.test(r))).toEqual([]);
      if (kind === 'symlink') expect(fs.readlinkSync(other)).toBe('note.txt');
      if (kind === 'hardlink') expect(fs.statSync(other).ino).toBe(ino);
    });
  });
}

test('E2E: a user delete of a read-only file, also after a failed save, still works', async ({
  page,
}) => {
  await withEditor(page, async (daemon, proxy) => {
    fs.chmodSync(daemon.targetFile, 0o444);
    await editWith(page, 'note.txt', 'new content');
    proxy.failWrites('500');
    await expectLua(page, WRITE('write!'), 'E512|true');
    proxy.failWrites('500', 0);

    await expectLua(page, `return tostring(vim.fn.delete('note.txt'))`, '0');
    expect(fs.existsSync(daemon.targetFile)).toBe(false);
  });
});

// The restore copies the backup over the file with `uv_fs_copyfile`, which unlinks its
// destination when a step fails.
for (const failure of ['read', 'chmod'] as const) {
  test(`E2E: a restore whose ${failure} fails does not delete the file`, async ({ page }) => {
    await withEditor(page, async (daemon, proxy) => {
      await editWith(page, 'note.txt', 'new content');
      proxy.failWrites('500');
      proxy.beforeWrite = async () => {
        if (failure === 'read') proxy.failReads = true;
        else proxy.failChmod = true;
      };
      proxy.log.length = 0;
      await runNvimLua(page, `vim.g._r = (function() ${WRITE('write')} end)()`);
      await runNvimCommand(page, ':mode');
      expect(read(daemon.targetFile)).toBe('old content\n');
      expect(proxy.log.filter((r) => DESTRUCTIVE.test(r))).toEqual([]);
    });
  });
}

const BIG_LINES = 200_000;
const bigText = (word: string): string =>
  Array.from({ length: BIG_LINES }, (_, i) => `${word} ${i + 1}\n`).join('');

// Ctrl-C while Neovim serializes the buffer makes it stop, then `fsync` and `close`. The proxy
// holds the read for the backup while the key is sent, so Neovim reads it during the write that follows.
for (const kind of ['plain', 'symlink', 'hardlink'] as const) {
  test(`E2E: Ctrl-C during :w of a ${kind} file does not leave it truncated`, async ({ page }) => {
    await withEditor(
      page,
      async (daemon, proxy) => {
        const other = path.join(daemon.workdir, 'other.txt');
        if (kind === 'symlink') fs.symlinkSync('note.txt', other);
        if (kind === 'hardlink') fs.linkSync(daemon.targetFile, other);
        await runNvimCommand(page, `:edit ${kind === 'plain' ? 'note.txt' : 'other.txt'}`);
        await runNvimLua(
          page,
          `local t = {} for i = 1, ${BIG_LINES} do t[i] = 'new ' .. i end vim.api.nvim_buf_set_lines(0, 0, -1, false, t)`,
        );
        // Without a swap file, the first check for Ctrl-C after the backup is in the write.
        await runNvimLua(page, `vim.bo.swapfile = false`);
        let interrupted = false;
        proxy.beforeRead = async () => {
          proxy.beforeRead = undefined;
          await page.keyboard.press('Control+c');
          await page.waitForTimeout(300);
          interrupted = true;
        };
        proxy.log.length = 0;
        await page.keyboard.type(':w', { delay: 20 });
        await page.keyboard.press('Enter');
        await expect.poll(() => interrupted).toBe(true);
        // Wait for the end of `:w`, then dismiss its messages.
        await page.waitForTimeout(3000);
        await page.keyboard.press('Enter');
        await expectLua(page, `return tostring(vim.bo.modified)`, 'true');
        expect(read(daemon.targetFile) === bigText('old')).toBe(true);
        expect(proxy.log.filter((r) => DESTRUCTIVE.test(r))).toEqual([]);
        if (kind === 'symlink') expect(fs.readlinkSync(other)).toBe('note.txt');
        if (kind === 'hardlink') {
          expect(fs.statSync(other).ino).toBe(fs.statSync(daemon.targetFile).ino);
        }
        // The interrupt happened in the write itself: the target got the partial file, then the
        // restored one.
        expect(proxy.log.filter(isTargetWrite)).toHaveLength(2);
      },
      (workdir) => fs.writeFileSync(path.join(workdir, 'note.txt'), bigText('old')),
    );
  });
}

// Two faults at once. The file is truncated, so the original must still be on the host.
test('E2E: Ctrl-C during :w and then a failed restore keeps the original on the host', async ({
  page,
}) => {
  await withEditor(
    page,
    async (daemon, proxy) => {
      await runNvimCommand(page, ':edit note.txt');
      await runNvimLua(
        page,
        `local t = {} for i = 1, ${BIG_LINES} do t[i] = 'new ' .. i end vim.api.nvim_buf_set_lines(0, 0, -1, false, t)`,
      );
      await runNvimLua(page, `vim.bo.swapfile = false`);
      proxy.beforeRead = async () => {
        proxy.beforeRead = undefined;
        // The partial write passes. The restore fails.
        proxy.failWrites('500', Number.POSITIVE_INFINITY, 1);
        await page.keyboard.press('Control+c');
        await page.waitForTimeout(300);
      };
      proxy.log.length = 0;
      await page.keyboard.type(':w', { delay: 20 });
      await page.keyboard.press('Enter');
      await expect.poll(() => proxy.log.filter(isTargetWrite).length).toBe(2);
      await page.waitForTimeout(1000);
      expect(read(`${daemon.targetFile}${BACKUP}`) === bigText('old')).toBe(true);
      expect(fs.statSync(daemon.targetFile).size).toBeGreaterThan(0);
      expect(proxy.log.filter((r) => DESTRUCTIVE.test(r))).toEqual([]);
      // A retry must not replace the only copy of the original.
      proxy.failWrites('500', 0);
      await page.keyboard.press('Enter');
      await expectLua(page, WRITE('write!'), 'ok|false');
      expect(read(`${daemon.targetFile}${BACKUP}`) === bigText('old')).toBe(true);
      expect(fs.statSync(daemon.targetFile).size).toBeGreaterThan(0);
    },
    (workdir) => fs.writeFileSync(path.join(workdir, 'note.txt'), bigText('old')),
  );
});

/** Writes `.config/nvim/init.lua` into the workspace, which is also `$HOME`. */
const initLua = (lua: string) => (workdir: string): void => {
  const dir = path.join(workdir, '.config', 'nvim');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'init.lua'), `${lua}\n`);
};

test("E2E: with 'backup' on, the host keeps the original after each :w", async ({ page }) => {
  await withEditor(
    page,
    async (daemon, proxy) => {
      for (const [from, to] of [
        ['old content', 'second'],
        ['second', 'third'],
      ]) {
        await editWith(page, 'note.txt', to);
        await expectLua(page, WRITE('write'), 'ok|false');
        expect(read(daemon.targetFile)).toBe(`${to}\n`);
        expect(read(`${daemon.targetFile}${BACKUP}`)).toBe(`${from}\n`);
      }
      expect(proxy.log.filter((r) => DESTRUCTIVE.test(r))).toEqual([]);
    },
    initLua('vim.o.backup = true'),
  );
});

test("E2E: a user's 'backupext' gets a real host backup", async ({ page }) => {
  await withEditor(
    page,
    async (daemon, proxy) => {
      await editWith(page, 'note.txt', 'second');
      await expectLua(page, WRITE('write'), 'ok|false');
      expect(read(`${daemon.targetFile}.orig`)).toBe('old content\n');
      expect(proxy.log).toContain('PUT /api/fs/write note.txt.orig');
    },
    initLua("vim.o.backup = true vim.o.backupext = '.orig'"),
  );
});

test('E2E: a file that the user writes with the backup suffix is on the host', async ({ page }) => {
  await withEditor(page, async (daemon) => {
    await runNvimLua(page, `vim.fn.writefile({ 'mine' }, 'note.txt${BACKUP}')`);
    await expect.poll(() => fs.existsSync(`${daemon.targetFile}${BACKUP}`)).toBe(true);
    await expect.poll(() => read(`${daemon.targetFile}${BACKUP}`)).toBe('mine\n');
  });
});

// A directory that another user owns looks writable to Neovim, because HOSTFS reports every file
// as its own. A directory without write permission for its owner does not, so the test lies to
// Neovim: it takes the write bit away only on the host, after Neovim has read the directory.
test('E2E: the first :w works in a directory that takes no new file', async ({ page }) => {
  await withEditor(page, async (daemon, proxy) => {
    const dir = path.join(daemon.workdir, 'locked');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'f.txt'), 'old content\n');
    await editWith(page, 'locked/f.txt', 'new content');
    await expectLua(page, `return tostring(vim.uv.fs_stat('locked') ~= nil)`, 'true');
    fs.chmodSync(dir, 0o555);
    try {
      proxy.log.length = 0;
      await expectLua(page, WRITE('write'), 'ok|false');
      expect(read(path.join(dir, 'f.txt'))).toBe('new content\n');
      expect(proxy.log.filter((r) => DESTRUCTIVE.test(r))).toEqual([]);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  });
});

// The host creates the backup name after HOSTFS learned that it is free.
for (const viaAutocmd of [true, false]) {
  test(`E2E: :w keeps a host file that took the backup name (${viaAutocmd ? 'w' : 'noautocmd w'})`, async ({
    page,
  }) => {
    await withEditor(page, async (daemon) => {
      const taken = `${daemon.targetFile}${BACKUP}`;
      await editWith(page, 'note.txt', 'new content');
      await expectLua(page, `return tostring(vim.uv.fs_stat('note.txt') ~= nil)`, 'true');
      fs.writeFileSync(taken, 'precious\n');
      await expectLua(page, WRITE(viaAutocmd ? 'write' : 'noautocmd write'), 'ok|false');
      expect(read(daemon.targetFile)).toBe('new content\n');
      expect(read(taken)).toBe('precious\n');
      expect(leftovers(daemon.workdir)).toEqual([`note.txt${BACKUP}`]);
    });
  });
}

// The backup directory holds a file with the same name, which is not the file that is saved.
test("E2E: a user 'backupdir' with a same-named file still gets a host backup", async ({
  page,
}) => {
  await withEditor(
    page,
    async (daemon, proxy) => {
      await editWith(page, 'note.txt', 'new content');
      proxy.failWrites('500');
      proxy.log.length = 0;
      await expectLua(page, WRITE('write'), 'E512|true');
      expect(read(path.join(daemon.workdir, 'copies', `note.txt${BACKUP}`))).toBe('old content\n');
      expect(read(path.join(daemon.workdir, 'copies', 'note.txt'))).toBe('unrelated\n');
    },
    (workdir) => {
      fs.mkdirSync(path.join(workdir, 'copies'));
      fs.writeFileSync(path.join(workdir, 'copies', 'note.txt'), 'unrelated\n');
      initLua(`vim.o.backupdir = '${path.join(workdir, 'copies')}'`)(workdir);
    },
  );
});

for (const length of [248, 249, 254, 255]) {
  test(`E2E: :w works for a file name of ${length} bytes`, async ({ page }) => {
    const name = 'n'.repeat(length - 4) + '.txt';
    await withEditor(
      page,
      async (daemon) => {
        await runNvimCommand(page, `:edit ${name}`);
        await runNvimLua(page, `vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'new content' })`);
        await expectLua(page, WRITE('write'), 'ok|false');
        expect(read(path.join(daemon.workdir, name))).toBe('new content\n');
      },
      (workdir) => fs.writeFileSync(path.join(workdir, name), 'old content\n'),
    );
  });
}

test('E2E: writefile() to a backup that stayed in memory reaches the host', async ({ page }) => {
  await withEditor(page, async (daemon, proxy) => {
    await editWith(page, 'note.txt', 'new content');
    proxy.failWrites('500');
    await expectLua(page, WRITE('write'), 'E512|true');
    await runNvimLua(page, `vim.fn.writefile({ 'mine' }, 'note.txt${BACKUP}')`);
    await expect.poll(() => fs.existsSync(`${daemon.targetFile}${BACKUP}`)).toBe(true);
    await expect.poll(() => read(`${daemon.targetFile}${BACKUP}`)).toBe('mine\n');
  });
});

// `uv_fs_copyfile` reports success without a copy if both files have the same inode.
test('E2E: a host file can have the number of a backup in memory as its inode', async ({ page }) => {
  await withEditor(page, async (daemon, proxy) => {
    await editWith(page, 'note.txt', 'new content');
    proxy.failWrites('500');
    await expectLua(page, WRITE('write'), 'E512|true');
    // Lua shows the low 32 bits of an inode, which are the number of the HOSTFS node.
    await runNvimLua(page, `vim.g._ino = vim.uv.fs_stat('note.txt${BACKUP}').ino`);
    await runNvimCommand(page, `:echo 'I=' .. g:_ino .. ';'`);
    await waitForCanvasText(page, 'I=');
    const screen = await page.evaluate(() => {
      const w = window.__webnvim!;
      return Array.from({ length: w.rows() }, (_, r) => w.getRowText(r)).join('\n');
    });
    const id = Number(/I=(\d+);/.exec(screen)![1]);

    const decoy = path.join(daemon.workdir, 'decoy.txt');
    fs.writeFileSync(decoy, 'decoy\n');
    proxy.fakeIno = [fs.statSync(decoy).ino, id];
    proxy.failWrites('500', 0);
    await runNvimLua(page, `require('webnvim.vfs').clear_path(vim.fn.fnamemodify('decoy.txt', ':p'))`);
    await expectLua(page, `return tostring(vim.uv.fs_stat('decoy.txt').ino)`, String(id));
    await expectLua(
      page,
      `local ok, err = vim.uv.fs_copyfile('note.txt${BACKUP}', 'decoy.txt') return tostring(ok or err)`,
      'true',
    );
    await expect.poll(() => read(decoy)).toBe('old content\n');
  });
});

test('E2E: an append that creates a backup name is a host file', async ({ page }) => {
  await withEditor(page, async (daemon) => {
    await editWith(page, 'note.txt', 'new content');
    await runNvimLua(
      page,
      `local f = assert(io.open('note.txt${BACKUP}', 'a')) f:write('mine\\n') f:close()`,
    );
    await expectLua(page, `return tostring(vim.uv.fs_stat('note.txt${BACKUP}').size)`, '5');
    await expectLua(page, `return tostring(vim.fn.delete('note.txt${BACKUP}'))`, '0');
    expect(fs.existsSync(`${daemon.targetFile}${BACKUP}`)).toBe(false);
  });
});

test('E2E: a write whose response is lost leaves the original on the host', async ({ page }) => {
  await withEditor(page, async (daemon, proxy) => {
    await editWith(page, 'note.txt', 'new content');
    proxy.loseResponse = true;
    await expectLua(page, WRITE('write'), 'E512|true');
    expect(read(daemon.targetFile)).toBe('old content\n');
    expect(read(`${daemon.targetFile}${BACKUP}`)).toBe('old content\n');
    // The lost write changed the mtime, so Neovim asks before a plain `:w`. The next save keeps the
    // backup of the failed one, and uses another name for its own.
    await expectLua(page, WRITE('write!'), 'ok|false');
    expect(read(daemon.targetFile)).toBe('new content\n');
    expect(leftovers(daemon.workdir)).toEqual([`note.txt${BACKUP}`]);
    expect(read(`${daemon.targetFile}${BACKUP}`)).toBe('old content\n');
  });
});

test('E2E: backupcopy set in init.lua takes effect', async ({ page }) => {
  await withEditor(
    page,
    async () => {
      await expectLua(page, `return vim.o.backupcopy`, 'no');
    },
    (workdir) => {
      const dir = path.join(workdir, '.config', 'nvim');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'init.lua'), "vim.o.backupcopy = 'no'\n");
    },
  );
});

// A file over the size limit opens in ranges. Only a write over the limit fails (#401).
test('E2E: a file over the size limit opens in full, keeps a failed write, and can be replaced', async ({ page }) => {
  const daemon = await startDaemon({ extraArgs: ['--max-file-bytes', '1000'] });
  const big = path.join(daemon.workdir, 'big.txt');
  const content = 'abcdefghi\n'.repeat(400);
  fs.writeFileSync(big, content);
  try {
    await openEditor(page, daemon.url, { openFile: false });
    await runNvimCommand(page, ':edit big.txt');
    await expectLua(page, `return #vim.api.nvim_buf_get_lines(0, 0, -1, false) .. ''`, '400');
    for (const command of ['write', 'write!', 'set nobackup nowritebackup | write!', 'set backupcopy=no writebackup | write!']) {
      await expectLua(page, `local ok = pcall(vim.cmd, 'silent ${command}'); return ok and 'ok' or 'fail'`, 'fail');
      expect(fs.readFileSync(big, 'utf8')).toBe(content);
    }
    // A write within the limit replaces the large file.
    await runNvimLua(page, `vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'small' })`);
    await expectLua(page, WRITE('write'), 'ok|false');
    expect(read(big)).toBe('small\n');
  } finally {
    await daemon.stop();
  }
});

test('E2E: a file over the size limit can be truncated and renamed', async ({ page }) => {
  const daemon = await startDaemon({ extraArgs: ['--max-file-bytes', '1000'] });
  const big = path.join(daemon.workdir, 'big.txt');
  fs.writeFileSync(big, 'x'.repeat(4000));
  fs.writeFileSync(`${big}.2`, 'y'.repeat(4000));
  try {
    await openEditor(page, daemon.url, { openFile: false });
    const root = 'local root = vim.env.WEBNVIM_WORKSPACE_ROOT; ';
    await expectLua(page, `${root}local fd = assert(vim.uv.fs_open(root .. '/big.txt', 'r+', 420)); assert(vim.uv.fs_ftruncate(fd, 10)); vim.uv.fs_close(fd); return 'ok'`, 'ok');
    expect(fs.statSync(big).size).toBe(10);
    await expectLua(page, `${root}assert(vim.uv.fs_rename(root .. '/big.txt.2', root .. '/moved.txt')); return 'ok'`, 'ok');
    expect(fs.statSync(path.join(daemon.workdir, 'moved.txt')).size).toBe(4000);
  } finally {
    await daemon.stop();
  }
});

// Files directly in `/` are shown, and the host decides whether an entry can be created there.
test('E2E: files in the root directory are shown and a new entry there follows the host', async ({ page }) => {
  const rootFiles = fs
    .readdirSync('/')
    .filter((name) => fs.lstatSync(`/${name}`).isFile() && !['dev', 'proc', 'runtime', 'webnvim'].includes(name));
  const daemon = await startDaemon();
  const name = `webnvim-e2e-${process.pid}`;
  const writable = process.getuid?.() === 0;
  try {
    await openEditor(page, daemon.url, { openFile: false });
    if (rootFiles.length > 0) {
      const file = rootFiles[0];
      await expectLua(
        page,
        `local st = vim.uv.fs_lstat('/${file}'); return (st and st.type or 'none') .. '|' .. tostring(vim.tbl_contains(vim.fn.readdir('/'), '${file}'))`,
        'file|true',
      );
    }
    // A user that may write `/` gets the file on the host. Any other user gets a permission error.
    await expectLua(
      page,
      `local fd, err = vim.uv.fs_open('/${name}', 'w', 420); if fd then vim.uv.fs_write(fd, 'hi'); vim.uv.fs_close(fd) end; return fd and 'created' or (tostring(err):match('^E[ACPR]%u+') and 'denied' or tostring(err))`,
      writable ? 'created' : 'denied',
    );
    expect(fs.existsSync(`/${name}`)).toBe(writable);
  } finally {
    fs.rmSync(`/${name}`, { force: true });
    await daemon.stop();
  }
});
