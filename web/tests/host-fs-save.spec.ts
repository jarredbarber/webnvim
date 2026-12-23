/** `:w` with default options: few requests, and no request that can damage the file. */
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
  /** `METHOD /api/fs/route` of each request, in order. */
  log: string[];
  /** Makes the next `count` writes fail before they reach the daemon. */
  failWrites: (fault: Fault, count?: number) => void;
  /** Makes each chmod fail. */
  failChmod: boolean;
  close: () => Promise<void>;
}

async function startSaveProxy(targetUrl: string): Promise<SaveProxy> {
  const target = new URL(targetUrl);
  const upstreamAddr = { hostname: target.hostname, port: Number(target.port) };
  const sockets = new Set<net.Socket>();
  const log: string[] = [];
  let fault: Fault = '500';
  let faults = 0;
  const server = http.createServer((req, res) => {
    const route = (req.url ?? '/').split('?')[0];
    if (route.startsWith('/api/fs/')) log.push(`${req.method} ${route}`);
    if (route === '/api/fs/chmod' && result.failChmod) {
      req.resume();
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errno: 'EPERM', error: 'not the owner' }));
      return;
    }
    if (route === '/api/fs/write' && faults > 0) {
      faults -= 1;
      if (fault === 'abort') {
        req.socket.destroy();
      } else {
        req.resume();
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errno: 'EIO', error: 'simulated write failure' }));
      }
      return;
    }
    const upstream = http.request(
      { ...upstreamAddr, path: req.url, method: req.method, headers: req.headers },
      (up) => {
        res.writeHead(up.statusCode ?? 500, up.headers);
        up.pipe(res);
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
    url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    log,
    failWrites(kind, count = Number.POSITIVE_INFINITY) {
      fault = kind;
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
const DESTRUCTIVE = /\/api\/fs\/(rename|unlink|truncate|mknod|rmdir)$/;

test('E2E: :w of an existing file sends at most 5 requests and cannot remove or empty it', async ({
  page,
}) => {
  await withEditor(page, async (daemon, proxy) => {
    await editWith(page, 'note.txt', 'new content');
    proxy.log.length = 0;
    await expectLua(page, WRITE('write'), 'ok|false');
    console.log(`:w requests (${proxy.log.length}):\n${proxy.log.join('\n')}`);
    expect(read(daemon.targetFile)).toBe('new content\n');
    expect(proxy.log.filter((r) => DESTRUCTIVE.test(r))).toEqual([]);
    expect(proxy.log.filter((r) => r === 'PUT /api/fs/write')).toHaveLength(1);
    expect(proxy.log.length).toBeLessThanOrEqual(5);
    expect(leftovers(daemon.workdir)).toEqual([]);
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
        expect(leftovers(daemon.workdir)).toEqual([]);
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
test('E2E: a write that fails once is reported and not sent again', async ({ page }) => {
  await withEditor(page, async (daemon, proxy) => {
    await editWith(page, 'note.txt', 'new content');
    proxy.failWrites('500', 1);
    proxy.log.length = 0;
    await expectLua(page, WRITE('write'), 'E512|true');
    expect(proxy.log.filter((r) => r === 'PUT /api/fs/write')).toHaveLength(1);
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

test('E2E: writebackup set in init.lua takes effect', async ({ page }) => {
  await withEditor(
    page,
    async () => {
      await expectLua(page, `return tostring(vim.o.writebackup)`, 'true');
    },
    (workdir) => {
      const dir = path.join(workdir, '.config', 'nvim');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'init.lua'), 'vim.o.writebackup = true\n');
    },
  );
});
